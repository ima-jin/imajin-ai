/**
 * `ingestToRelay()` / `checkRelayChain()` (#2061):
 * - Both are non-fatal wrappers around the registry's relay endpoints,
 *   resolved via the shared `registryServiceUrl()` helper from `@imajin/config`.
 * - When neither `REGISTRY_SERVICE_URL` nor the deprecated `REGISTRY_URL` is
 *   configured, both skip the network call (`hasRegistryServiceUrl()` false)
 *   instead of hitting the PORT-based localhost fallback — ingest logs a
 *   warning and returns false; the chain check silently returns false.
 * - When configured, they hit the exact expected registry URL and surface
 *   non-2xx responses / thrown errors as `false` without throwing.
 */
import { describe, it, expect, vi } from 'vitest';
import { stubRegistryResolverEnv } from '@/src/lib/__tests__/registry-resolver-env';

// Heavy suite (embedded PGlite / seed replay / dynamic imports): the 5000ms
// default is too tight on contended CI runners (#2548). Scoped to this file;
// the global default is intentionally left unchanged.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const mocks = vi.hoisted(() => ({
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => mocks.log,
}));

// dfos.ts pulls in the kernel db + node-identity modules at import time, both
// of which call @imajin/db's getClient() eagerly — stub the package so import
// doesn't require a real DATABASE_URL.
vi.mock('@imajin/db', async original => ({
  ...await original<typeof import('@imajin/db')>(),
  getClient: () => vi.fn(),
  createDb: () => ({}),
}));

vi.mock('@/src/db', () => ({
  db: {},
  identities: {},
  identityChains: {},
  credentials: {},
}));

stubRegistryResolverEnv();

describe('ingestToRelay', () => {
  it('skips the relay call and warns when the registry URL is not configured', async () => {
    const { ingestToRelay } = await import('../dfos');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(await ingestToRelay(['jws-token'])).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.log.warn).toHaveBeenCalledTimes(1);
    expect(mocks.log.warn.mock.calls[0][1]).toContain('REGISTRY_SERVICE_URL not set');
  });

  it('POSTs the chain log to the resolved registry URL and returns true on success', async () => {
    process.env.REGISTRY_SERVICE_URL = 'http://localhost:7000/registry';
    const { ingestToRelay } = await import('../dfos');
    const fetchMock = vi.fn(async () => Response.json({ results: [{ status: 'new' }] }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await ingestToRelay(['jws-token'])).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:7000/registry/relay/proof/v1/operations',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ operations: ['jws-token'] }),
      }),
    );
  });

  it('falls back to the deprecated REGISTRY_URL and returns false on a non-2xx response', async () => {
    process.env.REGISTRY_URL = 'http://localhost:7000/registry';
    const { ingestToRelay } = await import('../dfos');
    const fetchMock = vi.fn(async () => new Response('boom', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await ingestToRelay(['jws-token'])).toBe(false);
    expect(mocks.log.error).toHaveBeenCalledTimes(1);
  });

  it('returns false when the fetch throws', async () => {
    process.env.REGISTRY_SERVICE_URL = 'http://localhost:7000/registry';
    const { ingestToRelay } = await import('../dfos');
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('connection refused');
    }));

    expect(await ingestToRelay(['jws-token'])).toBe(false);
    expect(mocks.log.error).toHaveBeenCalledTimes(1);
  });
});

describe('relay ingestion outcomes', () => {
  it('accepts an idempotent replay reported as duplicate', async () => {
    process.env.REGISTRY_SERVICE_URL = 'http://localhost:7000/registry';
    const { ingestToRelay } = await import('../dfos');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ results: [{ status: 'duplicate' }] })));
    expect(await ingestToRelay(['original-signed-operation'])).toBe(true);
  });

  it.each([
    { results: [{ status: 'rejected' }] },
    { results: [{ status: 'pending' }] },
    { results: [] },
    { results: [{ status: 'new' }, { status: 'new' }] },
    { results: [{ status: 'unknown' }] },
    {},
  ])('does not mistake HTTP 200 for verified ingestion: %j', async body => {
    process.env.REGISTRY_SERVICE_URL = 'http://localhost:7000/registry';
    const { ingestToRelay } = await import('../dfos');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(body)));
    expect(await ingestToRelay(['operation'])).toBe(false);
  });

  it('refuses an invalid JSON success response', async () => {
    process.env.REGISTRY_SERVICE_URL = 'http://localhost:7000/registry';
    const { ingestToRelay } = await import('../dfos');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('invalid')));
    expect(await ingestToRelay(['operation'])).toBe(false);
  });
});

describe('checkRelayChain', () => {
  it('returns false without calling fetch when the registry URL is not configured', async () => {
    const { checkRelayChain } = await import('../dfos');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(await checkRelayChain('did:dfos:jin')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches the resolved identities URL and returns true on a 200 response', async () => {
    process.env.REGISTRY_SERVICE_URL = 'http://localhost:7000/registry';
    const { checkRelayChain } = await import('../dfos');
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await checkRelayChain('did:dfos:jin')).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:7000/registry/relay/proof/v1/identities/did%3Adfos%3Ajin',
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('returns false when the fetch throws', async () => {
    process.env.REGISTRY_SERVICE_URL = 'http://localhost:7000/registry';
    const { checkRelayChain } = await import('../dfos');
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('connection refused');
    }));

    expect(await checkRelayChain('did:dfos:jin')).toBe(false);
  });
});
