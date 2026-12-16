import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import {
  assertDeclaredCall, parseUpstream, upstreamBinding, upstreamCallInput, upstreamConnectionInput,
  storedUpstreamDeclarations, upstreamDeclarations, upstreamIntent, upstreamPermissions, upstreamProvider,
  upstreamCallUrl, upstreamConsentPermissions, upstreamQueryPermissions, UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE,
} from '../app-upstream-policy';
import { isServiceEligibleScope, scopeEntry } from '@imajin/auth/scope-vocabulary';

const input = () => ({ id: 'catalog', origin: 'https://api.example', paths: [{ path: '/items', methods: ['GET'] }] });
const call = () => ({ memberDid: 'did:imajin:fixture', upstreamId: 'catalog', path: '/items', method: 'GET' });
const intent = () => ({
  domain: 'app-upstream-call-v1', signerDid: 'did:imajin:agent', memberDid: 'did:imajin:member',
  appDid: 'did:imajin:app', upstreamId: 'catalog', method: 'GET', path: '/items',
  bodyHash: 'a'.repeat(64), expiresAt: Date.now() + 60_000,
  nonce: 'nonce_for_contract_test', signature: 'b'.repeat(128),
});

const parameterizedPath = () => ({
  path: '/campaigns/{campaign_id}', methods: ['GET'],
  pathParameters: { campaign_id: { type: 'positive-integer', maxDigits: 20 } },
});
function parameterizedTarget(entry: unknown = parameterizedPath()) {
  return parseUpstream(upstreamDeclarations, { upstreams: [{ ...input(), paths: [entry] }] }).upstreams[0];
}
it.each(['1', '42', '99999999999999999999'])('matches bounded positive integer %s without numeric coercion', id => {
  const target = parameterizedTarget();
  const request = parseUpstream(upstreamCallInput, { ...call(), path: `/campaigns/${id}` });
  expect(upstreamCallUrl(target, request)).toBe(`https://api.example/campaigns/${id}`);
  expect(upstreamPermissions(target)).toEqual(['GET /campaigns/{campaign_id}']);
  expect(upstreamConsentPermissions(target)).toContain(
    'PARAM GET /campaigns/{campaign_id} {campaign_id} positive-integer maxDigits=20',
  );
});
it.each([
  '/campaigns', '/campaigns/', '/campaigns/0', '/campaigns/01', '/campaigns/-1',
  '/campaigns/1.5', '/campaigns/1e3', '/campaigns/abc', '/campaigns/123456789012345678901',
  '/campaigns/42/extra', '/campaigns/42/', '/other/42', '/Campaigns/42',
  '/campaigns/%31', '/campaigns/%2f', '/campaigns/../42', '/campaigns/42?x=1',
  '/campaigns/42#fragment', '/campaigns/4\\2', '/campaigns//42', '/campaigns/{campaign_id}',
  '/campaigns/42\n', '/campaigns/42\r', '/campaigns/4\t2',
])('fails closed on non-matching concrete path %s, including internal callers', path => {
  const request = { ...parseUpstream(upstreamCallInput, call()), path };
  expect(() => assertDeclaredCall(parameterizedTarget(), request))
    .toThrow(expect.objectContaining({ status: 403 }));
});
it('checks method, each independent segment bound, and missing bounds', () => {
  const target = parameterizedTarget({
    path: '/advertisers/{advertiser_id}/campaigns/{campaign_id}', methods: ['GET'],
    pathParameters: {
      advertiser_id: { type: 'positive-integer', maxDigits: 2 },
      campaign_id: { type: 'positive-integer', maxDigits: 3 },
    },
  });
  const request = parseUpstream(upstreamCallInput, { ...call(), path: '/advertisers/12/campaigns/123' });
  expect(() => assertDeclaredCall(target, request)).not.toThrow();
  for (const extra of [
    { method: 'PATCH' as const, reason: 'member-request' as const },
    { path: '/advertisers/123/campaigns/123' }, { path: '/advertisers/12/campaigns/1234' },
    { path: '/advertisers/12/campaigns/abc' },
  ]) expect(() => assertDeclaredCall(target, { ...request, ...extra })).toThrow('Undeclared upstream path or method');
  expect(() => assertDeclaredCall({
    ...target, paths: [{ ...target.paths[0], pathParameters: undefined }],
  }, request)).toThrow('Undeclared upstream path or method');
});
it.each([
  { pathParameters: undefined }, { pathParameters: {} },
  { pathParameters: { other: { type: 'positive-integer' } } },
  { pathParameters: { campaign_id: { type: 'integer' } } },
  { pathParameters: { campaign_id: { regex: '.*' } } },
  { pathParameters: { campaign_id: { type: 'positive-integer', extra: true } } },
  ...[0, 21, 1.5, '2'].map(maxDigits => ({ pathParameters: { campaign_id: { type: 'positive-integer', maxDigits } } })),
  { path: '/campaigns/*' }, { path: '/campaigns/prefix{campaign_id}' },
  { path: '/campaigns/{campaign_id}.json' }, { path: '/campaigns/{Campaign_id}' },
  { path: '/campaigns/{campaign_id}/{campaign_id}' },
  { path: '/campaigns' }, { path: '/campaigns/{missing}' },
])('rejects unbounded, malformed or unused template declarations %#', extra => {
  for (const schema of [upstreamDeclarations, storedUpstreamDeclarations]) {
    expect(schema.safeParse({ upstreams: [{ ...input(), paths: [{ ...parameterizedPath(), ...extra }] }] }).success).toBe(false);
  }
});
it('bounds template count, names and concrete-only intents', () => {
  const names = Array.from({ length: 17 }, (_, i) => `id_${i}`);
  const entry = {
    path: `/${names.map(name => `{${name}}`).join('/')}`, methods: ['GET'],
    pathParameters: Object.fromEntries(names.map(name => [name, { type: 'positive-integer' }])),
  };
  expect(() => parameterizedTarget(entry)).toThrow('Invalid upstream input');
  expect(upstreamCallInput.safeParse({ ...call(), path: parameterizedPath().path }).success).toBe(false);
  expect(upstreamIntent.safeParse({ ...intent(), path: parameterizedPath().path }).success).toBe(false);
  expect(() => parameterizedTarget({
    ...parameterizedPath(), pathParameters: { ['x'.repeat(65)]: { type: 'positive-integer' } },
  })).toThrow('Invalid upstream input');
});
it('defaults bounds canonically and invalidates a changed bound even with identical operation names', () => {
  const original = parameterizedTarget();
  const implicit = parameterizedTarget({
    ...parameterizedPath(), pathParameters: { campaign_id: { type: 'positive-integer' } },
  });
  expect(upstreamBinding('did:imajin:app', implicit)).toBe(upstreamBinding('did:imajin:app', original));
  const narrowed = parameterizedTarget({
    ...parameterizedPath(), pathParameters: { campaign_id: { type: 'positive-integer', maxDigits: 5 } },
  });
  expect(upstreamPermissions(narrowed)).toEqual(upstreamPermissions(original));
  expect(upstreamBinding('did:imajin:app', narrowed)).not.toBe(upstreamBinding('did:imajin:app', original));
});
it('preserves exact-path binding bytes including separately displayed legacy queries', () => {
  const target = { ...boundTarget(), queryParameters: ['page'] };
  const previousBinding = createHash('sha256').update(JSON.stringify([
    'did:imajin:app', target.id, target.origin, target.credentialHeader, target.credentialPrefix,
    ['GET /items', 'GET /me', 'HEAD /items', 'QUERY page'],
  ])).digest('hex');
  expect(upstreamBinding('did:imajin:app', target)).toBe(previousBinding);
});
it('canonicalizes grouped template methods and reordered parameter maps without mutating inputs', () => {
  const path = '/advertisers/{advertiser_id}/campaigns/{campaign_id}';
  const advertiser = { type: 'positive-integer', maxDigits: 10 };
  const campaign = { type: 'positive-integer', maxDigits: 20 };
  const first = parameterizedTarget({
    path, methods: ['GET', 'HEAD'], pathParameters: { advertiser_id: advertiser, campaign_id: campaign },
  });
  const second = parseUpstream(upstreamDeclarations, { upstreams: [{ ...input(), paths: [
    { path, methods: ['HEAD', 'HEAD'], pathParameters: { campaign_id: campaign, advertiser_id: advertiser } },
    { path, methods: ['GET'], pathParameters: { advertiser_id: advertiser, campaign_id: campaign } },
  ] }] }).upstreams[0];
  const before = structuredClone(second);
  expect(upstreamBinding('did:imajin:app', second)).toBe(upstreamBinding('did:imajin:app', first));
  expect(upstreamConsentPermissions(second)).toHaveLength(4);
  expect(second).toEqual(before);
});
it('invalidates swapping bounds between methods on the same template', () => {
  const target = (swapped: boolean) => parseUpstream(upstreamDeclarations, { upstreams: [{ ...input(), paths: [
    { path: '/campaigns/{id}', methods: ['GET'],
      pathParameters: { id: { type: 'positive-integer', maxDigits: swapped ? 20 : 5 } } },
    { path: '/campaigns/{id}', methods: ['POST'],
      pathParameters: { id: { type: 'positive-integer', maxDigits: swapped ? 5 : 20 } } },
  ] }] }).upstreams[0];
  expect(upstreamPermissions(target(false))).toEqual(upstreamPermissions(target(true)));
  expect(upstreamBinding('did:imajin:app', target(false))).not.toBe(upstreamBinding('did:imajin:app', target(true)));
});
it('invalidates changed bound correlations across duplicate method/template entries', () => {
  const target = (crossed: boolean) => parseUpstream(upstreamDeclarations, { upstreams: [{ ...input(), paths: [
    { path: '/a/{a}/b/{b}', methods: ['GET'], pathParameters: {
      a: { type: 'positive-integer', maxDigits: 5 }, b: { type: 'positive-integer', maxDigits: crossed ? 20 : 5 },
    } },
    { path: '/a/{a}/b/{b}', methods: ['GET'], pathParameters: {
      a: { type: 'positive-integer', maxDigits: 20 }, b: { type: 'positive-integer', maxDigits: crossed ? 5 : 20 },
    } },
  ] }] }).upstreams[0];
  const together = target(false);
  const crossed = target(true);
  const request = parseUpstream(upstreamCallInput, { ...call(), path: '/a/123456/b/123456' });
  expect(() => assertDeclaredCall(together, request)).not.toThrow();
  expect(() => assertDeclaredCall(crossed, request)).toThrow('Undeclared upstream path or method');
  expect(upstreamPermissions(together)).toEqual(upstreamPermissions(crossed));
  expect(upstreamBinding('did:imajin:app', together)).not.toBe(upstreamBinding('did:imajin:app', crossed));
});
it.each(['/', '/items/'])('preserves existing exact path %s and refuses a different trailing slash', path => {
  const target = parameterizedTarget({ path, methods: ['GET'] });
  const request = parseUpstream(upstreamCallInput, { ...call(), path });
  expect(upstreamCallUrl(target, request)).toBe(`https://api.example${path}`);
  expect(() => assertDeclaredCall(target, { ...request, path: '/items' }))
    .toThrow('Undeclared upstream path or method');
});
it.each([18, 32])('accepts %i declared query names for new and stored upstreams', count => {
  const queryParameters = Array.from({ length: count }, (_, i) => `param${i}`);
  for (const schema of [upstreamDeclarations, storedUpstreamDeclarations]) {
    const target = parseUpstream(schema, { upstreams: [{ ...input(), queryParameters }] }).upstreams[0];
    expect(target.queryParameters).toEqual(queryParameters);
  }
});
it('rejects 33 declared query names with the existing validation error', () => {
  const queryParameters = Array.from({ length: 33 }, (_, i) => `param${i}`);
  for (const schema of [upstreamDeclarations, storedUpstreamDeclarations]) {
    expect(() => parseUpstream(schema, { upstreams: [{ ...input(), queryParameters }] }))
      .toThrow(expect.objectContaining({ status: 400, message: 'Invalid upstream input' }));
  }
});
it('allows each of 18 declared names but refuses undeclared names and keeps the per-call cap', () => {
  const queryParameters = Array.from({ length: 18 }, (_, i) => `param${i}`);
  const target = parseUpstream(upstreamDeclarations, { upstreams: [{ ...input(), queryParameters }] }).upstreams[0];
  for (const name of queryParameters) {
    const request = parseUpstream(upstreamCallInput, { ...call(), query: { [name]: '1' } });
    expect(upstreamCallUrl(target, request)).toBe(`https://api.example/items?${name}=1`);
  }
  const undeclared = parseUpstream(upstreamCallInput, { ...call(), query: { undeclared: '1' } });
  expect(() => upstreamCallUrl(target, undeclared))
    .toThrow(expect.objectContaining({ status: 403, message: 'Undeclared upstream query parameter' }));
  for (const count of [16, 17]) {
    const query = Object.fromEntries(queryParameters.slice(0, count).map(name => [name, '1']));
    expect(upstreamCallInput.safeParse({ ...call(), query }).success).toBe(count === 16);
    expect(upstreamIntent.safeParse({ ...intent(), query }).success).toBe(count === 16);
  }
});
it.each([
  { domain: 'another-purpose' }, { signerDid: 'invalid' }, { memberDid: 'invalid' }, { appDid: 'invalid' },
  { upstreamId: '' }, { method: 'TRACE' }, { path: '/items?hidden=1' },
  { bodyHash: 'A'.repeat(64) }, { bodyHash: '' }, { expiresAt: -1 }, { expiresAt: 0 },
  { expiresAt: 1.5 }, { expiresAt: Number.POSITIVE_INFINITY }, { expiresAt: Number.MAX_SAFE_INTEGER + 1 },
  { nonce: '' }, { nonce: 'too-short' }, { nonce: 'x'.repeat(129) }, { nonce: 'nonce with spaces' },
  { signature: 'z'.repeat(128) }, { signature: 'a'.repeat(127) }, { publicKey: 'untrusted' },
])('rejects malformed intent field %#', extra => {
  expect(upstreamIntent.safeParse({ ...intent(), ...extra }).success).toBe(false);
  expect(upstreamCallInput.safeParse({ ...call(), intent: { ...intent(), ...extra } }).success).toBe(false);
});
it.each(Object.keys(intent()))('requires intent field %s', field => {
  const value: Record<string, unknown> = intent();
  delete value[field];
  expect(upstreamIntent.safeParse(value).success).toBe(false);
});
it('defaults new declarations to required, permits false, and does not bind the rollout flag', () => {
  const target = parseUpstream(upstreamDeclarations, { upstreams: [input()] }).upstreams[0];
  expect(target.requireIntent).toBe(true);
  expect(upstreamDeclarations.safeParse({ upstreams: [{ ...input(), requireIntent: 'false' }] }).success).toBe(false);
  expect(upstreamBinding('did:imajin:app', { ...target, requireIntent: false }))
    .toBe(upstreamBinding('did:imajin:app', target));
  expect(parseUpstream(storedUpstreamDeclarations, { upstreams: [input()] }).upstreams[0].requireIntent).toBe(false);
  expect(storedUpstreamDeclarations.safeParse({ upstreams: [input(), input()] }).success).toBe(false);
});
it('derives a lowercase host without port or new declaration metadata, while bindings isolate apps on the same host', () => {
  expect(upstreamProvider({ origin: 'https://API.example:8443' })).toBe('api.example');
  const target = parseUpstream(upstreamDeclarations, { upstreams: [input()] }).upstreams[0];
  const first = upstreamBinding('did:imajin:first', target);
  const second = upstreamBinding('did:imajin:second', target);
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(first).not.toBe(second);
  expect(upstreamProvider(target)).toBe('api.example');
  expect(target).not.toHaveProperty('vendor');
});
it('defaults injection shape, not writes, and never self-grants service scopes', () => {
  const target = parseUpstream(upstreamDeclarations, { upstreams: [input()] }).upstreams[0];
  expect(target).toMatchObject({ credentialHeader: 'Authorization', credentialPrefix: 'Bearer ' });
  expect(() => assertDeclaredCall(target, parseUpstream(upstreamCallInput, call()))).not.toThrow();
  for (const scope of [UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE]) {
    expect(scopeEntry(scope)?.connector).toBeNull();
    expect(isServiceEligibleScope(scope)).toBe(false);
  }
  expect(upstreamBinding('did:imajin:app', target)).not.toBe(upstreamBinding('did:imajin:other', target));
});
it.each([
  { id: '' }, { id: '../bad' }, { origin: 'http://api.example' }, { origin: 'not-url' },
  { origin: 'https://api.example/' }, { origin: 'https://user:pass@api.example' },
  { origin: 'https://api.example?x=1' }, { origin: 'https://api.example#x' },
  { credentialHeader: 'Host' }, { credentialHeader: 'Cookie' }, { credentialPrefix: '\r\ninjection' },
  { paths: [] }, { paths: [{ path: '/items', methods: [] }] },
  { paths: [{ path: '/items', methods: ['TRACE'] }] }, { unknown: true },
])('refuses invalid declaration %#', extra => {
  expect(() => parseUpstream(upstreamDeclarations, { upstreams: [{ ...input(), ...extra }] })).toThrow('Invalid upstream input');
});
it.each(['/../secret', '//evil.test', '/items?url=evil', '/items#fragment', '/%2fsecret', '/a\\b', '/items/./hidden', '/items\n', '/items\r', '/items\t', '', 'https://evil.test'])(
  'refuses noncanonical path %s in declaration and invocation', path => {
    expect(upstreamDeclarations.safeParse({ upstreams: [{ ...input(), paths: [{ path, methods: ['GET'] }] }] }).success).toBe(false);
    expect(upstreamCallInput.safeParse({ ...call(), path }).success).toBe(false);
  });
