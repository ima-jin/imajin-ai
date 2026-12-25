import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export const APPS = [
  { name: 'scorecard', repo: 'imajin-scorecard', service: 'scorecard', pr: 7 },
  { name: 'fixready', repo: 'imajin-fixready', service: null, pr: 33 },
  { name: 'karaoke', repo: 'imajin-karaoke', service: null, pr: 11 },
  { name: 'coffee', repo: 'coffee', service: 'coffee', claimed: true, pr: 32 },
  { name: 'dykil', repo: 'dykil', service: 'dykil', claimed: true, pr: 30 },
  { name: 'events', repo: 'events', service: 'imajin-events', claimed: true, pr: 81 },
  { name: 'learn', repo: 'learn', service: 'learn', claimed: true, pr: 32 },
  { name: 'links', repo: 'links', service: 'links', claimed: true, pr: 15 },
  { name: 'market', repo: 'market', service: 'market', claimed: true, pr: 40 },
];

export const CAPACITY_SQL = `
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SELECT json_build_object(
  'maxConnections', current_setting('max_connections')::int,
  'superuserReserved', current_setting('superuser_reserved_connections')::int,
  'roleReserved', coalesce(current_setting('reserved_connections', true), '0')::int,
  'clientConnections', (
    SELECT count(*) FROM pg_stat_activity
    WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
  )
);
ROLLBACK;
`;

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const run = (command, args, options = {}) => execFileSync(command, args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
  maxBuffer: 8 * 1024 * 1024, ...options,
});

class CheckFailure extends Error {}

// All reported errors are fixed labels. Never serialize PM2 environments,
// response bodies, file contents or subprocess diagnostics (which can be secrets).
function requireCheck(condition, label) {
  if (!condition) throw new CheckFailure(label);
}

function lockedPackage(cwd, read, exists) {
  const npm = exists(join(cwd, 'package-lock.json'));
  const pnpm = exists(join(cwd, 'pnpm-lock.yaml'));
  const foreign = ['yarn.lock', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb'];
  requireCheck(npm !== pnpm && !foreign.some(file => exists(join(cwd, file))), 'lockfile-missing-or-foreign');
  if (npm) {
    const lock = read(join(cwd, 'package-lock.json'));
    return {
      specifier: lock.packages?.['']?.dependencies?.['@ima-jin/db'],
      version: lock.packages?.['node_modules/@ima-jin/db']?.version,
      file: 'package-lock.json',
    };
  }
  const lock = read(join(cwd, 'pnpm-lock.yaml'));
  return { ...lock.importers?.['.']?.dependencies?.['@ima-jin/db'], file: 'pnpm-lock.yaml' };
}

function inspectProcess(app, inventory, scope) {
  const matches = inventory.filter(entry => entry.name === `${scope}-${app.name}`);
  requireCheck(matches.length === 1, 'process-missing-or-duplicated');
  const env = matches[0].pm2_env;
  requireCheck(env?.status === 'online' && matches[0].pid > 0, 'process-not-online');
  requireCheck(env.exec_mode === 'fork_mode' && (env.instances ?? 1) === 1, 'process-not-single-fork');
  requireCheck(env.DB_POOL_MAX === undefined || env.DB_POOL_MAX === '1', 'pool-override-not-one');
  const port = String(env.PORT ?? '');
  requireCheck(/^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535, 'port-invalid');
  const cwd = env.pm_cwd;
  requireCheck(typeof cwd === 'string' && cwd.startsWith('/'), 'process-cwd-invalid');
  return { cwd, env, port };
}

function inspectArtifacts(cwd, io) {
  const read = io.read ?? (file => file.endsWith('.yaml')
    ? parse(readFileSync(file, 'utf8')) : readJson(file));
  const exists = io.exists ?? existsSync;
  const manifest = read(join(cwd, 'package.json'));
  const locked = lockedPackage(cwd, read, exists);
  const installedFile = join(cwd, 'node_modules/@ima-jin/db/package.json');
  const installed = read(installedFile);
  requireCheck(typeof locked.specifier === 'string'
    && manifest.dependencies?.['@ima-jin/db'] === locked.specifier, 'manifest-lock-mismatch');
  // This rollout reviewed the 0.9.6+ patch line, not an arbitrary future major.
  requireCheck(/^0\.9\.(?:[6-9]|[1-9]\d+)$/.test(installed.version), 'shared-package-unsupported');
  requireCheck(locked.version?.split('(')[0] === installed.version, 'installed-package-stale');
  requireCheck(installed.exports?.['./server'] && installed.exports?.['./client'], 'shared-entries-missing');
  return { read, locked, installedFile, version: installed.version };
}

export function inspectApp(app, inventory, scope, io = {}) {
  const { cwd, env, port } = inspectProcess(app, inventory, scope);
  const { read, locked, installedFile, version } = inspectArtifacts(cwd, io);
  const stat = io.stat ?? statSync;
  const readText = io.readText ?? (file => readFileSync(file, 'utf8'));
  const buildFile = join(cwd, '.next/BUILD_ID');
  requireCheck(readText(buildFile).trim().length > 0, 'production-build-missing');
  // Catch the stale install/build/restart ordering from the dev-karaoke incident.
  const lockTime = stat(join(cwd, locked.file)).mtimeMs;
  const packageTime = stat(installedFile).mtimeMs;
  const buildTime = stat(buildFile).mtimeMs;
  requireCheck(buildTime >= Math.max(lockTime, packageTime), 'build-before-install');
  requireCheck(Number.isFinite(env.pm_uptime) && env.pm_uptime >= buildTime, 'restart-before-build');
  const { basePath } = read(join(cwd, '.next/routes-manifest.json'));
  requireCheck(typeof basePath === 'string' && /^(?:\/[a-zA-Z0-9_-]+)*$/.test(basePath), 'base-path-invalid');
  const path = `${basePath}${app.service ? '/api/health' : '/'}`;
  return {
    name: app.name, version,
    // An absent PM2 override is not proof of Next's file-loaded environment.
    poolOverride: env.DB_POOL_MAX ?? 'shared-default',
    url: `http://127.0.0.1:${port}${path}`,
  };
}

export async function probeApp(app, url, fetchImpl = fetch) {
  // No session, x-acting-as, body or redirects: test the app, not a login page.
  const response = await fetchImpl(url, {
    method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15000),
  });
  requireCheck(response.status === 200, 'http-not-200');
  const contentType = response.headers.get('content-type') ?? '';
  if (!app.service) {
    requireCheck(contentType.includes('text/html'), 'html-required');
    await response.body?.cancel();
    return;
  }
  requireCheck(contentType.includes('application/json'), 'json-required');
  const body = await response.json();
  requireCheck(body?.status === 'ok' && body.service === app.service, 'health-contract-failed');
  requireCheck(typeof body.timestamp === 'string' && Number.isFinite(Date.parse(body.timestamp)), 'timestamp-invalid');
  requireCheck(!app.claimed || body.claimed === true, 'vault-app-unclaimed');
}

