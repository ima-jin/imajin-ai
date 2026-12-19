import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

// Local packing only. Never publishes, changes a version, or touches an app's
// manifest/lockfile. Run from the kernel checkout after installing dependencies.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function installedTool(name) {
  const candidates = [
    join(dirname(process.execPath), name),
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
    `/opt/pnpm/${name}`,
  ];
  const executable = candidates.find(candidate => existsSync(candidate));
  if (!executable) throw new Error(`Required verification tool is not installed: ${name}`);
  return executable;
}
const npm = installedTool('npm');
const pnpm = installedTool('pnpm');
const fixture = mkdtempSync(join(tmpdir(), 'db-next14-'));
const prepared = join(fixture, 'package');
const app = join(fixture, 'app-fixture');
mkdirSync(join(app, 'app', 'api', 'pool'), { recursive: true });
const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, stdio: 'inherit' });
run(pnpm, ['--filter', '@imajin/db', 'build']);
run(process.execPath, ['scripts/prepare-npm-publish.mjs', 'packages/db', prepared]);
const packed = JSON.parse(execFileSync(npm, [
  'pack', prepared, '--ignore-scripts', '--pack-destination', fixture, '--json',
], { cwd: root, encoding: 'utf8' }));
writeFileSync(join(app, 'package.json'), JSON.stringify({
  name: 'db-next14-consumer-fixture',
  private: true,
  scripts: { build: 'next build' },
  dependencies: {
    '@ima-jin/db': `file:${join(fixture, packed[0].filename)}`,
    next: '14.2.35',
    react: '18.3.1',
    'react-dom': '18.3.1',
  },
}, null, 2));
writeFileSync(join(app, 'next.config.mjs'), 'export default { experimental: { cpus: 1 } };\n');
writeFileSync(join(app, 'app', 'layout.js'), `
export default function Layout({children}) { return <html><body>{children}</body></html>; }
`);
writeFileSync(join(app, 'app', 'page.js'), `
'use client';
import { DEFAULT_POOL_MAX } from '@ima-jin/db/client';
export default function Page() { return <p>Pool maximum: {DEFAULT_POOL_MAX}</p>; }
`);
writeFileSync(join(app, 'app', 'api', 'pool', 'route.js'), `
import { getDatabasePoolHealth } from '@ima-jin/db/server';
export function GET() { return Response.json(getDatabasePoolHealth()); }
`);
run(npm, ['install', '--package-lock-only', '--strict-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund'], app);
run(npm, ['ci', '--strict-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund'], app);
run(process.execPath, ['--input-type=module', '-e', `
  import { createRequire } from 'node:module';
  import { getDatabasePoolHealth } from '@ima-jin/db/server';
  import { DEFAULT_POOL_MAX } from '@ima-jin/db/client';
  import '@ima-jin/db';
  const require = createRequire(import.meta.url);
  if (require('@ima-jin/db/client').DEFAULT_POOL_MAX !== 1) throw new Error('CJS client');
  if (typeof require('@ima-jin/db/server').getClient !== 'function') throw new Error('CJS server');
  if (DEFAULT_POOL_MAX !== 1 || getDatabasePoolHealth().max !== 1) throw new Error('pool maximum');
`], app);
run(npm, ['run', 'build'], app);

function clientChunks(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return clientChunks(path);
    return entry.name.endsWith('.js') ? [readFileSync(path, 'utf8')] : [];
  });
}
const chunks = clientChunks(join(app, '.next', 'static', 'chunks'));
assert.ok(chunks.length > 0);
for (const chunk of chunks) {
  assert.doesNotMatch(chunk, /DB_ACQUIRE_TIMEOUT|DB_QUERY_TIMEOUT|DATABASE_URL|idle_in_transaction_session_timeout|postgres\.js/);
}
console.log('PASS: strict Next 14 locked install, ESM/CJS entries, production build and browser chunks.');
