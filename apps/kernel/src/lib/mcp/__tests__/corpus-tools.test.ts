/**
 * Tests for the corpus MCP proxy tools (#1730).
 *
 * These tools are thin proxies to the out-of-process corpus service
 * (apps/corpus): no indexing/search logic lives in the kernel, so what is
 * worth testing here is the auth-gate + proxy contract itself —
 *   - own-DID behavior is preserved; explicit target corpora require live
 *     owner-issued grants and receive target-bound claims and audit records;
 *   - `corpus:read` / `corpus:write` are enforced per-tool through the same
 *     gate every other MCP tool uses (server.ts `requiredScope`);
 *   - the HTTP call shape (method, URL, body) matches apps/corpus/src/routes.ts.
 *
 * `fetch` is mocked throughout — the corpus service is never actually called.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { McpContent, McpToolContext } from '../types';
vi.mock('../../kernel/corpus-audit', () => ({
  recordCorpusAccess: vi.fn(),
}));
vi.mock('../../kernel/corpus-owner', () => ({
  resolveCorpusDid: vi.fn(async (_source: string, did: string) => did),
  authorizeCorpusOwner: vi.fn(async () => true),
  grantedCorpusOwners: vi.fn(async () => []),
  memberCorpusOwners: vi.fn(async () => []),
}));

// Swap the registry for the real corpus tools only, so the scope gate in
// server.ts runs against them without loading every other (DB-backed) tool
// module (same technique as inference-tools.test.ts).
vi.mock('../tools', async () => {
  const { corpusTools } = await import('../tools/corpus');
  const byName = new Map(corpusTools.map((t) => [t.name, t]));
  return { ALL_TOOLS: corpusTools, toolByName: (n: string) => byName.get(n) };
});

describe('target-DID delegation (#3086)', () => {
  const caller = 'did:imajin:jin';
  const target = 'did:imajin:org';
  const operations = [
    ['corpus_search', 'corpus:read', { query: 'ruling' }, 'POST', '/search'],
    ['corpus_status', 'corpus:read', {}, 'GET', '/status'],
    ['corpus_sources_list', 'corpus:read', {}, 'GET', '/status'],
    ['corpus_load', 'corpus:write', { source: 'github:ima-jin/imajin-ai', documents: [] }, 'POST', '/ingest'],
    ['corpus_sync', 'corpus:write', {}, 'POST', '/sync'],
    ['corpus_source_add', 'corpus:write', { source: 'github:ima-jin/imajin-ai' }, 'POST', '/sources'],
    ['corpus_source_remove', 'corpus:write', { source: 'github:ima-jin/imajin-ai' }, 'DELETE', '/source'],
  ] as const;

  beforeEach(() => {
    vi.mocked(resolveCorpusDid).mockResolvedValue(target);
    fetchMock.mockResolvedValue(jsonResponse(200, { results: [], sources: [], totalHits: 0, tokensUsed: 0 }));
  });

  it.each(operations)('%s checks the target grant, mints its claim and records caller/target/tool', async (name, scope, args, method, path) => {
    await call(name, { ...args, onBehalfOf: target }, ctxFor(caller, [scope]));
    expect(authorizeCorpusOwner).toHaveBeenCalledWith(caller, target, scope);
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(url).toBe(`http://localhost:8003/corpus/${encodeURIComponent(target)}${path}`);
    expect(init.method).toBe(method);
    expect(decodeClaimHeader(init.headers.Authorization)).toMatchObject({ did: target, onBehalfOf: caller, scope });
    expect(init.headers).not.toHaveProperty('Cookie');
    expect(init.headers).not.toHaveProperty('X-App-Authorization');
    expect(JSON.stringify(init.body ?? '')).not.toContain('onBehalfOf');
    expect(emitMechanicalAttestation).toHaveBeenCalledWith({
      callerDid: caller, targetDid: target, tool: name, scope,
    });
  });

  it.each(operations)('%s refuses missing/revoked/expired/wrong-audience authority before fetching', async (name, scope, args) => {
    vi.mocked(authorizeCorpusOwner).mockResolvedValue(false);
    await expect(call(name, { ...args, onBehalfOf: target }, ctxFor(caller, [scope])))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining(scope) });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(emitMechanicalAttestation).not.toHaveBeenCalled();
  });

  it.each(['corpus_source_add', 'corpus_source_remove'])('%s never accepts read authority as write authority', async name => {
    vi.mocked(authorizeCorpusOwner).mockImplementation(async (_caller, _target, scope) => scope === 'corpus:read');
    await expect(call(name, { source: 'github:ima-jin/imajin-ai', onBehalfOf: target }, ctxFor(caller, ['corpus:read', 'corpus:write'])))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('corpus:write') });
    const response = await callViaGate(name, ['corpus:read']);
    expect(corpusAuthorizationStatus(response)).toBe(403);
    expect(response.result.structuredContent.requiredScope).toBe('corpus:write');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves decision fields and forwards kind with a known ruling', async () => {
    const hit = {
      id: 'decision:1726:C1:0', kind: 'decision', subject: 'corpus owner', status: 'ruled',
      date: '2026-10-23', author: 'Ryan', quote: 'DECISION ruled c', sourceDid: target,
      permalink: 'https://github.com/ima-jin/imajin-ai/issues/1726#issuecomment-6374011762',
      evidence: ['DECISION ruled c'], url: 'https://github.com/ima-jin/imajin-ai/issues/1726#issuecomment-6374011762',
    };
    fetchMock.mockResolvedValue(jsonResponse(200, { results: [hit], totalHits: 1, tokensUsed: 4 }));
    expect(parseResult(await call('corpus_search', { query: 'corpus owner', kind: 'decision', onBehalfOf: target }, ctxFor(caller, ['corpus:read']))).results).toEqual([hit]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ query: 'corpus owner', kind: 'decision' });
    expect(tool('corpus_search').inputSchema.properties).toHaveProperty('kind', expect.objectContaining({ enum: ['decision'] }));
  });

  it.each([null, '', 'thread', 1, []])('rejects invalid decision kind %j before fetching', async kind => {
    await expect(call('corpus_search', { query: 'corpus owner', kind }, ctxFor(caller, ['corpus:read'])))
      .rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retains explicit denial metadata through the MCP dispatch', async () => {
    vi.mocked(authorizeCorpusOwner).mockResolvedValue(false);
    const response = await handleMcpRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'corpus_search', arguments: { query: 'ruling', onBehalfOf: target } },
    }, ctxFor(caller, ['corpus:read']));
    expect(corpusAuthorizationStatus(response!)).toBe(403);
    expect(JSON.stringify(response)).toContain('corpus:read');
  });

  it.each([null, '', 1, {}, 'org', 'did:imajin:has space'])('rejects invalid onBehalfOf %j without any claim', async onBehalfOf => {
    await expect(call('corpus_status', { onBehalfOf }, ctxFor(caller, ['corpus:read']))).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses target/source mismatch before accessing another owner', async () => {
    vi.mocked(resolveCorpusDid).mockResolvedValue('did:imajin:different');
    await expect(call('corpus_source_add', { source: 'github:ima-jin/imajin-ai', onBehalfOf: target }, ctxFor(caller, ['corpus:write'])))
      .rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed on grant storage failure and does not mint a claim', async () => {
    vi.mocked(authorizeCorpusOwner).mockRejectedValueOnce(new Error('offline'));
    await expect(call('corpus_status', { onBehalfOf: target }, ctxFor(caller, ['corpus:read']))).rejects.toThrow('offline');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses access if signed provenance cannot be persisted', async () => {
    vi.mocked(emitMechanicalAttestation).mockRejectedValueOnce(new Error('Corpus access audit unavailable'));
    await expect(call('corpus_status', { onBehalfOf: target }, ctxFor(caller, ['corpus:read']))).rejects.toThrow('audit unavailable');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['corpus_source_add', 'corpus_source_remove'])('%s requires source', async name => {
    await expect(call(name, { onBehalfOf: target }, ctxFor(caller, ['corpus:write']))).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([1, '', 'github:', 'raw-value'])('rejects invalid connector reference %j', async credentialRef => {
    await expect(call('corpus_source_add', { source: 'github:ima-jin/imajin-ai', credentialRef }, ctxFor(caller, ['corpus:write'])))
      .rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('advertises onBehalfOf on every corpus tool', () => {
    for (const entry of corpusTools) {
      expect(entry.inputSchema.properties).toHaveProperty('onBehalfOf');
    }
    expect(corpusAuthorizationStatus({})).toBeUndefined();
    expect(corpusAuthorizationStatus({ result: { structuredContent: { status: 403, requiredScope: 'media:read' } } })).toBeUndefined();
  });
});

const mockResolveGrant = vi.hoisted(() => vi.fn<(did: string, scope: string) => Promise<boolean>>());
vi.mock('../mcp-grant', () => ({
  resolveActiveMcpGrant: (...args: [string, string]) => mockResolveGrant(...args),
}));

// Claim minting (#1772) needs the kernel's node DID; avoid a real DB round
// trip in tests the same way rollup.test.ts / usage-ledger.test.ts do.
vi.mock('../../kernel/node-identity', () => ({
  getNodeDid: vi.fn(async () => 'did:imajin:testnode'),
}));

import { handleMcpRpc } from '../server';
import { corpusTools } from '../tools/corpus';
import { crypto as authCrypto } from '@imajin/auth';
import { grantedCorpusOwners, authorizeCorpusOwner, resolveCorpusDid } from '../../kernel/corpus-owner';
import { recordCorpusAccess as emitMechanicalAttestation } from '../../kernel/corpus-audit';
import { corpusAuthorizationStatus } from '../corpus-denial';

const ORIGINAL_ENV = process.env.CORPUS_SERVICE_URL;
const ORIGINAL_AUTH_PRIVATE_KEY = process.env.AUTH_PRIVATE_KEY;
const TEST_KERNEL_KEYPAIR = authCrypto.generateKeypair();

/** Decodes an `Imajin-Claim <encoded>.<sig>` header back to its claim object, verifying the signature. */
function decodeClaimHeader(header: string): Record<string, unknown> {
  const [, token] = header.split(' ');
  const separatorIndex = token.lastIndexOf('.');
  const encodedClaim = token.slice(0, separatorIndex);
  const signature = token.slice(separatorIndex + 1);
  expect(authCrypto.verifySync(signature, encodedClaim, TEST_KERNEL_KEYPAIR.publicKey)).toBe(true);
  return JSON.parse(Buffer.from(encodedClaim, 'base64url').toString('utf8'));
}

