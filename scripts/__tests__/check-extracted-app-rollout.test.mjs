import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import {
  APPS, CAPACITY_SQL, checkApps, checkCapacity, inspectApp, main, probeApp,
} from '../check-extracted-app-rollout.mjs';

const temporary = [];
const json = (file, value) => writeFileSync(file, JSON.stringify(value));
const timestamp = '2026-12-25T00:00:00.000Z';
const health = app => app.service
  ? Response.json({ status: 'ok', service: app.service, timestamp, claimed: true })
  : new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } });

function fixture(app = APPS[0], manager = 'npm', scope = 'dev') {
  const cwd = mkdtempSync(join(tmpdir(), 'pool-rollout-'));
  temporary.push(cwd);
  mkdirSync(join(cwd, 'node_modules/@ima-jin/db'), { recursive: true });
  mkdirSync(join(cwd, '.next'));
  const manifest = { dependencies: { '@ima-jin/db': '^0.9.6' } };
  json(join(cwd, 'package.json'), manifest);
  if (manager === 'npm') {
    json(join(cwd, 'package-lock.json'), { packages: {
      '': manifest, 'node_modules/@ima-jin/db': { version: '0.9.6' },
    } });
  } else {
    writeFileSync(join(cwd, 'pnpm-lock.yaml'), stringify({ importers: {
      '.': { dependencies: { '@ima-jin/db': { specifier: '^0.9.6', version: '0.9.6(next@14.2.35)' } } },
    } }));
  }
  json(join(cwd, 'node_modules/@ima-jin/db/package.json'), {
    version: '0.9.6', exports: { './server': './dist/server.js', './client': './dist/client.js' },
  });
  writeFileSync(join(cwd, '.next/BUILD_ID'), 'production-build');
  json(join(cwd, '.next/routes-manifest.json'), { basePath: '' });
  const process = {
    name: `${scope}-${app.name}`, pid: 123,
    pm2_env: {
      pm_cwd: cwd, pm_uptime: Date.now() + 10000,
      status: 'online', exec_mode: 'fork_mode', instances: 1, PORT: '3402',
    },
  };
  return { cwd, process, inventory: [process] };
}

afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('deployed package and process acceptance', () => {
  it.each(['npm', 'pnpm'])('reads the real %s lock without importing DB code or credentials', manager => {
    const { inventory } = fixture(APPS[0], manager);
    expect(inspectApp(APPS[0], inventory, 'dev')).toEqual({
      name: 'scorecard', version: '0.9.6', poolOverride: 'shared-default',
      url: 'http://127.0.0.1:3402/api/health',
    });
  });

  it.each(['dev', 'prod'])('uses only the requested %s process, built basePath and loopback port', scope => {
    const { cwd, inventory, process } = fixture(APPS[7], 'pnpm', scope);
    json(join(cwd, '.next/routes-manifest.json'), { basePath: '/links' });
    process.pm2_env.DB_POOL_MAX = '1';
    expect(inspectApp(APPS[7], inventory, scope)).toMatchObject({
      poolOverride: '1', url: 'http://127.0.0.1:3402/links/api/health',
    });
  });

  it('rejects a missing process and a duplicated PM2 replica', () => {
    expect(() => inspectApp(APPS[0], [], 'dev')).toThrow('process-missing-or-duplicated');
    const { process } = fixture();
    expect(() => inspectApp(APPS[0], [process, process], 'dev')).toThrow('process-missing-or-duplicated');
  });

  it.each([
    ['status', 'errored', 'process-not-online'],
    ['exec_mode', 'cluster_mode', 'process-not-single-fork'],
    ['instances', 2, 'process-not-single-fork'],
    ['DB_POOL_MAX', '', 'pool-override-not-one'],
    ['DB_POOL_MAX', '0', 'pool-override-not-one'],
    ['DB_POOL_MAX', '2', 'pool-override-not-one'],
    ['DB_POOL_MAX', '5', 'pool-override-not-one'],
    ['DB_POOL_MAX', '1.5', 'pool-override-not-one'],
    ['DB_POOL_MAX', '-1', 'pool-override-not-one'],
    ['DB_POOL_MAX', '6', 'pool-override-not-one'],
    ['DB_POOL_MAX', ' 1', 'pool-override-not-one'],
    ['PORT', '0', 'port-invalid'],
    ['PORT', '65536', 'port-invalid'],
    ['PORT', '3402/other', 'port-invalid'],
    ['PORT', undefined, 'port-invalid'],
    ['pm_cwd', '../other-app', 'process-cwd-invalid'],
    ['pm_uptime', 0, 'restart-before-build'],
    ['pm_uptime', undefined, 'restart-before-build'],
  ])('rejects %s=%s', (field, value, failure) => {
    const { process, inventory } = fixture();
    process.pm2_env[field] = value;
    expect(() => inspectApp(APPS[0], inventory, 'dev')).toThrow(failure);
  });

  it('rejects an offline pid even if PM2 still says online', () => {
    const { process, inventory } = fixture();
    process.pid = 0;
    expect(() => inspectApp(APPS[0], inventory, 'dev')).toThrow('process-not-online');
  });

  it.each(['pnpm-lock.yaml', 'yarn.lock', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb'])('rejects a foreign %s in an npm deployment', file => {
    const { cwd, inventory } = fixture();
    writeFileSync(join(cwd, file), '');
    expect(() => inspectApp(APPS[0], inventory, 'dev')).toThrow('lockfile-missing-or-foreign');
  });

  it('rejects deployments with no committed lockfile', () => {
    const { inventory } = fixture();
    expect(() => inspectApp(APPS[0], inventory, 'dev', { exists: () => false }))
      .toThrow('lockfile-missing-or-foreign');
  });

  it('rejects manifest/lock drift', () => {
    const { cwd, inventory } = fixture();
    json(join(cwd, 'package.json'), { dependencies: { '@ima-jin/db': '^0.8.0' } });
    expect(() => inspectApp(APPS[0], inventory, 'dev')).toThrow('manifest-lock-mismatch');
  });

  it.each(['0.8.0', '0.9.5', '0.10.0', '1.0.0', '0.9.6-rc.1', '0.9.06'])('rejects unreviewed package %s', version => {
    const { cwd, inventory } = fixture();
    json(join(cwd, 'node_modules/@ima-jin/db/package.json'), { version });
    expect(() => inspectApp(APPS[0], inventory, 'dev')).toThrow('shared-package-unsupported');
  });

  it('catches the stale-node_modules incident even when the lockfile is correct', () => {
    const { cwd, inventory } = fixture();
    json(join(cwd, 'node_modules/@ima-jin/db/package.json'), { version: '0.9.7' });
    expect(() => inspectApp(APPS[0], inventory, 'dev')).toThrow('installed-package-stale');
  });

  it('requires supported server and browser entries', () => {
    const { cwd, inventory } = fixture();
    json(join(cwd, 'node_modules/@ima-jin/db/package.json'), { version: '0.9.6' });
    expect(() => inspectApp(APPS[0], inventory, 'dev')).toThrow('shared-entries-missing');
  });

  it('requires a production build, not an empty .next directory', () => {
    const { cwd, inventory } = fixture();
    writeFileSync(join(cwd, '.next/BUILD_ID'), '');
    expect(() => inspectApp(APPS[0], inventory, 'dev')).toThrow('production-build-missing');
  });

  it('requires a build after both lockfile update and installed package', () => {
    const { inventory } = fixture();
    for (const newer of ['package-lock.json', 'node_modules/@ima-jin/db/package.json']) {
      const stat = file => ({ mtimeMs: file.endsWith(newer) ? 200 : 100 });
      expect(() => inspectApp(APPS[0], inventory, 'dev', { stat })).toThrow('build-before-install');
    }
  });

  it.each(['https://other.test', '//other.test', '/links?token=redacted', '/links/../auth', null])(
    'never derives a non-loopback or ambiguous request from basePath %s', basePath => {
      const { cwd, inventory } = fixture();
      json(join(cwd, '.next/routes-manifest.json'), { basePath });
      expect(() => inspectApp(APPS[0], inventory, 'dev')).toThrow('base-path-invalid');
    },
  );
});