export async function checkApps(scope, io = {}) {
  requireCheck(['dev', 'prod'].includes(scope), 'scope-invalid');
  const inventory = io.inventory ?? JSON.parse(run('pm2', ['jlist']));
  requireCheck(Array.isArray(inventory), 'inventory-invalid');
  const results = [];
  for (const app of APPS) {
    let stage = 'deployment-artifact-unreadable';
    try {
      const inspected = inspectApp(app, inventory, scope, io);
      stage = 'health-request-failed';
      await probeApp(app, inspected.url, io.fetch);
      results.push({ ...inspected, ok: true });
    } catch (error) {
      // Only our own validation labels are safe; native/library errors may
      // include the input, environment or HTTP response. Never emit those.
      const label = error instanceof CheckFailure ? error.message : stage;
      results.push({ name: app.name, ok: false, failure: label });
    }
  }
  return { check: 'extracted-apps', scope, ok: results.every(result => result.ok), results };
}

export function checkCapacity(sample) {
  const fields = ['maxConnections', 'superuserReserved', 'roleReserved', 'clientConnections'];
  requireCheck(fields.every(field => Number.isSafeInteger(sample?.[field]) && sample[field] >= 0), 'capacity-invalid');
  const { maxConnections, superuserReserved, roleReserved, clientConnections } = sample;
  requireCheck(maxConnections === 100 && superuserReserved === 3 && roleReserved === 0, 'capacity-settings-drift');
  const usable = maxConnections - superuserReserved - roleReserved;
  const ceiling = Math.floor(usable * 0.8);
  const configuredTarget = 2 * (5 + 1 + 1 + APPS.length + 2) + 4 + 2 * 10;
  return {
    check: 'server-capacity', ok: configuredTarget <= ceiling && clientConnections <= ceiling,
    maxConnections, superuserReserved, roleReserved, usable, ceiling, configuredTarget, clientConnections,
  };
}

export async function main(args, io = {}) {
  if (args.length === 2 && args[0] === 'apps' && ['dev', 'prod'].includes(args[1])) {
    return checkApps(args[1], io);
  }
  if (args.length === 1 && args[0] === 'capacity') {
    // libpq's existing operator service/passfile supplies credentials; never
    // accept a connection URL or print psql's error output.
    const output = (io.run ?? run)('psql', [
      '-X', '-w', '-q', '-t', '-A', '--set=ON_ERROR_STOP=1', '--command', CAPACITY_SQL,
    ], { env: { ...process.env, PGCONNECT_TIMEOUT: '5' } });
    return checkCapacity(JSON.parse(output));
  }
  throw new Error('usage');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = await main(process.argv.slice(2));
    console.log(JSON.stringify({ observedAt: new Date().toISOString(), ...report }, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    console.error('Rollout check unavailable. Usage: node scripts/check-extracted-app-rollout.mjs apps <dev|prod> | capacity. Check local PM2, app artifacts or protected libpq configuration; no diagnostics were printed.');
    process.exitCode = 2;
  }
}
