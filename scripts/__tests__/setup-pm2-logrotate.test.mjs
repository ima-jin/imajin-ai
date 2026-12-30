import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const script = join(root, 'scripts/setup-pm2-logrotate.sh');
const policy = [
  ['max_size', '50M'], ['retain', '14'], ['compress', 'true'],
  ['dateFormat', 'YYYY-MM-DD_HH-mm-ss-SSS'], ['workerInterval', '30'],
  ['rotateInterval', '0 0 * * *'], ['rotateModule', 'true'], ['TZ', 'UTC'],
];
const incident = '2026-12-25T20:40:00Z incident start\n2026-12-25T21:30:00Z incident end\n';
let home;
let pm2Home;
let logs;
let archive;
let bin;
let env;
let socket;

function executable(name, text) {
  const path = join(bin, name);
  writeFileSync(path, text);
  chmodSync(path, 0o700);
}

function run(args = ['--apply'], extra = {}) {
  return spawnSync('bash', [script, ...args], {
    cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 10000,
  });
}

function calls() {
  return existsSync(env.TRACE)
    ? readFileSync(env.TRACE, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    : [];
}

function expectNoInstall(result, message) {
  expect(result.status).not.toBe(0);
  if (message) expect(result.stderr).toContain(message);
  expect(calls().some(([command]) => command === 'install')).toBe(false);
  expect(readFileSync(join(logs, 'prod-jin-out.log'), 'utf8')).toBe(incident);
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'rotate-3764-'));
  pm2Home = join(home, '.pm2');
  logs = join(pm2Home, 'logs');
  archive = join(pm2Home, 'incident-3764');
  bin = join(home, 'bin');
  mkdirSync(logs, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(logs, 'prod-jin-out.log'), incident);
  writeFileSync(join(logs, 'prod-jin-error.log'), 'error history\n');
  writeFileSync(join(logs, 'dev-jin-out.log'), 'small dev log\n');
  writeFileSync(join(logs, 'prod-jin-out__previous.log.gz'), gzipSync(incident));
  writeFileSync(join(logs, 'other-app.log'), 'unrelated\n');
  // A local inert Unix socket only; no real PM2 process or network connection.
  socket = createServer();
  await new Promise((done, reject) => {
    socket.once('error', reject);
    socket.listen(join(pm2Home, 'rpc.sock'), done);
  });
  env = {
    HOME: home, PM2_HOME: pm2Home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    TRACE: join(home, 'calls.jsonl'),
  };
  executable('id', '#!/bin/sh\nprintf "%s\\n" "${TEST_USER:-jin}"\n');
  executable('df', '#!/bin/sh\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted\\ntest 999999999 0 %s 0%% /\\n" "${FREE_KB:-999999999}"\n');
  executable('pm2', `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TRACE, JSON.stringify(args) + '\\n');
const [command] = args;
if (command === 'describe') process.exit(process.env.MODULE_EXISTS === '1' ? 0 : 1);
if (command === process.env.FAIL_COMMAND) process.exit(1);
if (command === 'install') {
  const base = process.env.PM2_HOME;
  if (!fs.existsSync(path.join(base, 'incident-3764/SHA256SUMS'))) process.exit(9);
  // Emulate destructive first rotation at installation: preservation must
  // already be complete, not depend on the module's retention or defaults.
  if (process.env.SIMULATE_ROTATION === '1') {
    for (const name of ['prod-jin-out.log', 'prod-jin-error.log', 'dev-jin-out.log']) {
      const file = path.join(base, 'logs', name);
      fs.writeFileSync(file + '.rotated.gz', zlib.gzipSync(fs.readFileSync(file)));
      fs.truncateSync(file);
    }
  }
}
`);
});

afterEach(async () => {
  await new Promise(done => socket.close(done));
  rmSync(home, { recursive: true, force: true });
});