function tool(name: string) {
  const t = corpusTools.find((x) => x.name === name);
  if (!t) throw new Error(`tool ${name} not found`);
  return t;
}

function ctxFor(did: string, scopes: string[]): McpToolContext {
  return { did, appDid: 'did:imajin:mcp-connector', scopes: new Set(scopes) };
}

async function call(name: string, args: Record<string, unknown>, ctx: McpToolContext): Promise<McpContent[]> {
  return (await tool(name).handler(args, ctx)) as McpContent[];
}

function parseResult(content: McpContent[]) {
  return JSON.parse(content[0].text);
}

/** Gate-level call, through the real handleMcpRpc dispatch + scope check. */
function callViaGate(name: string, scopes: string[]) {
  const ctx = ctxFor('did:imajin:user', scopes);
  return handleMcpRpc(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } },
    ctx,
  ) as Promise<any>;
}

let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => body,
  };
}

beforeEach(() => {
  vi.mocked(authorizeCorpusOwner).mockResolvedValue(true);
  vi.mocked(emitMechanicalAttestation).mockReset().mockResolvedValue();
  vi.mocked(resolveCorpusDid).mockImplementation(async (_source, did) => did);
  vi.mocked(grantedCorpusOwners).mockResolvedValue([]);
  mockResolveGrant.mockReset();
  mockResolveGrant.mockResolvedValue(false);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  delete process.env.CORPUS_SERVICE_URL;
  process.env.AUTH_PRIVATE_KEY = TEST_KERNEL_KEYPAIR.privateKey;
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (ORIGINAL_ENV === undefined) delete process.env.CORPUS_SERVICE_URL;
  else process.env.CORPUS_SERVICE_URL = ORIGINAL_ENV;
  if (ORIGINAL_AUTH_PRIVATE_KEY === undefined) delete process.env.AUTH_PRIVATE_KEY;
  else process.env.AUTH_PRIVATE_KEY = ORIGINAL_AUTH_PRIVATE_KEY;
});

