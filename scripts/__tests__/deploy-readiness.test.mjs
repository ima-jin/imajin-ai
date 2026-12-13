import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { POLICY, snapshot, restartReasons, waitForReadiness, main } from '../../deploy/readiness-probe.mjs';
import prodConfig from '../../deploy/ecosystem.prod.config.js';

const exec = promisify(execFile);
const target = { app: 'dev-jin', port: 3000, path: '/api/health?liveness=1' };
const online = { app: target.app, status: 'online', pid: 123, restarts: 14 };
const fast = { ...POLICY, initialDelayMs: 0, maxDelayMs: 0 };
let work;
let server;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    server = undefined;
  }
  if (work) { await rm(work, { recursive: true, force: true }); work = undefined; }
});

async function pm2Fixture(data) {
  const fixture = join(work, 'jlist.json');
  await writeFile(fixture, typeof data === 'string' ? data : JSON.stringify(data));
  const bin = join(work, process.platform === 'win32' ? 'pm2.cmd' : 'pm2');
  await writeFile(bin, process.platform === 'win32'
    ? `@type "${fixture}"\r\n` : `#!/bin/sh\ncat '${fixture}'\n`, { mode: 0o755 });
  vi.stubEnv('PATH', `${work}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`);
}

it('production declares exactly the two kernel-owned processes, with no sidecar cwd', () => {
  const root = '/home/jin/prod/imajin-ai/apps/';
  expect(prodConfig.apps.map(app => app.name)).toEqual(['prod-jin', 'prod-kernel-cron']);
  for (const app of prodConfig.apps) {
    expect(app.cwd.startsWith(root)).toBe(true);
    expect(existsSync(new URL(`../../apps/${basename(app.cwd)}`, import.meta.url))).toBe(true);
  }
});

it('production readiness selects only the kernel listener even when sidecars are absent', async () => {
  await configFixture();
  await pm2Fixture([{ name: 'prod-jin', pid: 123, pm2_env: { status: 'online', restart_time: 0 } }]);
  const deps = mainDependencies({ snapshot });
  expect(await main(['prod', fileURLToPath(new URL('../../deploy/ecosystem.prod.config.js', import.meta.url))], deps)).toBe(true);
  expect(deps.wait).toHaveBeenCalledWith([{ app: 'prod-jin', port: 7000, path: '/api/health?liveness=1' }]);
});

it('production readiness still fails for a missing declared kernel', async () => {
  await configFixture();
  await pm2Fixture([]);
  const deps = mainDependencies({ snapshot });
  expect(await main(['prod', fileURLToPath(new URL('../../deploy/ecosystem.prod.config.js', import.meta.url))], deps)).toBe(false);
  expect(deps.log).toHaveBeenCalledWith('Deploy readiness failed: prod-jin: missing PM2 process');
  expect(deps.wait).not.toHaveBeenCalled();
});

it('passes production readiness after the expected exit-0 SIGKILL reload with a stable new PID', async () => {
  await configFixture();
  await pm2Fixture([{ name: 'prod-jin', pid: 680297, pm2_env: {
    status: 'online', restart_time: 4, exit_code: 0, unstable_restarts: 0,
  } }]);
  vi.stubEnv('PM2_HOME', work);
  await writeFile(join(work, 'pm2.log'), 'App [prod-jin:4] exited with code [0] via signal [SIGKILL]\n');
  expect(await restartReasons(['prod-jin'])).toEqual([{ app: 'prod-jin', exitCode: 0, signal: 'SIGKILL' }]);
  const probe = dependencies({ snapshot });
  const deps = mainDependencies({ snapshot, wait: targets => waitForReadiness(targets, probe, fast) });
  expect(await main(['prod', fileURLToPath(new URL('../../deploy/ecosystem.prod.config.js', import.meta.url))], deps)).toBe(true);
  expect(probe.check).toHaveBeenCalledTimes(2);
  expect(deps.restartReasons).not.toHaveBeenCalled();
});

it('reports a missing declared process rather than blaming an unrelated restart', async () => {
  const ecosystem = await configFixture();
  await pm2Fixture([]);
  const deps = mainDependencies({ snapshot });
  expect(await main(['dev', ecosystem], deps)).toBe(false);
  expect(deps.log).toHaveBeenCalledWith('Deploy readiness failed: dev-jin: missing PM2 process');
  expect(deps.wait).not.toHaveBeenCalled();
});

