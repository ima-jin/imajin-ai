import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { loadWatchdogCredential, WATCHDOG_KEY_PURPOSE } from '../../deploy/watchdog-credential.mjs';
import { createWatchdogDelivery, createProbe } from '../../deploy/liveness-probe.mjs';
import { createKernelDeps } from '../lib/provision-service-bootstrap.ts';

const mocks = vi.hoisted(() => ({ cron: vi.fn(), watchdog: vi.fn() }));
vi.mock('../lib/cron-secret-grant.ts', () => ({ ensureCronSecretGrant: mocks.cron }));
vi.mock('../lib/watchdog-key-grant.ts', async importOriginal => ({
  ...await importOriginal(),
  ensureWatchdogKeyGrant: (...args) => mocks.watchdog(...args),
}));

let work;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  if (work) { await rm(work, { recursive: true, force: true }); work = undefined; }
});

async function fixture(content) {
  work = await mkdtemp(join(tmpdir(), 'watchdog-credential-'));
  const envFile = join(work, '.env.local');
  const privateKey = randomBytes(32).toString('hex');
  const key = randomBytes(32).toString('hex');
  const ack = { used: vi.fn(), discarded: vi.fn() };
  await writeFile(envFile, content ?? `KERNEL_CRON_VAULT_BOOTSTRAP_DID=did:imajin:test\nKERNEL_CRON_VAULT_BOOTSTRAP_PRIVATE_KEY=${privateKey}\nUNRELATED=value\n`, { mode: 0o600 });
  const loadFromVault = vi.fn(async () => ({ values: { AUTH_INTERNAL_API_KEY: key }, acks: { AUTH_INTERNAL_API_KEY: ack } }));
  return { envFile, privateKey, key, ack, loadFromVault, loadAuth: async () => ({ loadFromVault }), env: {} };
}

it('loads only the deploy-provisioned bootstrap pair from file in an empty cron environment', async () => {
  const f = await fixture();
  expect(await loadWatchdogCredential(7000, f)).toEqual({ key: f.key, ack: f.ack });
  expect(f.loadFromVault).toHaveBeenCalledWith({
    identity: { did: 'did:imajin:test', privateKey: f.privateKey },
    authServiceUrl: 'http://127.0.0.1:7000/auth',
    resolveGrantByPurpose: WATCHDOG_KEY_PURPOSE,
    purpose: 'liveness-watchdog.ops-events',
    keys: [{ key: 'AUTH_INTERNAL_API_KEY', onMissing: 'degrade' }],
  });
  expect(process.env.AUTH_INTERNAL_API_KEY).not.toBe(f.key);
  expect(f.ack.used).not.toHaveBeenCalled();
  expect(f.ack.discarded).not.toHaveBeenCalled();
});

it.each([
  '', 'KERNEL_CRON_VAULT_BOOTSTRAP_DID=did:imajin:test\n',
  'KERNEL_CRON_VAULT_BOOTSTRAP_DID=invalid\nKERNEL_CRON_VAULT_BOOTSTRAP_PRIVATE_KEY=invalid\n',
])('degrades an absent or malformed bootstrap pair without invoking auth: %j', async content => {
  const f = await fixture(content);
  expect(await loadWatchdogCredential(7000, f)).toBeNull();
  expect(f.loadFromVault).not.toHaveBeenCalled();
});

it.each([0, 65536, '7000', 1.5])('rejects invalid kernel port %j before credential loading', async port => {
  const f = await fixture();
  expect(await loadWatchdogCredential(port, f)).toBeNull();
  expect(f.loadFromVault).not.toHaveBeenCalled();
});

it('degrades missing files, refused grants and thrown fetches without leaking error text', async () => {
  const f = await fixture();
  expect(await loadWatchdogCredential(7000, { ...f, envFile: join(work, 'missing') })).toBeNull();
  f.loadFromVault.mockResolvedValueOnce({ values: {}, acks: {} });
  expect(await loadWatchdogCredential(7000, f)).toBeNull();
  f.loadFromVault.mockRejectedValueOnce(new Error(f.key));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await loadWatchdogCredential(7000, f)).toBeNull();
  expect(log).not.toHaveBeenCalled();
});