// ─── Registration ────────────────────────────────────────────────────────────

describe('corpus tool registration', () => {
  it('exports search, load, sync, and status', () => {
    expect(corpusTools.map((t) => t.name)).toEqual([
      'corpus_search',
      'corpus_load',
      'corpus_sync',
      'corpus_status',
      'corpus_sources_list',
      'corpus_source_add',
      'corpus_source_remove',
    ]);
  });

  it('gates read tools on corpus:read and write tools on corpus:write', () => {
    expect(tool('corpus_search').requiredScope).toBe('corpus:read');
    expect(tool('corpus_status').requiredScope).toBe('corpus:read');
    expect(tool('corpus_load').requiredScope).toBe('corpus:write');
    expect(tool('corpus_sync').requiredScope).toBe('corpus:write');
  });
});

// ─── CorpusAccessClaim attachment (#1772) ───────────────────────────────────

describe('CorpusAccessClaim attachment', () => {
  it('attaches a claim whose sub (did) is the acting DID, scoped and signed by the kernel', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { results: [], totalHits: 0, freshness: [], tokensUsed: 0 }));

    await call('corpus_search', { query: 'x' }, ctxFor('did:imajin:alice', ['corpus:read']));

    const [, init] = fetchMock.mock.calls[0];
    const claim = decodeClaimHeader(init.headers.Authorization);
    expect(claim).toMatchObject({
      did: 'did:imajin:alice',
      scope: 'corpus:read',
      aud: 'corpus',
      alg: 'Ed25519',
      issuerDid: 'did:imajin:testnode',
    });
    expect(claim.expiresAt as number).toBeGreaterThan(claim.issuedAt as number);
  });

  it('scopes a write-tool claim as corpus:write, never corpus:read', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ingested: 0 }));

    await call('corpus_load', { source: 'x', documents: [] }, ctxFor('did:imajin:alice', ['corpus:write']));

    const [, init] = fetchMock.mock.calls[0];
    const claim = decodeClaimHeader(init.headers.Authorization);
    expect(claim.scope).toBe('corpus:write');
  });

  it('mints a fresh nonce per call, never reusing one across requests', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { results: [], totalHits: 0, freshness: [], tokensUsed: 0 }));

    await call('corpus_search', { query: 'x' }, ctxFor('did:imajin:alice', ['corpus:read']));
    await call('corpus_search', { query: 'y' }, ctxFor('did:imajin:alice', ['corpus:read']));

    const first = decodeClaimHeader(fetchMock.mock.calls[0][1].headers.Authorization);
    const second = decodeClaimHeader(fetchMock.mock.calls[1][1].headers.Authorization);
    expect(first.nonce).not.toBe(second.nonce);
  });
});

