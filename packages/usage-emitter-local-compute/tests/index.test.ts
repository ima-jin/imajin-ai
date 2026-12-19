import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadKey: vi.fn(), tokenProvider: vi.fn(), kernel: vi.fn(), flush: vi.fn(),
  proxy: vi.fn(), append: vi.fn(), outbox: vi.fn(),
}));
vi.mock('@imajin/auth-client', () => ({ loadAppSigningKey: mocks.loadKey, createAppServiceTokenProvider: mocks.tokenProvider }));
vi.mock('../src/outbox', () => ({
  Outbox: class { constructor(path: string) { mocks.outbox(path); } append = mocks.append; },
  flushOutbox: mocks.flush, kernelRequest: mocks.kernel,
}));
vi.mock('../src/proxy', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/proxy')>(), createComputeProxy: mocks.proxy,
}));
import { main, readConfig, registerEmitters, summaryPath } from '../src/index';

const env = {
  COMPUTE_HOST: 'gx10', IMAJIN_APP_DID: 'did:imajin:gx10-compute',
  IMAJIN_KERNEL_URL: 'https://kernel.test', USAGE_STATE_DIR: '/tmp/compute-state',
};
const tokens = { getToken: vi.fn(), invalidate: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.kernel.mockImplementation(async () => new Response(null));
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('host identity and boot', () => {
  it.each([['--summary'], ['--summary', '2026-02-30'], ['--summary', 'bad'], ['--other', '2026-12-18'], ['--summary', '2026-12-18', 'extra']])('rejects invalid summary arguments %j', (...args) => {
    expect(() => summaryPath(args)).toThrow('Usage:');
  });

  it('prints the host-scoped daily summary without starting proxies or changing registrations', async () => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    mocks.loadKey.mockResolvedValue({ appDid: env.IMAJIN_APP_DID, privateKey: randomUUID() });
    mocks.tokenProvider.mockReturnValue(tokens);
    const summary = { did: env.IMAJIN_APP_DID, incurred: { total: 0, quantities: [{ resource: 'infra:gx10/corpus', quantity: 1, unit: 'requests' }] } };
    mocks.kernel.mockResolvedValueOnce(Response.json(summary));
    const print = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(summaryPath(['--summary', '2026-12-18'])).toBe('/usage/api/summary?window=2026-12-18..2026-12-18');
    await main(['--summary', '2026-12-18']);
    expect(mocks.kernel).toHaveBeenCalledWith(env.IMAJIN_KERNEL_URL, tokens, '/usage/api/summary?window=2026-12-18..2026-12-18', 'GET', undefined);
    expect(JSON.parse(print.mock.calls[0][0])).toEqual(summary);
    expect(mocks.proxy).not.toHaveBeenCalled();
    expect(mocks.outbox).not.toHaveBeenCalled();
  });

  it('validates nonsecret configuration and accepts localhost development', () => {
    expect(readConfig(env)).toMatchObject({ host: 'gx10', appDid: env.IMAJIN_APP_DID });
    expect(readConfig({ ...env, COMPUTE_HOST: 'imajin-ml', IMAJIN_KERNEL_URL: 'http://localhost:3000' }).host).toBe('imajin-ml');
  });

  it.each([
    { COMPUTE_HOST: 'personal' }, { IMAJIN_APP_DID: '' }, { USAGE_STATE_DIR: '' }, { IMAJIN_KERNEL_URL: '' },
    { IMAJIN_KERNEL_URL: 'http://remote.test' }, { IMAJIN_KERNEL_URL: 'https://kernel.test/path' },
    { IMAJIN_KERNEL_URL: 'https://kernel.test?x=y' }, { IMAJIN_KERNEL_URL: 'https://kernel.test#fragment' },
    { IMAJIN_KERNEL_URL: 'https://name@kernel.test' },
  ])('fails closed for invalid boot config %j', invalid => {
    expect(() => readConfig({ ...env, ...invalid })).toThrow();
  });

  it.each(['gx10', 'imajin-ml'] as const)('registers %s sources without a human/acting identity override', async host => {
    await registerEmitters(host, env.IMAJIN_KERNEL_URL, tokens);
    expect(mocks.kernel).toHaveBeenCalledTimes(host === 'gx10' ? 4 : 2);
    for (const call of mocks.kernel.mock.calls) {
      expect(call.slice(0, 4)).toEqual([env.IMAJIN_KERNEL_URL, tokens, '/usage/api/emitters', 'PUT']);
      expect(call[4]).toMatchObject({ source: expect.stringContaining(`infra:${host}:`), config: { host } });
      expect(call[4]).not.toHaveProperty('issuerDid');
      expect(call[4]).not.toHaveProperty('actingFor');
    }
  });

  it('never starts listeners after provision identity mismatch or denied registration', async () => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    mocks.loadKey.mockResolvedValue({ appDid: 'did:imajin:other', privateKey: randomUUID() });
    await expect(main()).rejects.toThrow('identity');
    expect(mocks.proxy).not.toHaveBeenCalled();
    mocks.loadKey.mockResolvedValue({ appDid: env.IMAJIN_APP_DID, privateKey: randomUUID() });
    mocks.kernel.mockRejectedValueOnce(new Error('refused'));
    await expect(main()).rejects.toThrow('refused');
    expect(mocks.proxy).not.toHaveBeenCalled();
  });

  it('loads only the vault-provisioned host key and runs a single bounded flush at a time', async () => {
    vi.useFakeTimers();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const key = { appDid: env.IMAJIN_APP_DID, privateKey: randomUUID() };
    mocks.loadKey.mockResolvedValue(key);
    mocks.tokenProvider.mockReturnValue(tokens);
    const listen = vi.fn();
    const on = vi.fn();
    mocks.proxy.mockReturnValue({ listen, on });
    mocks.flush.mockResolvedValue(0);
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    await main();
    expect(mocks.loadKey).toHaveBeenCalledWith({ kernelUrl: env.IMAJIN_KERNEL_URL, appDid: key.appDid, hostHint: 'gx10' });
    expect(mocks.tokenProvider).toHaveBeenCalledWith({ kernelUrl: env.IMAJIN_KERNEL_URL, ...key });
    expect(listen).toHaveBeenCalledWith(18000, '127.0.0.1');
    expect(mocks.outbox).toHaveBeenCalledWith(env.USAGE_STATE_DIR);
    const row = { quantity: 1 };
    mocks.proxy.mock.calls[0][0].append(row);
    expect(mocks.append).toHaveBeenCalledWith(row);
    mocks.flush.mockRejectedValueOnce(new Error('private failure'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warn).toHaveBeenCalledWith('local-compute: observation/delivery failed; inspect emitter health and retained outbox');
    let complete!: () => void;
    mocks.flush.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.flush).toHaveBeenCalledTimes(3);
    complete();
    await Promise.resolve();
  });
});
