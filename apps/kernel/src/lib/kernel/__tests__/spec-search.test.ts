import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSearchSpecs, searchSpecSources, type SpecSource } from '../spec-search';

const mocks = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn() }));
vi.mock('../api-specs', () => ({
  listApiSpecServices: mocks.list, readApiSpec: mocks.read, SPEC_MAX_CHARS: 400_000,
}));

const root: SpecSource = {
  service: 'kernel', endpoint: '/spec',
  document: { openapi: '3.1.0', paths: { '/api/health': { get: { summary: 'Health' } } } },
};
const yaml = 'openapi: 3.1.0\npaths:\n  /api/files:\n    get:\n      summary: List files\n';

beforeEach(() => {
  mocks.list.mockReturnValue(['auth', 'cloudflare']);
  mocks.read.mockReturnValue({ endpoint: '/auth/api/spec', content: yaml, truncated: false });
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(yaml)));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('literal operation search', () => {
  const source: SpecSource = {
    service: 'auth', endpoint: '/auth/api/spec',
    document: {
      components: { schemas: { Hidden: { description: 'unrelated component sentinel' } } },
      paths: {
        '/api/grants/{id}': {
          parameters: [{ name: 'id', description: 'Grant selector' }],
          summary: 'Not an operation',
          post: {
            summary: 'Add capability', description: 'Use a BUSINESS identity',
            tags: ['grants'], operationId: 'grant_capability',
            requestBody: { content: { 'application/json': { schema: { description: 'Capability body' } } } },
            'x-ui': { route: '/auth/agents', control: '+ Add capability' },
          },
          delete: { description: 'Revoke capability' },
          'x-internal': { description: 'not an HTTP operation' },
        },
      },
    },
  };

  it('returns method, spec path, nullable summary and exact matching fields', () => {
    expect(searchSpecSources([source], 'business')).toEqual([{
      service: 'auth', endpoint: '/auth/api/spec', method: 'POST', path: '/api/grants/{id}',
      summary: 'Add capability',
      matchingFields: [{ field: '/description', value: 'Use a BUSINESS identity' }],
      'x-ui': { route: '/auth/agents', control: '+ Add capability' },
    }]);
    expect(searchSpecSources([source], 'revoke')[0].summary).toBeNull();
  });

  it.each(['BUSINESS', '/api/grants/{id}', 'POST', 'grants', 'grant_capability', 'Capability body', 'Grant selector'])(
    'matches %s case-insensitively in operation or shared path fields', (query) => {
      expect(searchSpecSources([source], query).some((hit) => hit.method === 'POST')).toBe(true);
    },
  );

  it('escapes JSON Pointer field segments and preserves x-ui page/control', () => {
    const [body] = searchSpecSources([source], 'Capability body');
    expect(body.matchingFields[0].field).toBe('/requestBody/content/application~1json/schema/description');
    expect(searchSpecSources([source], '/auth/agents')[0]['x-ui']).toEqual({
      route: '/auth/agents', control: '+ Add capability',
    });
    expect(searchSpecSources([source], '+ Add capability')[0].matchingFields).toContainEqual({
      field: '/x-ui/control', value: '+ Add capability',
    });
  });

  it('does not match regex syntax, unrelated components, or non-operation metadata', () => {
    for (const query of ['.*', '[invalid', 'unrelated component sentinel', 'Not an operation', 'not an HTTP operation']) {
      expect(searchSpecSources([source], query)).toEqual([]);
    }
  });

  it('searches multiple services and tolerates absent or malformed paths', () => {
    expect(searchSpecSources([source, { ...source, service: 'other' }], 'business').map((hit) => hit.service))
      .toEqual(['auth', 'other']);
    for (const document of [null, {}, { paths: [] }, { paths: { '/x': null, '/y': { get: 'bad' } } }]) {
      expect(searchSpecSources([{ ...source, document }], 'anything')).toEqual([]);
    }
  });
});

describe('spec catalogue loading', () => {
  it('loads local connectors and all manifest HTTP services, including corpus /spec', async () => {
    const { sources, unavailableServices } = await loadSearchSpecs(root);
    expect(unavailableServices).toEqual([]);
    for (const name of ['kernel', 'auth', 'cloudflare', 'events', 'learn', 'market', 'corpus']) {
      expect(sources.some((source) => source.service === name), name).toBe(true);
    }
    expect(sources.map((source) => source.service)).toEqual(
      sources.map((source) => source.service).sort((a, b) => a.localeCompare(b)),
    );
    expect(fetch).toHaveBeenCalledWith('http://localhost:8013/spec', expect.objectContaining({
      redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal),
    }));
    expect(sources.find((source) => source.service === 'corpus')?.endpoint).toBe('/registry/api/specs/corpus');
    for (const [url, init] of vi.mocked(fetch).mock.calls) {
      expect(String(url)).toMatch(/^http:\/\/localhost:\d+\//);
      expect(init).not.toHaveProperty('headers');
      expect(String(url)).not.toMatch(/github\.com|\/project|broker-agent|\/docs/);
    }
  });

  it('does not recurse forever on cyclic YAML aliases or excessively deep fields', () => {
    const cycle: Record<string, unknown> = { summary: 'Matching sentinel' };
    cycle.self = cycle;
    const document = { paths: { '/cycle': { get: cycle } } };
    expect(searchSpecSources([{ ...root, document }], 'Matching sentinel')).toHaveLength(1);
    let deep: Record<string, unknown> = { description: 'too deep' };
    for (let i = 0; i < 70; i++) deep = { nested: deep };
    expect(searchSpecSources([{ ...root, document: { paths: { '/deep': { get: deep } } } }], 'too deep'))
      .toEqual([]);
  });

  it('uses manifest production ports in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await loadSearchSpecs(root);
    expect(fetch).toHaveBeenCalledWith('http://localhost:7006/events/api/spec', expect.any(Object));
  });

  it('keeps local results when a standalone spec request times out', async () => {
    vi.mocked(fetch).mockRejectedValue(new DOMException('Timed out', 'TimeoutError'));
    const result = await loadSearchSpecs(root);
    expect(result.sources).toContainEqual(root);
    expect(result.unavailableServices).toEqual(expect.arrayContaining(['events', 'corpus']));
  });

  it.each([
    ['status failure', () => new Response('unavailable', { status: 502 })],
    ['bad YAML', () => new Response('paths: [')],
    ['invalid document', () => new Response('plain text')],
    ['absent body', () => new Response(null)],
    ['oversized body', () => new Response('x'.repeat(400_001))],
    ['network failure', () => { throw new Error('internal error details'); }],
  ])('isolates %s and reports unavailable services without private errors', async (_label, response) => {
    vi.mocked(fetch).mockImplementation(async () => response());
    const result = await loadSearchSpecs(root);
    expect(result.sources.map((source) => source.service)).toEqual(['auth', 'cloudflare', 'kernel']);
    expect(result.unavailableServices).toContain('events');
    expect(result.unavailableServices).toContain('corpus');
    expect(JSON.stringify(result)).not.toContain('internal error details');
  });

  it.each([
    null,
    { content: yaml, truncated: true },
    { content: 'paths: [', truncated: false },
    { content: 'x'.repeat(400_001), truncated: false },
  ])('reports unreadable local specs and keeps other services (case %#)', async (spec) => {
    mocks.read.mockReturnValue(spec);
    const result = await loadSearchSpecs(root);
    expect(result.unavailableServices).toEqual(['auth', 'cloudflare']);
    expect(result.sources).toContainEqual(root);
    expect(result.sources.some((source) => source.service === 'events')).toBe(true);
  });
});