// ─── corpus_search ───────────────────────────────────────────────────────────

describe('corpus_search', () => {
  it('searches discovered granted owners before the principal for unscoped searches', async () => {
    vi.mocked(grantedCorpusOwners).mockResolvedValue(['did:imajin:org']);
    fetchMock.mockImplementation(async (url: string) => jsonResponse(200, {
      results: url.includes(encodeURIComponent('did:imajin:org'))
        ? [{ source: 'github:ima-jin/imajin-ai', id: '3089', score: 1, evidence: ['owner ruling'] }] : [],
      totalHits: 1, tokensUsed: 3,
    }));
    const result = parseResult(await call('corpus_search', { query: 'ruling' }, ctxFor('did:imajin:alice', ['corpus:read'])));
    expect(result.results[0].id).toBe('3089');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(decodeClaimHeader(fetchMock.mock.calls[0][1].headers.Authorization)).toMatchObject({
      did: 'did:imajin:org', onBehalfOf: 'did:imajin:alice', scope: 'corpus:read',
    });
  });
  it('resolves the acting DID and proxies to POST /corpus/:did/search', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { results: [], totalHits: 0, freshness: [], tokensUsed: 0 }),
    );

    const ctx = ctxFor('did:imajin:alice', ['corpus:read']);
    const out = parseResult(await call('corpus_search', { query: 'flaky test' }, ctx));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:8003/corpus/did%3Aimajin%3Aalice/search');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ query: 'flaky test' });
    expect(out).toEqual({
      results: [], totalHits: 0, freshness: [], tokensUsed: 0, degraded: [],
      layers: [{ ownerDid: ctx.did, status: 'searched' }],
    });
  });

  it('forwards optional filters only when provided', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { results: [], totalHits: 0, freshness: [], tokensUsed: 0 }));

    await call(
      'corpus_search',
      {
        query: 'auth bug',
        sourceType: 'github',
        state: ['open', 'draft'],
        labels: ['bug'],
        limit: 5,
      },
      ctxFor('did:imajin:alice', ['corpus:read']),
    );

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      query: 'auth bug',
      sourceType: 'github',
      state: ['open', 'draft'],
      labels: ['bug'],
      limit: 5,
    });
  });

  it('requires a query', async () => {
    await expect(
      call('corpus_search', {}, ctxFor('did:imajin:alice', ['corpus:read'])),
    ).rejects.toThrow('query is required');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses a different caller\u2019s own DID in the path, never a shared or cross-DID value', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { results: [], totalHits: 0, freshness: [], tokensUsed: 0 }));

    await call('corpus_search', { query: 'x' }, ctxFor('did:imajin:bob', ['corpus:read']));

    const [url] = fetchMock.mock.calls[0];
    expect(url).toContain(encodeURIComponent('did:imajin:bob'));
    expect(url).not.toContain('alice');
  });

  it('surfaces a non-2xx corpus response as a thrown error', async () => {
    fetchMock.mockResolvedValue(jsonResponse(400, { error: 'query is required' }));

    await expect(
      call('corpus_search', { query: 'x' }, ctxFor('did:imajin:alice', ['corpus:read'])),
    ).rejects.toThrow(/corpus_service_error: 400/);
  });

  it('honours CORPUS_SERVICE_URL when set', async () => {
    process.env.CORPUS_SERVICE_URL = 'http://corpus.internal:9000';
    fetchMock.mockResolvedValue(jsonResponse(200, { results: [], totalHits: 0, freshness: [], tokensUsed: 0 }));

    await call('corpus_search', { query: 'x' }, ctxFor('did:imajin:alice', ['corpus:read']));

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('http://corpus.internal:9000/corpus/did%3Aimajin%3Aalice/search');
  });
});