describe('unattended health checks', () => {
  it.each(APPS)('uses the actual $name health contract without signed-in or acting identity', async app => {
    const { inventory } = fixture(app);
    const { url } = inspectApp(app, inventory, 'dev');
    expect(new URL(url).pathname).toBe(app.service ? '/api/health' : '/');
    const fetch = vi.fn(async () => health(app));
    await probeApp(app, url, fetch);
    expect(fetch).toHaveBeenCalledWith(url, {
      method: 'GET', redirect: 'manual', signal: expect.any(AbortSignal),
    });
  });

  it.each([302, 404, 500, 503])('rejects HTTP %s including a redirected login page', async status => {
    await expect(probeApp(APPS[0], 'http://127.0.0.1:3402/api/health', async () => new Response('', { status })))
      .rejects.toThrow('http-not-200');
  });

  it('rejects a JSON response from an HTML-only root and HTML from a health route', async () => {
    await expect(probeApp(APPS[1], 'http://127.0.0.1:3402/', async () => Response.json({ status: 'ok' })))
      .rejects.toThrow('html-required');
    await expect(probeApp(APPS[0], 'http://127.0.0.1:3402/api/health', async () => health(APPS[1])))
      .rejects.toThrow('json-required');
  });

  it.each([
    [{ status: 'degraded', service: 'scorecard', timestamp }, 'health-contract-failed'],
    [{ status: 'ok', service: 'kernel', timestamp }, 'health-contract-failed'],
    [{ status: 'ok', service: 'scorecard', timestamp: 'invalid' }, 'timestamp-invalid'],
    [{ status: 'ok', service: 'scorecard' }, 'timestamp-invalid'],
    [null, 'health-contract-failed'],
  ])('rejects a malformed/unhealthy response %#', async (body, failure) => {
    await expect(probeApp(APPS[0], 'http://127.0.0.1:3402/api/health', async () => Response.json(body)))
      .rejects.toThrow(failure);
  });

  it.each([false, undefined])('rejects an unclaimed vault boot (%s), not just HTTP 200', async claimed => {
    await expect(probeApp(APPS[3], 'http://127.0.0.1:3402/coffee/api/health', async () => Response.json({
      status: 'ok', service: 'coffee', timestamp, claimed,
    }))).rejects.toThrow('vault-app-unclaimed');
  });

  it('reports all nine apps and continues after individual failures without exposing diagnostics', async () => {
    const fixtures = APPS.map(app => fixture(app));
    const inventory = fixtures.flatMap(item => item.inventory);
    for (const entry of inventory) entry.pm2_env.DATABASE_URL = 'redacted-test-marker';
    const result = await checkApps('dev', {
      inventory,
      fetch: async () => { throw new Error('redacted-test-marker'); },
    });
    expect(result.ok).toBe(false);
    expect(result.results).toHaveLength(9);
    expect(result.results.every(row => row.failure === 'health-request-failed')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('redacted-test-marker');
    const unreadable = await checkApps('dev', {
      inventory, read: () => { throw new Error('redacted-test-marker'); },
    });
    expect(unreadable.results.every(row => row.failure === 'deployment-artifact-unreadable')).toBe(true);
    expect(JSON.stringify(unreadable)).not.toContain('redacted-test-marker');
  });

  it('emits only whitelisted deployment fields when every app passes', async () => {
    const fixtures = APPS.map(app => fixture(app));
    let index = 0;
    const result = await main(['apps', 'prod'], {
      inventory: fixtures.map(({ process }) => ({ ...process, name: process.name.replace('dev-', 'prod-') })),
      fetch: async () => health(APPS[index++]),
    });
    expect(result).toMatchObject({ check: 'extracted-apps', scope: 'prod', ok: true });
    expect(result.results).toHaveLength(9);
    expect(Object.keys(result.results[0]).sort()).toEqual(['name', 'ok', 'poolOverride', 'url', 'version']);
  });
});

describe('server-wide capacity, not one database or active queries only', () => {
  const sample = { maxConnections: 100, superuserReserved: 3, roleReserved: 0, clientConnections: 60 };

  it('checks the documented 60/97 target and 77 ceiling independently of observed demand', () => {
    expect(checkCapacity(sample)).toEqual({
      check: 'server-capacity', ok: true, ...sample, usable: 97, ceiling: 77, configuredTarget: 60,
    });
    expect(checkCapacity({ ...sample, clientConnections: 77 }).ok).toBe(true);
    expect(checkCapacity({ ...sample, clientConnections: 78 }).ok).toBe(false);
    expect(checkCapacity({ ...sample, clientConnections: 0 }).configuredTarget).toBe(60);
  });

  it.each([
    null, {}, { ...sample, clientConnections: -1 }, { ...sample, clientConnections: '60' },
    { ...sample, clientConnections: 1.5 }, { ...sample, maxConnections: NaN },
  ])('rejects invalid capacity evidence %#', value => {
    expect(() => checkCapacity(value)).toThrow('capacity-invalid');
  });

  it.each([
    { ...sample, maxConnections: 90 }, { ...sample, superuserReserved: 4 }, { ...sample, roleReserved: 1 },
  ])('rejects unreviewed server-setting drift %#', value => {
    expect(() => checkCapacity(value)).toThrow('capacity-settings-drift');
  });

  it('uses one read-only, bounded, non-interactive psql session without a credential argument', async () => {
    const run = vi.fn(() => JSON.stringify(sample));
    expect((await main(['capacity'], { run })).ok).toBe(true);
    const [command, args, options] = run.mock.calls[0];
    expect(command).toBe('psql');
    expect(args).toEqual(['-X', '-w', '-q', '-t', '-A', '--set=ON_ERROR_STOP=1', '--command', CAPACITY_SQL]);
    expect(options.env.PGCONNECT_TIMEOUT).toBe('5');
    expect(CAPACITY_SQL).toContain('BEGIN READ ONLY;');
    expect(CAPACITY_SQL).toContain("SET LOCAL statement_timeout = '5s'");
    expect(CAPACITY_SQL).toContain("backend_type = 'client backend' AND pid <> pg_backend_pid()");
    expect(CAPACITY_SQL).not.toMatch(/\b(?:datname|state)\s*=/);
  });

  it.each([[], ['apps'], ['apps', 'staging'], ['capacity', 'postgres://not-accepted'], ['other']].map(args => [args]))(
    'rejects unsupported arguments %# before any subprocess or request', async args => {
      const run = vi.fn();
      await expect(main(args, { run })).rejects.toThrow('usage');
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('keeps all nine reviewed repositories and PR links in the current budget runbook', () => {
    const document = readFileSync(new URL('../../docs/ops/postgres-connection-budget.md', import.meta.url), 'utf8');
    expect(APPS).toHaveLength(9);
    for (const app of APPS) expect(document).toContain(`https://github.com/ima-jin/${app.repo}/pull/${app.pr}`);
    expect(document).toContain('not a fleet-wide enforcement certificate');
  });
});