it('refuses duplicate IDs and oversized declaration sets', () => {
  expect(upstreamDeclarations.safeParse({ upstreams: [input(), input()] }).success).toBe(false);
  expect(upstreamDeclarations.safeParse({ upstreams: Array.from({ length: 17 }, (_, i) => ({ ...input(), id: `target-${i}` })) }).success).toBe(false);
  expect(upstreamDeclarations.safeParse({ upstreams: [{ ...input(), paths: Array.from({ length: 65 }, () => input().paths[0]) }] }).success).toBe(false);
});
it.each([
  { memberDid: 'invalid' }, { upstreamId: '' }, { method: 'get' }, { method: 'TRACE' },
  { body: 'read-body' }, { method: 'HEAD', body: '' }, { path: '/x'.repeat(1025) },
  { method: 'POST', body: 'x'.repeat(12001) }, { reason: 'free-text-is-not-a-reason-code' },
  { url: 'https://other.example' }, { headers: { Authorization: 'FAKE_NOT_VALID' } },
  { appDid: 'did:imajin:other' },
])('refuses invalid call %#', extra => {
  expect(upstreamCallInput.safeParse({ ...call(), ...extra }).success).toBe(false);
});
it.each([
  { secret: '' }, { secret: 'x'.repeat(4097) }, { secret: 'bad\nheader' },
  { appDid: 'invalid' }, { upstreamId: '' }, { orgContextDid: 'invalid' }, { unknown: true },
])('refuses invalid member connection %#', extra => {
  expect(upstreamConnectionInput.safeParse({
    appDid: 'did:imajin:app', upstreamId: 'catalog', origin: 'https://api.example', secret: 'FAKE_NOT_VALID', ...extra,
  }).success).toBe(false);
});