it.each(['ecosystem', 'stopped-list', 'pm2'])('identifies unavailable %s without leaking raw errors', async failure => {
  const ecosystem = await configFixture();
  const deps = mainDependencies();
  let expected = 'ecosystem configuration unavailable or invalid';
  if (failure === 'stopped-list') {
    vi.stubEnv('PM2_DEPLOY_STOPPED_FILE', join(work, 'missing'));
    expected = 'PM2_DEPLOY_STOPPED_FILE unreadable or invalid';
  }
  if (failure === 'pm2') {
    deps.snapshot.mockRejectedValue(new Error('private subprocess output'));
    expected = 'PM2 state unavailable or invalid (pm2 jlist)';
  }
  expect(await main(['dev', failure === 'ecosystem' ? `${ecosystem}.missing` : ecosystem], deps)).toBe(false);
  expect(deps.log).toHaveBeenCalledWith(`Deploy readiness failed: ${expected}`);
  expect(deps.log.mock.calls.flat().join('\n')).not.toContain('private subprocess output');
});

function dependencies(overrides = {}) {
  return {
    snapshot: vi.fn(async () => [online]),
    check: vi.fn(async () => true),
    sleep: vi.fn(async () => {}),
    log: vi.fn(),
    ...overrides,
  };
}

it('recovers from cold-start failures with capped exponential backoff and two healthy rounds', async () => {
  const deps = dependencies({ check: vi.fn()
    .mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true) });
  await waitForReadiness([target], deps);
  expect(deps.check).toHaveBeenCalledTimes(6);
  expect(deps.sleep.mock.calls.flat()).toEqual([1000, 2000, 4000, 8000, 10000]);
  expect(deps.snapshot).toHaveBeenCalledTimes(13);
});

it('exhausts exactly eight attempts for a genuinely unhealthy service', async () => {
  const deps = dependencies({ check: vi.fn(async () => false) });
  await expect(waitForReadiness([target], deps)).rejects.toThrow('exhausted');
  expect(deps.check).toHaveBeenCalledTimes(8);
  expect(deps.sleep.mock.calls.flat()).toEqual([1000, 2000, 4000, 8000, 10000, 10000, 10000]);
});

it('does not accept intermittent readiness or one successful final probe', async () => {
  const deps = dependencies({ check: vi.fn(async () => deps.check.mock.calls.length % 2 === 0) });
  await expect(waitForReadiness([target], deps)).rejects.toThrow('dev-jin: fewer than two consecutive healthy rounds');
});

it.each(['stopped', 'errored', 'launching', 'waiting restart'])('never treats PM2 %s as readiness', async status => {
  const deps = dependencies({ snapshot: vi.fn(async () => [{ ...online, status }]) });
  await expect(waitForReadiness([target], deps, fast)).rejects.toThrow(`dev-jin: PM2 ${status}`);
  expect(deps.check).not.toHaveBeenCalled();
});

it('rejects a zero PID even when status says online', async () => {
  const deps = dependencies({ snapshot: vi.fn(async () => [{ ...online, pid: 0 }]) });
  await expect(waitForReadiness([target], deps, fast)).rejects.toThrow('exhausted');
  expect(deps.check).not.toHaveBeenCalled();
});

it.each([
  [{ pid: 456 }, 2], [{ restarts: 15 }, 2],
  [{ pid: 456 }, 3], [{ restarts: 0 }, 3],
])('rejects PID/counter changes %j at sample %s, including during successful HTTP', async (change, sample) => {
  let calls = 0;
  const deps = dependencies({ snapshot: vi.fn(async () => [++calls >= sample ? { ...online, ...change } : online]) });
  await expect(waitForReadiness([target], deps, fast)).rejects.toThrow('dev-jin: PM2 restarted');
});

it('checks every declared HTTP target, not just the kernel', async () => {
  const other = { ...target, app: 'dev-corpus' };
  const deps = dependencies({
    snapshot: vi.fn(async () => [online, { ...online, app: other.app }]),
    check: vi.fn(async value => value.app !== other.app),
  });
  await expect(waitForReadiness([target, other], deps, fast)).rejects.toThrow('exhausted');
  expect(deps.check).toHaveBeenCalledTimes(16);
});