it.each([200, 401, 403, 503, 302])('drains five receipts only on accepted HTTP %s and acknowledges once after real use', async status => {
  const f = await fixture();
  vi.stubEnv('AUTH_INTERNAL_API_KEY', '');
  vi.stubEnv('RESTART_ALERT_WEBHOOK', '');
  vi.stubEnv('STATUS_ALERT_WEBHOOK', '');
  const fetch = vi.fn(async () => new Response('{}', { status }));
  vi.stubGlobal('fetch', fetch);
  const load = vi.fn(async () => ({ key: f.key, ack: f.ack }));
  const delivery = createWatchdogDelivery(load);
  const events = Array.from({ length: 5 }, (_, index) => ({
    event: { id: `old-${index}`, app: 'prod-jin', outcome: 'restarted', at: '2026-12-25T11:55:00Z' }, delivered: false,
  }));
  const original = structuredClone(events);
  const persist = vi.fn(async () => {});
  const probe = createProbe({ events }, { pid: async () => 123, check: async () => true, deliver: delivery.deliver, persist });
  expect(await probe.tick([{ app: 'prod-jin', port: 7000 }], { execute: true, kernelPort: 7000 })).toBe(true);
  await delivery.close();
  expect(load).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(5);
  for (const [url, options] of fetch.mock.calls) {
    expect(url).toBe('http://127.0.0.1:7000/jin/api/internal/ops-events');
    expect(options.headers['x-internal-key']).toBe(f.key);
    expect(options.redirect).toBe('error');
  }
  expect(events).toEqual(original.map(receipt => ({ ...receipt, delivered: status === 200 })));
  expect(persist).toHaveBeenCalledTimes(status === 200 ? 6 : 1);
  expect(f.ack.used).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  expect(f.ack.discarded).toHaveBeenCalledTimes(status === 200 ? 0 : 1);
});

it('does not fetch a vault grant on a sweep without deliveries', async () => {
  const load = vi.fn();
  const delivery = createWatchdogDelivery(load);
  await delivery.close();
  expect(load).not.toHaveBeenCalled();
});

it('falls back to the existing webhook when vault custody is unavailable', async () => {
  vi.stubEnv('AUTH_INTERNAL_API_KEY', '');
  vi.stubEnv('RESTART_ALERT_WEBHOOK', 'https://watchdog.invalid/alert');
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  const delivery = createWatchdogDelivery(async () => { throw new Error('unavailable'); });
  expect(await delivery.deliver({ app: 'prod-jin' }, 7000)).toBe(true);
  await delivery.close();
  expect(fetch.mock.calls[0][0]).toBe('https://watchdog.invalid/alert');
  expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('x-internal-key');
});

it('provisions watchdog custody on the same approved deployment path as the cron grant', async () => {
  mocks.cron.mockResolvedValueOnce({ status: 'ok', grantId: 'cron-grant' });
  mocks.watchdog.mockResolvedValueOnce(undefined);
  expect(await createKernelDeps('operator:test').ensureCronSecretGrant('did:imajin:cron'))
    .toEqual({ status: 'ok', grantId: 'cron-grant' });
  expect(mocks.watchdog).toHaveBeenCalledWith('did:imajin:cron', 'operator:test');
  expect(mocks.cron.mock.invocationCallOrder[0]).toBeLessThan(mocks.watchdog.mock.invocationCallOrder[0]);
});

it('does not attempt a watchdog grant after a refused cron provisioning', async () => {
  mocks.cron.mockResolvedValueOnce({ status: 'tier1_unsupported' });
  await createKernelDeps('operator:test').ensureCronSecretGrant('did:imajin:cron');
  expect(mocks.watchdog).not.toHaveBeenCalled();
});

it.each(['new', 'existing', 'mismatch', 'missing-key', 'refused', 'error'])('imports/grants the route key safely: %s', async scenario => {
  const { ensureWatchdogKeyGrant: ensure } = await vi.importActual('../lib/watchdog-key-grant.ts');
  const key = randomBytes(32).toString('hex');
  const deps = {
    read: vi.fn(async () => scenario === 'new' ? undefined : scenario === 'mismatch' ? 'different' : key),
    importKey: vi.fn(async () => {}),
    grant: vi.fn(async () => ({ status: scenario === 'refused' ? 'tier1_unsupported' : 'ok', grantId: 'grant' })),
  };
  if (scenario === 'error') deps.read.mockRejectedValueOnce(new Error(key));
  const result = ensure('did:imajin:cron', 'operator:test', scenario === 'missing-key' ? '' : key, deps);
  if (['new', 'existing'].includes(scenario)) {
    await result;
    expect(deps.importKey).toHaveBeenCalledTimes(scenario === 'new' ? 1 : 0);
    expect(deps.grant).toHaveBeenCalledWith('did:imajin:cron', 'operator:test');
  } else {
    await expect(result).rejects.toThrow('Watchdog vault credential provisioning failed');
    expect(deps.importKey).not.toHaveBeenCalled();
  }
});
