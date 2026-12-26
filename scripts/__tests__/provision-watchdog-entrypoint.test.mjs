import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';

const exec = promisify(execFile);
let root;
afterEach(async () => {
  if (root) { await rm(root, { recursive: true, force: true }); root = undefined; }
});

it.each([
  ['prod', false, false, false, true],
  ['dev', false, false, false, true],
  ['prod', true, false, false, false],
  ['prod', false, true, false, false],
  ['prod', false, false, true, false],
  [undefined, false, false, false, false],
])('native provisioning gates scoped-file writes: env=%s skipped=%s external=%s dryRun=%s', async (environment, skipped, external, dryRun, provision) => {
  root = await mkdtemp(join(tmpdir(), 'watchdog-provision-cli-'));
  await mkdir(join(root, 'scripts/lib'), { recursive: true });
  await mkdir(join(root, 'packages/provision-bootstrap/dist'), { recursive: true });
  const entrypoint = join(root, 'scripts/provision-service-bootstrap.mjs');
  await copyFile(new URL('../provision-service-bootstrap.mjs', import.meta.url), entrypoint);
  await copyFile(new URL('../lib/vault-path-sources.mjs', import.meta.url), join(root, 'scripts/lib/vault-path-sources.mjs'));
  const calls = join(root, 'calls.jsonl');
  const service = { name: 'kernel', ...(external ? { dir: '/external' } : {}) };
  await writeFile(join(root, 'packages/provision-bootstrap/dist/index.mjs'), `
import { appendFileSync } from 'node:fs';
const note = value => appendFileSync(${JSON.stringify(calls)}, JSON.stringify(value) + '\\n');
export const discoverServices = () => [${JSON.stringify(service)}];
export const createKernelDeps = () => ({});
export const provisionServices = async () => {
  note('provision-services');
  return ${skipped ? '[]' : '[{ service: \"kernel\" }]'};
};
export const dryRunServices = async () => { note('dry-run'); return []; };
export const provisionWatchdogCredential = async scope => { note({ fileFor: scope }); };
`);
  const args = ['--all', ...(environment ? ['--env', environment] : []), ...(dryRun ? ['--dry-run'] : [])];
  await exec(process.execPath, [entrypoint, ...args], {
    env: { ...process.env, GITHUB_STEP_SUMMARY: '', VAULT_PATH: join(root, 'vault.json') },
  });
  const recorded = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(recorded).toEqual(dryRun ? ['dry-run']
    : provision ? ['provision-services', { fileFor: environment }] : ['provision-services']);
});