const approvedPaths = [
  { path: '/items', methods: ['GET', 'HEAD'] }, { path: '/me', methods: ['GET'] },
];
function boundTarget(paths = approvedPaths) {
  return parseUpstream(upstreamDeclarations, { upstreams: [{ ...input(), paths }] }).upstreams[0];
}
it.each([
  { paths: [{ path: '/other', methods: ['GET', 'HEAD'] }, approvedPaths[1]] },
  { paths: [{ path: '/items', methods: ['GET', 'HEAD', 'DELETE'] }, approvedPaths[1]] },
  { paths: [...approvedPaths, { path: '/other', methods: ['GET'] }] },
  { paths: [approvedPaths[0]] },
  { paths: [{ path: '/items', methods: ['GET'] }, approvedPaths[1]] },
])('invalidates path or method additions, changes and removals %#', ({ paths }) => {
  expect(upstreamBinding('did:imajin:app', boundTarget(paths)))
    .not.toBe(upstreamBinding('did:imajin:app', boundTarget()));
});
it('canonicalizes path/method ordering, repeated pairs and grouping without mutating declarations', () => {
  const original = boundTarget();
  const before = structuredClone(original);
  const reordered = boundTarget([
    approvedPaths[1], { path: '/items', methods: ['HEAD', 'GET'] },
  ]);
  const regrouped = boundTarget([
    { path: '/items', methods: ['HEAD', 'HEAD'] }, approvedPaths[1], { path: '/items', methods: ['GET'] },
  ]);
  expect(upstreamPermissions(original)).toEqual(['GET /items', 'GET /me', 'HEAD /items']);
  for (const equivalent of [original, reordered, regrouped]) {
    expect(upstreamBinding('did:imajin:app', equivalent)).toBe(upstreamBinding('did:imajin:app', original));
  }
  expect(original).toEqual(before);
});

