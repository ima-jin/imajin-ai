import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, chmod, stat, readdir, mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { loadWatchdogCredential, watchdogCredentialPath } from '../../deploy/watchdog-credential.mjs';
import { createWatchdogDelivery, createProbe } from '../../deploy/liveness-probe.mjs';
import { provisionWatchdogCredential } from '../lib/provision-watchdog-credential.ts';
import { createKernelDeps } from '../lib/provision-service-bootstrap.ts';

const mocks = vi.hoisted(() => ({ cron: vi.fn(), vault: vi.fn() }));
vi.mock('../lib/cron-secret-grant.ts', () => ({ ensureCronSecretGrant: mocks.cron }));
vi.mock('../../apps/kernel/src/lib/vault/internal-secret.ts', () => ({ getInternalSecret: mocks.vault }));
let work;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  if (work) { await rm(work, { recursive: true, force: true }); work = undefined; }
});

async function fixture() {
  work = await mkdtemp(join(tmpdir(), 'watchdog-credential-'));
  return { file: join(work, 'credential'), key: randomBytes(32).toString('hex') };
}

it.each(['dev', 'prod'])('uses a distinct protected default file for %s', environment => {
  expect(watchdogCredentialPath(environment, {})).toMatch(new RegExp(`pm2-ops-events-key\\.${environment}$`));
});
it.each(['', 'staging', '../prod', undefined])('rejects invalid credential-file scope %j', environment => {
  expect(() => watchdogCredentialPath(environment, {})).toThrow('Invalid watchdog environment');
});
it('supports a non-secret credential-path override, never a key argument', () => {
  expect(watchdogCredentialPath('prod', { IMAJIN_LIVENESS_CREDENTIAL_FILE: '/protected/key' })).toBe('/protected/key');
});

it('provisions only a vault-generated ops-events key as 0600 and never grants it to cron', async () => {
  const f = await fixture();
  mocks.vault.mockResolvedValue(f.key);
  await provisionWatchdogCredential('prod', { file: f.file });
  expect(mocks.vault).toHaveBeenCalledTimes(1);
  expect(mocks.vault).toHaveBeenCalledWith('kernel.ops-events');
  expect(await loadWatchdogCredential('prod', f)).toEqual({ key: f.key });
  expect((await stat(f.file)).mode & 0o777).toBe(0o600);
  expect(await readdir(work)).toEqual(['credential']);
  expect(process.env.AUTH_INTERNAL_API_KEY).not.toBe(f.key);
  await provisionWatchdogCredential('prod', { file: f.file });
  expect(await readFile(f.file, 'utf8')).toBe(`${f.key}\n`);
});

it('retains the cron-secret-only production dependency, without any watchdog vault access', async () => {
  mocks.cron.mockResolvedValueOnce({ status: 'ok', grantId: 'cron-grant' });
  expect(await createKernelDeps('operator:test').ensureCronSecretGrant('did:imajin:cron'))
    .toEqual({ status: 'ok', grantId: 'cron-grant' });
  expect(mocks.cron).toHaveBeenCalledTimes(1);
  expect(mocks.cron).toHaveBeenCalledWith('did:imajin:cron', 'operator:test');
  expect(mocks.vault).not.toHaveBeenCalled();
});

it('does not overwrite a working file or expose raw errors when the vault refuses', async () => {
  const f = await fixture();
  await writeFile(f.file, f.key, { mode: 0o600 });
  mocks.vault.mockRejectedValueOnce(new Error(f.key));
  await expect(provisionWatchdogCredential('prod', { file: f.file }))
    .rejects.toThrow('Ops-events credential provisioning failed');
  expect(await readFile(f.file, 'utf8')).toBe(f.key);
  expect(await readdir(work)).toEqual(['credential']);
});

it.each(['', 'invalid', 'a'.repeat(129)])('refuses malformed vault material before writing a file: %j', async key => {
  const f = await fixture();
  await expect(provisionWatchdogCredential('prod', { file: f.file, getSecret: async () => key }))
    .rejects.toThrow('Ops-events credential provisioning failed');
  expect(await readdir(work)).toEqual([]);
});