describe('operator-only PM2 rotation setup', () => {
  it.each([{ args: [] }, { args: ['--dry-run'] }])('defaults to a side-effect-free dry-run ($args)', ({ args }) => {
    const result = run(args);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('pm2 install pm2-logrotate@3.0.1');
    expect(result.stdout).toContain('max_size 50M');
    expect(result.stdout).toContain('pm2 restart pm2-logrotate\npm2 save');
    expect(calls()).toEqual([]);
    expect(existsSync(archive)).toBe(false);
    expect(existsSync(join(pm2Home, '.imajin-logrotate.lock'))).toBe(false);
  });

  it('applies size, daily age, compression, bounded retention and persistence for the whole daemon', () => {
    expect(run().status).toBe(0);
    expect(calls()).toEqual([
      ['describe', 'pm2-logrotate'], ['install', 'pm2-logrotate@3.0.1'],
      ...policy.map(([key, value]) => ['set', `pm2-logrotate:${key}`, value]),
      ['restart', 'pm2-logrotate'], ['save'],
    ]);
    expect(readFileSync(join(logs, 'other-app.log'), 'utf8')).toBe('unrelated\n');
  });

  it('holds all incident bytes before installation can rotate or retention can discard them', () => {
    expect(run(['--apply'], { SIMULATE_ROTATION: '1' }).status).toBe(0);
    expect(readFileSync(join(logs, 'prod-jin-out.log'), 'utf8')).toBe('');
    expect(gunzipSync(readFileSync(join(archive, 'prod-jin-out.log.gz'))).toString()).toBe(incident);
    expect(gunzipSync(readFileSync(join(archive, 'prod-jin-error.log.gz'))).toString()).toBe('error history\n');
    expect(gunzipSync(readFileSync(join(archive, 'dev-jin-out.log.gz'))).toString()).toBe('small dev log\n');
    const prior = gunzipSync(readFileSync(join(archive, 'prod-jin-out__previous.log.gz.gz')));
    expect(gunzipSync(prior).toString()).toBe(incident);
    expect(statSync(archive).mode & 0o777).toBe(0o700);
    expect(statSync(join(archive, 'SHA256SUMS')).mode & 0o777).toBe(0o600);
    const check = spawnSync('sha256sum', ['--check', '--status', 'SHA256SUMS'], { cwd: archive });
    expect(check.status).toBe(0);
  });

  it('reuses the immutable held snapshot and reapplies identical settings without extra snapshots', () => {
    expect(run().status).toBe(0);
    const original = readFileSync(join(archive, 'SHA256SUMS'), 'utf8');
    writeFileSync(join(logs, 'prod-jin-out.log'), 'new writes after initial snapshot\n');
    expect(run(['--apply'], { MODULE_EXISTS: '1' }).status).toBe(0);
    expect(readFileSync(join(archive, 'SHA256SUMS'), 'utf8')).toBe(original);
    expect(gunzipSync(readFileSync(join(archive, 'prod-jin-out.log.gz'))).toString()).toBe(incident);
    expect(readdirSync(pm2Home).filter(name => name.startsWith('incident-'))).toEqual(['incident-3764']);
    expect(calls().filter(([command]) => command === 'set')).toEqual(
      [...policy, ...policy].map(([key, value]) => ['set', `pm2-logrotate:${key}`, value]),
    );
    expect(calls().filter(([command]) => command === 'stop')).toEqual([['stop', 'pm2-logrotate']]);
  });

  it.each([['--invalid'], ['--apply', '--dry-run']])('rejects invalid mode arguments %j', (...args) => {
    expectNoInstall(run(args));
    expect(calls()).toEqual([]);
  });

  it.each(['root', 'another-user'])('refuses apply as %s', user => {
    expectNoInstall(run(['--apply'], { TEST_USER: user }), 'Run as jin');
    expect(calls()).toEqual([]);
  });

  it('refuses another PM2 home', () => {
    expectNoInstall(run(['--apply'], { PM2_HOME: join(home, 'other') }), 'PM2_HOME must');
    expect(calls()).toEqual([]);
  });

  it('refuses to start a missing daemon', () => {
    rmSync(join(pm2Home, 'rpc.sock'));
    expectNoInstall(run(), 'Existing PM2 daemon/socket');
    expect(calls()).toEqual([]);
  });

  it('refuses a daemon with no log directory', () => {
    rmSync(logs, { recursive: true });
    expect(run().status).not.toBe(0);
    expect(calls()).toEqual([]);
  });

  it('refuses installation without any prod/dev evidence', () => {
    for (const name of readdirSync(logs)) {
      if (/^(prod|dev)-/.test(name)) rmSync(join(logs, name));
    }
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('No prod/dev logs');
    expect(calls()).toEqual([['describe', 'pm2-logrotate']]);
  });

  it.each(['symlink', 'directory'])('refuses a selected %s before creating a snapshot', kind => {
    const target = join(logs, 'dev-invalid.log');
    if (kind === 'symlink') symlinkSync(join(logs, 'prod-jin-out.log'), target);
    else mkdirSync(target);
    expectNoInstall(run(), 'regular, non-symlink');
    expect(existsSync(archive)).toBe(false);
  });

  it('fails closed on insufficient disk space without altering logs', () => {
    expectNoInstall(run(['--apply'], { FREE_KB: '1' }), 'Insufficient free space');
    expect(existsSync(archive)).toBe(false);
  });

  it('fails closed when a required tool is missing', () => {
    rmSync(join(bin, 'pm2'));
    expectNoInstall(run(), 'Missing prerequisite: pm2');
    expect(calls()).toEqual([]);
  });

  it('refuses concurrent setup before invoking PM2', () => {
    executable('flock', '#!/bin/sh\nexit 1\n');
    expectNoInstall(run(), 'Another setup is running');
    expect(calls()).toEqual([]);
  });

  it('keeps sources and blocks module installation after a gzip failure', () => {
    executable('gzip', '#!/bin/sh\nexit 1\n');
    expectNoInstall(run());
    expect(existsSync(join(archive, 'SHA256SUMS'))).toBe(false);
    expectNoInstall(run(), 'Incomplete incident archive');
  });

  it('stops only the existing module and refuses a corrupt incident archive', () => {
    expect(run().status).toBe(0);
    writeFileSync(env.TRACE, '');
    writeFileSync(join(archive, 'prod-jin-out.log.gz'), 'corruption');
    expectNoInstall(run(['--apply'], { MODULE_EXISTS: '1' }), 'verification failed');
    expect(calls()).toEqual([['describe', 'pm2-logrotate'], ['stop', 'pm2-logrotate']]);
  });

  it.each(['install', 'set', 'restart', 'stop'])('propagates PM2 %s failures without saving incomplete setup', command => {
    expect(run(['--apply'], { FAIL_COMMAND: command, MODULE_EXISTS: '1' }).status).not.toBe(0);
    expect(calls().some(([name]) => name === 'save')).toBe(false);
    expect(readFileSync(join(logs, 'prod-jin-out.log'), 'utf8')).toBe(incident);
  });

  it('propagates PM2 persistence failure', () => {
    expect(run(['--apply'], { FAIL_COMMAND: 'save' }).status).not.toBe(0);
    expect(existsSync(join(archive, 'SHA256SUMS'))).toBe(true);
  });

  it('counts only the configured UTC incident window using the runbook command', () => {
    const docs = readFileSync(join(root, 'deploy/README.md'), 'utf8');
    const program = docs.split(`awk -v day="$INCIDENT_DATE" -v start="$INCIDENT_START_UTC" -v end="$INCIDENT_END_UTC" '`)[1].split("'")[0];
    const args = ['-v', 'day=2026-12-25', '-v', 'start=20:40:00', '-v', 'end=21:30:59', program];
    const outside = '2026-12-25T20:39:59Z before\n2026-12-25T21:31:00Z after\n2026-12-26T20:45:00Z other day\n';
    const found = spawnSync('awk', args, { input: outside + incident, encoding: 'utf8' });
    expect(found.status).toBe(0);
    expect(found.stdout.trim()).toBe('incident-window lines: 2');
    const absent = spawnSync('awk', args, { input: outside, encoding: 'utf8' });
    expect(absent.status).toBe(1);
    expect(absent.stdout.trim()).toBe('incident-window lines: 0');
  });

  it('documents exact reproducible operator commands and the incident hold outside retention', () => {
    const docs = readFileSync(join(root, 'deploy/README.md'), 'utf8');
    for (const required of [
      'bash scripts/setup-pm2-logrotate.sh --dry-run',
      'bash scripts/setup-pm2-logrotate.sh --apply',
      'incident window recorded in the deployment PR', 'outside automatic retention',
      'INCIDENT_DATE', 'INCIDENT_START_UTC', 'INCIDENT_END_UTC',
      '50 MiB', '30 seconds', '14 rotated archives',
      'midnight in the host', 'under-50-MiB dev log',
      'sha256sum --check --status SHA256SUMS',
    ]) expect(docs).toContain(required);
    for (const [key, value] of policy) expect(docs).toContain(`${key}=${value}`);
    expect(docs).not.toMatch(/\bv\d+\.\d+(?:\.\d+)?\b|(?:issues|pull)\/\d+|#\d{3,}|\b\d{4}-\d{2}-\d{2}\b/);
  });
});