// ─── corpus_load ─────────────────────────────────────────────────────────────

describe('corpus_load', () => {
  it('proxies to POST /corpus/:did/ingest with the documents array as the body', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { ingested: 2 }));

    const documents = [
      { source: 'github:ima-jin/imajin-ai', id: '1' },
      { source: 'github:ima-jin/imajin-ai', id: '2' },
    ];
    const out = parseResult(
      await call(
        'corpus_load',
        { source: 'github:ima-jin/imajin-ai', documents },
        ctxFor('did:imajin:alice', ['corpus:write']),
      ),
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:8003/corpus/did%3Aimajin%3Aalice/ingest');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(documents);
    expect(out).toEqual({ ingested: 2 });
  });

  it('requires source and a documents array', async () => {
    const ctx = ctxFor('did:imajin:alice', ['corpus:write']);
    await expect(call('corpus_load', { documents: [] }, ctx)).rejects.toThrow('source is required');
    await expect(call('corpus_load', { source: 'x' }, ctx)).rejects.toThrow('documents must be an array');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── corpus_sync ─────────────────────────────────────────────────────────────

describe('corpus_sync', () => {
  it('proxies to POST /corpus/:did/sync', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { sources: [], threadCount: 0 }));
    fetchMock.mockResolvedValue(jsonResponse(200, { synced: true }));

    await call('corpus_sync', { source: 'github:ima-jin/imajin-ai' }, ctxFor('did:imajin:alice', ['corpus:write']));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:8003/corpus/did%3Aimajin%3Aalice/status');
    expect(decodeClaimHeader(fetchMock.mock.calls[0][1].headers.Authorization).scope).toBe('corpus:read');
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('http://localhost:8003/corpus/did%3Aimajin%3Aalice/sync');
    expect(decodeClaimHeader(init.headers.Authorization).scope).toBe('corpus:write');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ source: 'github:ima-jin/imajin-ai' });
  });

  it('registers even though the backend currently answers 501', async () => {
    fetchMock.mockResolvedValue(jsonResponse(501, { error: 'sync is not implemented in v1' }));

    await expect(call('corpus_sync', {}, ctxFor('did:imajin:alice', ['corpus:write']))).rejects.toThrow(
      /corpus_service_error: 501/,
    );
  });
});

