/**
 * The kernel's boot-time handoff of its vault-resolved ATTESTATION_INTERNAL_API_KEY
 * to @imajin/auth (#2353 step 4): vault is the only source, a miss is loud.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { resetVaultRetries } from '../../../../../../packages/auth/tests/support/vault-retry-test-env';
import { setVaultInternalApiKey } from '../../../../../../packages/auth/tests/support/internal-post-test-env';

const mocks = vi.hoisted(() => ({
  getInternalSecret: vi.fn(),
  provideInternalApiKey: vi.fn(),
  logError: vi.fn(),
  subscribe: vi.fn(),
}));

vi.mock('../../vault/internal-secret', () => ({
  getInternalSecret: mocks.getInternalSecret,
  internalSecretField: (purpose: string) => `internal-secret:${purpose}`,
}));
vi.mock('../../vault/subscribe', () => ({ subscribeToSecret: mocks.subscribe }));
vi.mock('@imajin/auth', async importOriginal => ({
  ...await importOriginal<typeof import('@imajin/auth')>(),
  provideInternalApiKey: mocks.provideInternalApiKey,
}));
vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: mocks.logError }),
}));

import { provideVaultInternalApiKey } from '../provide-vault-internal-api-key';

beforeEach(() => {
  vi.useFakeTimers();
  resetVaultRetries();
  vi.resetAllMocks();
  setVaultInternalApiKey(undefined);
  delete process.env.ATTESTATION_INTERNAL_API_KEY;
});
afterEach(() => {
  vi.clearAllTimers();
  resetVaultRetries();
  setVaultInternalApiKey(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('provideVaultInternalApiKey', () => {
  it('recovers real act-as auth and readiness when Postgres starts 70 seconds after boot, with no event or restart', async () => {
    const { provideInternalApiKey, requireAuth, getRequiredVaultReadiness } = await vi.importActual<typeof import('@imajin/auth')>('@imajin/auth');
    mocks.provideInternalApiKey.mockImplementation(provideInternalApiKey);
    const key = randomUUID();
    let databaseUp = false;
    mocks.getInternalSecret.mockImplementation(async () => {
      if (!databaseUp) throw new Error('Postgres unavailable');
      return key;
    });
    const actor = 'did:imajin:human';
    const org = 'did:imajin:business';
    vi.stubEnv('AUTH_SERVICE_URL', 'http://kernel.test/auth');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(
      url.endsWith('/api/session') ? { did: actor } : { valid: true, role: 'owner' },
    )));
    const request = (acting = false) => new Request('http://kernel.test/example', {
      headers: { cookie: 'imajin_session=fixture', ...(acting ? { 'x-acting-as': org } : {}) },
    });
    await provideVaultInternalApiKey();
    expect(getRequiredVaultReadiness().ready).toBe(false);
    expect(await requireAuth(request(true))).toMatchObject({ status: 503 });
    expect(await requireAuth(request())).toHaveProperty('identity.id', actor);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(getRequiredVaultReadiness().ready).toBe(false);
    databaseUp = true;
    await vi.advanceTimersByTimeAsync(21_000);
    expect(getRequiredVaultReadiness()).toEqual({ ready: true, pending: 0 });
    expect(await requireAuth(request(true))).toHaveProperty('identity.actingAs', org);
    expect(vi.getTimerCount()).toBe(0);
  }, 30_000);

  it('refreshes the published key on hot reload and retries a failed refresh', async () => {
    mocks.getInternalSecret.mockResolvedValueOnce(randomUUID()).mockRejectedValueOnce(new Error('DB unavailable'));
    await provideVaultInternalApiKey();
    expect(mocks.subscribe).toHaveBeenCalledOnce();
    const reload = mocks.subscribe.mock.calls[0][1] as () => Promise<void>;
    await reload();
    const rotated = randomUUID();
    mocks.getInternalSecret.mockResolvedValue(rotated);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.provideInternalApiKey).toHaveBeenLastCalledWith(rotated);
    expect(mocks.subscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('registers the vault-resolved key for the attestation purpose', async () => {
    mocks.getInternalSecret.mockResolvedValue('vault-resolved-key');

    await provideVaultInternalApiKey();

    expect(mocks.getInternalSecret).toHaveBeenCalledWith('kernel.attestation-internal-api-key');
    expect(mocks.provideInternalApiKey).toHaveBeenCalledWith('vault-resolved-key');
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it('logs an error and registers nothing when the vault cannot resolve it — never falls back to env', async () => {
    process.env.ATTESTATION_INTERNAL_API_KEY = 'env-value-must-be-ignored';
    mocks.getInternalSecret.mockRejectedValue(new Error('vault unavailable'));

    await expect(provideVaultInternalApiKey()).resolves.toBeUndefined();

    expect(mocks.provideInternalApiKey).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledTimes(1);
    delete process.env.ATTESTATION_INTERNAL_API_KEY;
  });

  it('logs an error when the vault hands back an empty value (provideInternalApiKey refuses it)', async () => {
    mocks.getInternalSecret.mockResolvedValue('');
    mocks.provideInternalApiKey.mockImplementation(() => {
      throw new Error('empty key');
    });

    await provideVaultInternalApiKey();

    expect(mocks.logError).toHaveBeenCalledTimes(1);
  });
});