it('rejects an app that stops while HTTP returns 200', async () => {
  let calls = 0;
  const deps = dependencies({
    snapshot: vi.fn(async () => [{ ...online, status: ++calls % 2 ? 'stopped' : 'online' }]),
  });
  await expect(waitForReadiness([target], deps, fast)).rejects.toThrow('exhausted');
});

it.each([200, 503, 302])('uses real DB-aware HTTP liveness, status %s', async status => {
  const paths = [];
  server = createServer((request, response) => {
    paths.push(request.url);
    response.writeHead(status, { Location: '/should-not-follow' });
    response.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const deps = dependencies();
  delete deps.check;
  const run = waitForReadiness([{ ...target, port: server.address().port }], deps, fast);
  if (status === 200) await run;
  else await expect(run).rejects.toThrow('exhausted');
  expect(paths).toEqual(Array(status === 200 ? 2 : 8).fill(target.path));
});

it('recovers after the real five-second transport timeout without raising it', async () => {
  let requests = 0;
  server = createServer((_request, response) => {
    if (++requests === 1) return;
    response.writeHead(200);
    response.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const deps = dependencies();
  delete deps.check;
  await waitForReadiness([{ ...target, port: server.address().port }], deps, fast);
  expect(requests).toBe(3);
}, 10_000);

async function configFixture(config = { apps: [{ name: 'dev-jin', cwd: '/kernel', env: { PORT: 3000 } }] }) {
  work = await mkdtemp(join(tmpdir(), 'deploy-readiness-'));
  const ecosystem = join(work, 'ecosystem.cjs');
  await writeFile(ecosystem, `module.exports = ${JSON.stringify(config)};`);
  vi.stubEnv('PM2_DEPLOY_STOPPED_FILE', '');
  return ecosystem;
}

function mainDependencies(overrides = {}) {
  return {
    snapshot: vi.fn(async () => [online]), wait: vi.fn(async () => {}),
    restartReasons: vi.fn(async () => []), log: vi.fn(), ...overrides,
  };
}

it.each(['dev', 'prod'])('both %s workflows opt in without suppressing failures or changing cron', async scope => {
  const workflow = parse(await readFile(new URL(`../../.github/workflows/deploy-${scope}.yml`, import.meta.url), 'utf8'));
  const step = workflow.jobs.deploy.steps.find(value => value.name === 'Post-deploy pm2 health check');
  expect(step.run).toBe(`./scripts/pm2-health-check.sh ${scope} "$ECOSYSTEM_FILE" --deploy`);
  expect(step['continue-on-error']).toBeUndefined();
  expect(step.if).toBeUndefined();
  expect(await readFile(new URL('../install-pm2-health-cron.sh', import.meta.url), 'utf8')).not.toContain('--deploy');
});

it('runs readiness with the ecosystem inventory', async () => {
  const ecosystem = await configFixture();
  const deps = mainDependencies();
  expect(await main(['dev', ecosystem], deps)).toBe(true);
  expect(deps.wait).toHaveBeenCalledWith([target]);
});

it.each(['stopped', 'errored', 'online'])('only preserves a pre-deploy intentional stop that remains stopped (%s)', async status => {
  const ecosystem = await configFixture();
  const stopped = join(work, 'stopped.json');
  await writeFile(stopped, JSON.stringify(['dev-jin']));
  vi.stubEnv('PM2_DEPLOY_STOPPED_FILE', stopped);
  const deps = mainDependencies({ snapshot: vi.fn(async () => [{ ...online, status }]) });
  expect(await main(['dev', ecosystem], deps)).toBe(true);
  expect(deps.wait).toHaveBeenCalledTimes(status === 'stopped' ? 0 : 1);
});

it('does not exempt a newly stopped app', async () => {
  const ecosystem = await configFixture();
  const deps = mainDependencies({ snapshot: vi.fn(async () => [{ ...online, status: 'stopped' }]) });
  expect(await main(['dev', ecosystem], deps)).toBe(true);
  expect(deps.wait).toHaveBeenCalledWith([target]);
});

it.each(['bad-scope', 'extra-argument', 'missing-file', 'bad-config', 'no-kernel', 'bad-stops', 'snapshot', 'wait', 'diagnostics'])(
  'fails closed without logging arbitrary errors: %s', async failure => {
    const ecosystem = await configFixture();
    const args = ['dev', ecosystem];
    const deps = mainDependencies();
    if (failure === 'bad-scope') args[0] = 'stage';
    if (failure === 'extra-argument') args.push('--ignore');
    if (failure === 'missing-file') args[1] += '.missing';
    if (failure === 'bad-config') await writeFile(ecosystem, 'throw new Error("private subprocess output")');
    if (failure === 'no-kernel') await writeFile(ecosystem, 'module.exports = {apps: []}');
    if (failure === 'bad-stops') vi.stubEnv('PM2_DEPLOY_STOPPED_FILE', join(work, 'missing.json'));
    if (failure === 'snapshot') deps.snapshot.mockRejectedValue(new Error('private subprocess output'));
    if (['wait', 'diagnostics'].includes(failure)) deps.wait.mockRejectedValue(new Error('private subprocess output'));
    if (failure === 'diagnostics') deps.restartReasons.mockRejectedValue(new Error('private subprocess output'));
    expect(await main(args, deps)).toBe(false);
    expect(deps.log.mock.calls.flat().join('\n')).not.toContain('private subprocess output');
    expect(deps.restartReasons).toHaveBeenCalled();
  },
);

it('prints only parsed restart reasons from the last log lines, never raw logs', async () => {
  await configFixture();
  vi.stubEnv('PM2_HOME', work);
  await writeFile(join(work, 'pm2.log'), [
    'x'.repeat(20_000),
    'private arbitrary log contents',
    'App [dev-jin:1] exited with code [1] via signal [SIGABRT] private trailing content',
    'App [prod-jin:2] exited with code [0] via signal [SIGINT]',
    'App [dev-jin:1] exited with code [0] via signal [SIGINT]',
  ].join('\n'));
  expect(await restartReasons(['dev-jin'])).toEqual([
    { app: 'dev-jin', exitCode: 1, signal: 'SIGABRT' },
    { app: 'dev-jin', exitCode: 0, signal: 'SIGINT' },
  ]);
});

it.each(['healthy', 'missing', 'duplicate', 'invalid-pid', 'invalid-count', 'negative-count', 'invalid-status', 'invalid-json'])(
  'validates and allowlists PM2 metadata: %s', async scenario => {
    await configFixture();
    const entry = { name: 'dev-jin', pid: 123, pm2_env: {
      status: 'online', restart_time: 14, exit_code: 0, unstable_restarts: 0,
      PRIVATE_VALUE: 'must-not-be-returned',
    } };
    if (scenario === 'invalid-pid') entry.pid = -1;
    if (scenario === 'invalid-count') entry.pm2_env.restart_time = '14';
    if (scenario === 'negative-count') entry.pm2_env.restart_time = -1;
    if (scenario === 'invalid-status') entry.pm2_env.status = 'private output';
    const data = scenario === 'missing' ? [] : scenario === 'duplicate' ? [entry, entry] : [entry];
    await pm2Fixture(scenario === 'invalid-json' ? '{' : data);
    if (scenario !== 'healthy') {
      await expect(snapshot([target])).rejects.toThrow();
      return;
    }
    expect(await snapshot([target])).toEqual([{ ...online, exitCode: 0, unstableRestarts: 0 }]);
  },
);

it.each([
  ['--deploy'], ['--invalid'], ['--deploy', '--extra'],
])('the actual wrapper rejects unhealthy metadata or invalid arguments %j', async (...flags) => {
  const ecosystem = await configFixture();
  const bin = join(work, process.platform === 'win32' ? 'pm2.cmd' : 'pm2');
  await writeFile(bin, process.platform === 'win32' ? '@echo []\r\n' : '#!/bin/sh\nprintf "[]"\n', { mode: 0o755 });
  const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';
  const result = await exec(bash, ['scripts/pm2-health-check.sh', 'dev', ecosystem, ...flags], {
    env: { ...process.env, PATH: `${work}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}` },
  }).catch(error => error);
  const valid = flags.length === 1 && flags[0] === '--deploy';
  expect(result.code).toBe(valid ? 1 : 2);
  expect(result.stdout + result.stderr).toContain(valid ? 'Deploy readiness failed' : 'expected optional --deploy');
  expect(result.stdout).not.toContain('liveness-probe');
});