// ─── corpus_status ───────────────────────────────────────────────────────────

describe('corpus_status', () => {
  it('takes no arguments and proxies to GET /corpus/:did/status', async () => {
    const freshness = [{ source: 'github:ima-jin/imajin-ai', lastSync: '2026-01-01T00:00:00.000Z', threadCount: 42 }];
    fetchMock.mockResolvedValue(jsonResponse(200, { sources: freshness, threadCount: 42 }));

    const out = parseResult(await call('corpus_status', {}, ctxFor('did:imajin:alice', ['corpus:read'])));

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:8003/corpus/did%3Aimajin%3Aalice/status');
    expect(init.method).toBe('GET');
    expect(out).toEqual({ sources: freshness, threadCount: 42 });
  });
});

// ─── The scope gate ──────────────────────────────────────────────────────────

describe('scope gate', () => {
  it('denies corpus_search to a token without corpus:read', async () => {
    const res = await callViaGate('corpus_search', ['corpus:write']);
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain('insufficient_scope');
    expect(res.result.content[0].text).toContain('corpus:read');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('denies corpus_status to a token without corpus:read', async () => {
    const res = await callViaGate('corpus_status', []);
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain('insufficient_scope');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('denies corpus_load and corpus_sync to a token without corpus:write', async () => {
    for (const name of ['corpus_load', 'corpus_sync']) {
      const res = await callViaGate(name, ['corpus:read']);
      expect(res.result.isError, name).toBe(true);
      expect(res.result.content[0].text, name).toContain('insufficient_scope');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lets a corpus:read token reach the corpus_search handler', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { results: [], totalHits: 0, freshness: [], tokensUsed: 0 }));
    const res = await callViaGate('corpus_search', ['corpus:read']);
    // The gate passed the arg-less call through to the handler, which fails on
    // its own required argument — proof the gate, not the handler, isn't what
    // rejected it.
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).not.toContain('insufficient_scope');
    expect(res.result.content[0].text).toContain('query is required');
  });
});