it('sanitizes file-system provisioning failures and cleans up the temporary file', async () => {
  const f = await fixture();
  await mkdir(f.file);
  await expect(provisionWatchdogCredential('prod', { file: f.file, getSecret: async () => f.key }))
    .rejects.toThrow('Ops-events credential provisioning failed');
  expect(await readdir(work)).toEqual(['credential']);
});

it.each([0o644, 0o640, 0o666])('refuses an exposed credential file with mode %s', async mode => {
  const f = await fixture();
  await writeFile(f.file, f.key, { mode });
  await chmod(f.file, mode);
  expect(await loadWatchdogCredential('prod', f)).toBeNull();
});
it.each(['', 'invalid', 'a'.repeat(129)])('refuses empty, malformed or oversized files: %j', async content => {
  const f = await fixture();
  await writeFile(f.file, content, { mode: 0o600 });
  expect(await loadWatchdogCredential('prod', f)).toBeNull();
});
it('refuses missing files, directories and symlinks instead of following them', async () => {
  const f = await fixture();
  expect(await loadWatchdogCredential('prod', f)).toBeNull();
  expect(await loadWatchdogCredential('prod', { file: work })).toBeNull();
  const target = join(work, 'target');
  await writeFile(target, f.key, { mode: 0o600 });
  await symlink(target, f.file);
  expect(await loadWatchdogCredential('prod', f)).toBeNull();
});

it.each([200, 401, 403, 503, 302])('drains five receipts only on accepted HTTP %s', async status => {
  const f = await fixture();
  for (const name of ['AUTH_INTERNAL_API_KEY', 'RESTART_ALERT_WEBHOOK', 'STATUS_ALERT_WEBHOOK']) vi.stubEnv(name, '');
  const fetch = vi.fn(async () => new Response('{}', { status }));
  vi.stubGlobal('fetch', fetch);
  const load = vi.fn(async () => ({ key: f.key }));
  const delivery = createWatchdogDelivery(load, 'prod');
  const events = Array.from({ length: 5 }, (_, index) => ({
    event: { id: `old-${index}`, app: 'prod-jin', outcome: 'restarted', at: '2026-12-25T11:55:00Z' }, delivered: false,
  }));
  const original = structuredClone(events);
  const persist = vi.fn(async () => {});
  const probe = createProbe({ events }, { pid: async () => 123, check: async () => true, deliver: delivery.deliver, persist });
  expect(await probe.tick([{ app: 'prod-jin', port: 7000 }], { execute: true, kernelPort: 7000 })).toBe(true);
  await delivery.close();
  expect(load).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledWith('prod');
  expect(fetch).toHaveBeenCalledTimes(5);
  for (const [url, options] of fetch.mock.calls) {
    expect(url).toBe('http://127.0.0.1:7000/jin/api/internal/ops-events');
    expect(options.headers['x-ops-events-key']).toBe(f.key);
    expect(options.headers).not.toHaveProperty('x-internal-key');
    expect(options.redirect).toBe('error');
  }
  expect(events).toEqual(original.map(receipt => ({ ...receipt, delivered: status === 200 })));
  expect(persist).toHaveBeenCalledTimes(status === 200 ? 6 : 1);
});
it('does not load a credential on a sweep without deliveries', async () => {
  const load = vi.fn();
  await createWatchdogDelivery(load).close();
  expect(load).not.toHaveBeenCalled();
});
it('retains the existing webhook fallback when scoped custody is unavailable', async () => {
  vi.stubEnv('AUTH_INTERNAL_API_KEY', '');
  vi.stubEnv('RESTART_ALERT_WEBHOOK', 'https://watchdog.invalid/alert');
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  const delivery = createWatchdogDelivery(async () => null, 'prod');
  expect(await delivery.deliver({ app: 'prod-jin' }, 7000)).toBe(true);
  expect(fetch.mock.calls[0][0]).toBe('https://watchdog.invalid/alert');
  expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('x-ops-events-key');
});
it('ignores an inherited kernel-wide key rather than escalating watchdog authority', async () => {
  const key = randomBytes(32).toString('hex');
  vi.stubEnv('AUTH_INTERNAL_API_KEY', key);
  vi.stubEnv('RESTART_ALERT_WEBHOOK', '');
  vi.stubEnv('STATUS_ALERT_WEBHOOK', '');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect(await createWatchdogDelivery(async () => null, 'prod').deliver({ app: 'prod-jin' }, 7000)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});
