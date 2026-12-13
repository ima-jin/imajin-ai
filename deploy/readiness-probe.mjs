import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import process from 'node:process';
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { checkHealth, targetsFromConfig } from './liveness-probe.mjs';
import deployState from '../scripts/lib/pm2-deploy-state.cjs';

const exec = promisify(execFile);
const POLICY = Object.freeze({ attempts: 8, initialDelayMs: 1_000, maxDelayMs: 10_000 });
const STATUSES = new Set(['online', 'stopped', 'errored', 'launching', 'waiting restart', 'stopping']);

class ReadinessFailure extends Error {}

// jlist includes credentials. Keep it in memory, never print subprocess output
// or propagate errors containing stdout/stderr. Only copy allowlisted metadata.
async function snapshot(targets) {
  const { stdout } = await exec('pm2', ['jlist'], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 });
  const processes = deployState.readProcesses(stdout);
  return targets.map(({ app }) => {
    const matches = processes.filter(proc => proc?.name === app);
    if (matches.length !== 1) throw new ReadinessFailure(`${app}: ${matches.length ? 'ambiguous' : 'missing'} PM2 process`);
    const proc = matches[0];
    const env = proc.pm2_env;
    if (!STATUSES.has(env?.status) || !Number.isSafeInteger(env.restart_time) || env.restart_time < 0
      || !Number.isSafeInteger(proc.pid) || proc.pid < 0) throw new ReadinessFailure(`${app}: invalid PM2 status, PID or restart counter`);
    return {
      app, pid: proc.pid, status: env.status, restarts: env.restart_time,
      exitCode: Number.isSafeInteger(env.exit_code) ? env.exit_code : null,
      unstableRestarts: Number.isSafeInteger(env.unstable_restarts) ? env.unstable_restarts : null,
    };
  });
}

// Read only the last 16 KiB, and emit only parsed code/signal fields. Raw PM2
// and app logs can contain credentials, URLs and user data, so never dump them.
async function restartReasons(apps) {
  const file = await open(join(process.env.PM2_HOME || join(homedir(), '.pm2'), 'pm2.log'), 'r');
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 16_384));
    await file.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    return buffer.toString().split('\n').flatMap(line => {
      const match = /App \[(dev-[a-z0-9-]+|prod-[a-z0-9-]+):\d+\] exited with code \[(-?\d+)\] via signal \[(SIG[A-Z]+)\]/.exec(line);
      return match && apps.includes(match[1])
        ? [{ app: match[1], exitCode: Number(match[2]), signal: match[3] }] : [];
    }).slice(-10);
  } finally { await file.close(); }
}

function changed(before, after) {
  return before.find((proc, index) => proc.pid !== after[index]?.pid
    || proc.restarts !== after[index]?.restarts);
}

async function unhealthyTargets(targets, processes, check) {
  const results = await Promise.all(targets.map(async target => {
    const proc = processes.find(value => value.app === target.app);
    return proc?.status === 'online' && proc.pid > 0 && await check(target);
  }));
  return targets.filter((_target, index) => !results[index]).map(target => target.app);
}

/** No restarts, shared watchdog state, credentials or outbox writes here. */
async function waitForReadiness(targets, dependencies = {}, policy = POLICY) {
  const deps = { snapshot, check: checkHealth, sleep, log: console.info, ...dependencies };
  const baseline = await deps.snapshot(targets);
  // The promise chain is bounded to eight rounds, unlike the long-lived
  // watchdog. Targets within a round share the same five-second HTTP window.
  async function round(attempt, previousSuccesses, delay) {
    const current = await deps.snapshot(targets);
    deps.log(JSON.stringify({ service: 'deploy-readiness', attempt, processes: current }));
    const restarted = changed(baseline, current);
    if (restarted) throw new ReadinessFailure(`${restarted.app}: PM2 restarted during readiness`);
    const unhealthy = await unhealthyTargets(targets, current, deps.check);
    // Catch a restart during the HTTP request, even if an orphan answered 200.
    const after = await deps.snapshot(targets);
    const restartedAfter = changed(baseline, after);
    if (restartedAfter) throw new ReadinessFailure(`${restartedAfter.app}: PM2 restarted during HTTP probe`);
    const unavailable = after.filter(proc => proc.status !== 'online' || proc.pid <= 0);
    const ready = !unhealthy.length && !unavailable.length;
    const consecutive = ready ? previousSuccesses + 1 : 0;
    if (consecutive === 2) return;
    if (attempt >= policy.attempts) {
      const details = unavailable.map(proc => `${proc.app}: PM2 ${proc.status}, PID ${proc.pid}`);
      if (unhealthy.length) details.push(`${unhealthy.join(', ')}: HTTP or PM2 not ready`);
      if (!details.length) details.push(`${targets.map(target => target.app).join(', ')}: fewer than two consecutive healthy rounds`);
      throw new ReadinessFailure(`Readiness attempts exhausted (${details.join('; ')})`);
    }
    await deps.sleep(delay);
    return round(attempt + 1, consecutive, Math.min(delay * 2, policy.maxDelayMs));
  }
  return round(1, 0, policy.initialDelayMs);
}

async function main(args = process.argv.slice(2), dependencies = {}) {
  const deps = { snapshot, restartReasons, wait: waitForReadiness, log: console.info, ...dependencies };
  const [scope, ecosystem] = args;
  let targets = [];
  let condition = 'invalid arguments (expected dev|prod and ecosystem file)';
  try {
    if (args.length !== 2 || !['dev', 'prod'].includes(scope)) throw new Error('Invalid arguments');
    condition = 'ecosystem configuration unavailable or invalid';
    const config = await import(pathToFileURL(resolve(ecosystem)).href);
    targets = targetsFromConfig(config.default).filter(target => target.app.startsWith(`${scope}-`));
    if (!targets.some(target => target.app === `${scope}-jin`)) throw new ReadinessFailure(`${scope}-jin: kernel target missing from ecosystem configuration`);
    condition = 'PM2_DEPLOY_STOPPED_FILE unreadable or invalid';
    const stopped = deployState.stoppedNames();
    condition = 'PM2 state unavailable or invalid (pm2 jlist)';
    const initial = await deps.snapshot(targets);
    targets = targets.filter(target => !initial.some(proc => proc.app === target.app
      && proc.status === 'stopped' && stopped.has(proc.app)));
    // An intentionally stopped dev kernel remains exempt, as in the other
    // deploy checks. Missing, errored and newly stopped apps are never exempt.
    condition = 'readiness probe unavailable';
    if (targets.length) await deps.wait(targets);
    return true;
  } catch (error) {
    deps.log(`Deploy readiness failed: ${error instanceof ReadinessFailure
      ? error.message : condition}`);
    // Best-effort diagnostics cannot change a failed gate into success.
    try { deps.log(JSON.stringify({ service: 'deploy-readiness', processes: await deps.snapshot(targets) })); } catch { /* unavailable */ }
    try { deps.log(JSON.stringify({ service: 'deploy-readiness', restartReasons: await deps.restartReasons(targets.map(target => target.app)) })); } catch { /* unavailable */ }
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!await main()) process.exitCode = 1;
}

export { POLICY, snapshot, restartReasons, waitForReadiness, main };
