/**
 * Tests for the kernel's `instrumentation.ts#register()` (#2357).
 *
 * `register()` is the one place that resolves VAULT_PATH eagerly, at actual
 * server boot — unlike importing apps/kernel/src/lib/vault/index.ts, which
 * `next build` also does (with NODE_ENV=production) while collecting page
 * data, register() only runs when a real Next.js server instance starts. So
 * this is where "the kernel refuses to start in production without
 * VAULT_PATH" must actually be wired up.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('@imajin/logger/db', () => ({}));
const mockSessionResolver = vi.hoisted(() => vi.fn());
const { mockWsRuntime, mockConsentNotifications } = vi.hoisted(() => ({
  mockWsRuntime: vi.fn(), mockConsentNotifications: vi.fn(),
}));
vi.mock('@/src/lib/ws/register-runtime', () => ({ registerWsRuntime: mockWsRuntime }));
vi.mock('@/src/lib/notify/consent-notifications', () => ({ registerConsentNotifications: mockConsentNotifications }));
vi.mock('@/src/lib/auth/session-resolver', () => ({
  registerKernelSessionResolver: mockSessionResolver,
}));
const mockEnsureWebhookSigner = vi.hoisted(() => vi.fn());
const mockEnsureChainObserver = vi.hoisted(() => vi.fn());
const mockStartTailnetPoller = vi.hoisted(() => vi.fn());
const mockRegisterNodeWriter = vi.hoisted(() => vi.fn());
vi.mock('@/src/lib/registry/relay/local-node-writer', () => ({
  registerKernelNodeWriter: mockRegisterNodeWriter,
}));
vi.mock('@/src/lib/tailscale/poller', () => ({ startTailnetPoller: mockStartTailnetPoller }));
vi.mock('@/src/lib/loops/bus-chain', () => ({
  ensureBusChainObserverRegistered: mockEnsureChainObserver,
}));
vi.mock('@/src/lib/auth/register-webhook-signer', () => ({
  ensureWebhookSignerRegistered: mockEnsureWebhookSigner,
}));

const { mockLoadVaultAtBoot, mockProvideVaultInternalApiKey, mockEnsureSettleExecutor, mockEnsureEmissionExecutor } = vi.hoisted(() => ({
  mockLoadVaultAtBoot: vi.fn().mockResolvedValue(undefined),
  mockProvideVaultInternalApiKey: vi.fn().mockResolvedValue(undefined),
  mockEnsureSettleExecutor: vi.fn(),
  mockEnsureEmissionExecutor: vi.fn(),
}));

vi.mock('@/src/lib/vault/vault-repository', () => ({
  loadVaultAtBoot: mockLoadVaultAtBoot,
}));
vi.mock('@/src/lib/auth/provide-vault-internal-api-key', () => ({
  provideVaultInternalApiKey: mockProvideVaultInternalApiKey,
}));
vi.mock('@/src/lib/pay/settle-executor', () => ({
  ensureSettleExecutorRegistered: mockEnsureSettleExecutor,
}));
vi.mock('@/src/lib/pay/emission-executor', () => ({
  ensureEmissionExecutorRegistered: mockEnsureEmissionExecutor,
}));

import { register } from '../instrumentation';

const originalRuntime = process.env.NEXT_RUNTIME;

function setRuntime(value: string | undefined): void {
  if (value === undefined) {
    delete (process.env as Record<string, string | undefined>).NEXT_RUNTIME;
    return;
  }
  (process.env as Record<string, string | undefined>).NEXT_RUNTIME = value;
}

afterEach(() => {
  mockSessionResolver.mockClear();
  mockWsRuntime.mockClear();
  mockConsentNotifications.mockClear();
  setRuntime(originalRuntime);
  mockLoadVaultAtBoot.mockClear();
  mockProvideVaultInternalApiKey.mockClear();
  mockEnsureSettleExecutor.mockClear();
  mockEnsureEmissionExecutor.mockClear();
  mockEnsureWebhookSigner.mockClear();
  mockEnsureChainObserver.mockClear();
  mockStartTailnetPoller.mockClear();
  mockRegisterNodeWriter.mockClear();
});

describe('kernel instrumentation register()', () => {
  it('registers the verified SQL node writer after vault load and before credential emissions', async () => {
    setRuntime('nodejs');
    await register();
    expect(mockRegisterNodeWriter).toHaveBeenCalledOnce();
    expect(mockLoadVaultAtBoot.mock.invocationCallOrder[0])
      .toBeLessThan(mockRegisterNodeWriter.mock.invocationCallOrder[0]);
    expect(mockRegisterNodeWriter.mock.invocationCallOrder[0])
      .toBeLessThan(mockProvideVaultInternalApiKey.mock.invocationCallOrder[0]);
  });
  it('starts the tailnet poll backstop only after signed vault custody has loaded', async () => {
    setRuntime('nodejs');
    await register();
    expect(mockStartTailnetPoller).toHaveBeenCalledOnce();
    expect(mockLoadVaultAtBoot.mock.invocationCallOrder[0])
      .toBeLessThan(mockStartTailnetPoller.mock.invocationCallOrder[0]);
  });
  it('registers the in-process cookie resolver before serving requests', async () => {
    setRuntime('nodejs');
    await register();
    expect(mockSessionResolver).toHaveBeenCalledTimes(1);
    expect(mockWsRuntime).toHaveBeenCalledOnce();
    expect(mockConsentNotifications).toHaveBeenCalledOnce();
  });
  it('registers the signed loop chain observer at server boot', async () => {
    setRuntime('nodejs');
    await register();
    expect(mockEnsureChainObserver).toHaveBeenCalledTimes(1);
  });
  it('registers the shared kernel webhook signer at server boot', async () => {
    setRuntime('nodejs');
    await register();
    expect(mockEnsureWebhookSigner).toHaveBeenCalledTimes(1);
  });
  it('registers the in-process emission executor at boot (#2735)', async () => {
    setRuntime('nodejs');
    await register();
    expect(mockEnsureEmissionExecutor).toHaveBeenCalledTimes(1);
  });
  it('registers the in-process settle executor with the bus at boot (#2642)', async () => {
    setRuntime('nodejs');

    await register();

    expect(mockEnsureSettleExecutor).toHaveBeenCalledTimes(1);
  });

  it('resolves and loads the vault at boot in the nodejs runtime', async () => {
    setRuntime('nodejs');

    await register();

    expect(mockLoadVaultAtBoot).toHaveBeenCalledTimes(1);
  });

  it('propagates a VAULT_PATH resolution failure so the server refuses to start', async () => {
    setRuntime('nodejs');
    mockLoadVaultAtBoot.mockRejectedValueOnce(
      new Error('VAULT_PATH is required in production: refusing to fall back'),
    );

    await expect(register()).rejects.toThrow(/VAULT_PATH is required in production/);
  });

  it('propagates a missing configured vault file so the server refuses to start (#2412)', async () => {
    setRuntime('nodejs');
    mockLoadVaultAtBoot.mockRejectedValueOnce(
      new Error('Configured vault file not found at /tmp/vault.prod.json'),
    );

    await expect(register()).rejects.toThrow(/Configured vault file not found/);
  });

  it('hands @imajin/auth the vault-resolved ATTESTATION_INTERNAL_API_KEY after the vault loads (#2353 step 4)', async () => {
    setRuntime('nodejs');
    const order: string[] = [];
    mockLoadVaultAtBoot.mockImplementationOnce(async () => { order.push('vault'); });
    mockProvideVaultInternalApiKey.mockImplementationOnce(async () => { order.push('key'); });

    await register();

    expect(order).toEqual(['vault', 'key']);
  });

  it('does not hand over a key when the vault itself failed to load (boot refuses to start)', async () => {
    setRuntime('nodejs');
    mockLoadVaultAtBoot.mockRejectedValueOnce(new Error('Configured vault file not found'));

    await expect(register()).rejects.toThrow();

    expect(mockProvideVaultInternalApiKey).not.toHaveBeenCalled();
    expect(mockStartTailnetPoller).not.toHaveBeenCalled();
    expect(mockRegisterNodeWriter).not.toHaveBeenCalled();
    expect(mockRegisterNodeWriter).not.toHaveBeenCalled();
  });

  it('does not load the vault outside the nodejs runtime (e.g. edge)', async () => {
    setRuntime('edge');

    await register();

    expect(mockLoadVaultAtBoot).not.toHaveBeenCalled();
    expect(mockSessionResolver).not.toHaveBeenCalled();
    expect(mockWsRuntime).not.toHaveBeenCalled();
    expect(mockConsentNotifications).not.toHaveBeenCalled();
    expect(mockProvideVaultInternalApiKey).not.toHaveBeenCalled();
    expect(mockEnsureEmissionExecutor).not.toHaveBeenCalled();
    expect(mockEnsureWebhookSigner).not.toHaveBeenCalled();
    expect(mockEnsureChainObserver).not.toHaveBeenCalled();
    expect(mockStartTailnetPoller).not.toHaveBeenCalled();
  });
});