it.each([
  ['cursor', 'page'], ['Authorization'], ['api_key'], ['access_token'], ['Cookie'],
  ['password'], ['secret'], ['credential'], ['bad-name'], ['x'.repeat(65)],
  Array.from({ length: 33 }, (_, i) => `param${i}`), ['page', 'page'],
])('validates declared query names %#', (...names) => {
  const queryParameters = names.flat();
  expect(upstreamDeclarations.safeParse({ upstreams: [{ ...input(), queryParameters }] }).success)
    .toBe(queryParameters.join(',') === 'cursor,page');
});
it.each([
  null, [], 'page=1', { page: 1 }, { page: ['1'] }, { page: {} },
  { page: 'x'.repeat(1025) }, { '': '1' }, { api_key: 'value' }, { Authorization: 'value' },
  { page: 'https://evil.test' }, { page: '//evil.test' }, { page: '/other' },
  { page: '%2f%2fevil.test' }, { page: '1&admin=true' }, { page: '1#fragment' },
  { page: '1\r\nHost: evil.test' }, { page: 'a\\b' }, { page: 'é' },
  Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`param${i}`, '1'])),
])('refuses invalid scalar query %#', query => {
  expect(upstreamCallInput.safeParse({ ...call(), query }).success).toBe(false);
  expect(upstreamIntent.safeParse({ ...intent(), query }).success).toBe(false);
});
it.each([
  null, [], { Authorization: 'value' }, { Cookie: 'value' }, { Host: 'evil.test' },
  { 'Content-Type': 'multipart/form-data' }, { 'X-API-Key': 'value' }, { 'if-match': '"v1"' },
  { 'If-Match': '' }, { 'If-Match': 'x'.repeat(1025) }, { 'If-Match': 'v1\r\nHost: evil.test' },
  { 'If-Match': 1 }, { 'If-Match': 'é' },
])('refuses arbitrary or invalid request headers %#', headers => {
  expect(upstreamCallInput.safeParse({ ...call(), headers }).success).toBe(false);
  expect(upstreamIntent.safeParse({ ...intent(), headers }).success).toBe(false);
});
it.each(['--boundary\r\nContent-Disposition: form-data', 'not-json', ''])('excludes multipart and non-JSON bodies %#', body => {
  expect(upstreamCallInput.safeParse({ ...call(), method: 'POST', reason: 'member-request', body }).success).toBe(false);
});
it('canonicalizes query order and encoding, binds names to consent and refuses undeclared selectors', () => {
  const target = parseUpstream(upstreamDeclarations, { upstreams: [{ ...input(), queryParameters: ['page', 'cursor'] }] }).upstreams[0];
  const request = parseUpstream(upstreamCallInput, { ...call(), query: { page: '2', cursor: 'a+b/c= value' }, headers: { 'If-Match': '"v1"' } });
  expect(upstreamCallUrl(target, request)).toBe('https://api.example/items?cursor=a%2Bb%2Fc%3D+value&page=2');
  expect(upstreamPermissions(target)).toEqual(['GET /items']);
  expect(upstreamQueryPermissions(target)).toEqual(['QUERY cursor', 'QUERY page']);
  expect(upstreamConsentPermissions(target)).toEqual(['GET /items', 'QUERY cursor', 'QUERY page']);
  expect(upstreamBinding('did:imajin:app', target)).toBe(upstreamBinding('did:imajin:app', { ...target, queryParameters: ['cursor', 'page'] }));
  for (const queryParameters of [undefined, [], ['page'], ['page', 'cursor', 'limit']]) {
    expect(upstreamBinding('did:imajin:app', { ...target, queryParameters })).not.toBe(upstreamBinding('did:imajin:app', target));
  }
  expect(() => assertDeclaredCall(target, { ...request, query: { limit: '1' } })).toThrow('Undeclared upstream query');
  expect(() => assertDeclaredCall({ ...target, queryParameters: undefined }, request)).toThrow('Undeclared upstream query');
  expect(upstreamCallInput.safeParse({ ...call(), query: { cursor: 'x'.repeat(1024) }, headers: { 'If-Match': 'x'.repeat(1024) } }).success).toBe(true);
});
it('publishes the same bounded channels and multipart exclusion in the OpenAPI contract', () => {
  const spec = parse(readFileSync('apps/kernel/api-spec/connections.yaml', 'utf8'));
  const declaration = spec.components.schemas.AppUpstream.properties.queryParameters;
  expect(declaration).toMatchObject({ maxItems: 32, uniqueItems: true });
  const bounds = spec.components.schemas.AppUpstream.properties.paths.items.properties.pathParameters;
  expect(bounds).toMatchObject({
    maxProperties: 16, additionalProperties: { additionalProperties: false, required: ['type'],
      properties: { type: { const: 'positive-integer' }, maxDigits: { minimum: 1, maximum: 20, default: 20 } } },
  });
  const review = spec.paths['/api/upstreams'].get.responses['200'].content['application/json'].schema;
  expect(review.required).toEqual(expect.arrayContaining(['permissions', 'operationPermissionCount', 'queryPermissions']));
  expect(review.properties.operationPermissionCount.type).toBe('integer');
  const upstreams = spec.paths['/api/upstreams'].put.requestBody.content['application/json'].schema.properties.upstreams;
  expect(upstreams.maxItems).toBe(16);
  expect(upstreams.items).toEqual({ $ref: '#/components/schemas/AppUpstream' });
  const operation = spec.paths['/api/upstreams/call'].post;
  const input = operation.requestBody.content['application/json'].schema;
  expect(input.additionalProperties).toBe(false);
  const schemas = spec.components.schemas;
  expect(schemas.AppUpstream.properties.requireIntent.default).toBe(true);
  expect(input.properties.intent).toEqual({ $ref: '#/components/schemas/AppUpstreamIntent' });
  expect(input.properties.query).toEqual({ $ref: '#/components/schemas/AppUpstreamQuery' });
  expect(input.properties.headers).toEqual({ $ref: '#/components/schemas/AppUpstreamRequestHeaders' });
  expect(schemas.AppUpstreamIntent.properties.query).toEqual(input.properties.query);
  expect(schemas.AppUpstreamIntent.properties.headers).toEqual(input.properties.headers);
  expect(schemas.AppUpstreamQuery).toMatchObject({ maxProperties: 16, additionalProperties: { maxLength: 1024 } });
  expect(schemas.AppUpstreamRequestHeaders.additionalProperties).toBe(false);
  expect(Object.keys(schemas.AppUpstreamRequestHeaders.properties)).toEqual(['If-Match']);
  const response = operation.responses['200'].content['application/json'].schema;
  expect(response.required).toEqual(['status', 'body', 'headers']);
  expect(response.properties.headers.additionalProperties).toBe(false);
  expect(Object.keys(response.properties.headers.properties)).toEqual(['ETag', 'Retry-After']);
  expect(operation.description).toContain('Multipart upload stays excluded');
});
