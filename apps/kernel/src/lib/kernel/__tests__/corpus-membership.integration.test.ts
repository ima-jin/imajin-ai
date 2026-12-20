import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { and, eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { canonicalize, crypto as authCrypto, type Identity } from '@imajin/auth';
import * as auth from '@/src/db/schemas/auth';
import { connectors, orgConnectionMemberGrants } from '@/src/db/schemas/connectors';
import { systemEvents } from '@/src/db/schemas/registry';
import { createRecordEventsHarness, type RecordEventsHarness } from '../../jin/__tests__/pglite-record-events-harness';

const mocks = vi.hoisted(() => ({ db: null as unknown, requireAuth: vi.fn(), fetch: vi.fn() }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'),
  ...await import('@/src/db/schemas/registry'),
  ...await import('@/src/db/schemas/operator-approvals'),
  ...await import('@/src/db/schemas/connectors'),
  get db() { return mocks.db; },
}));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(), requireAuth: mocks.requireAuth,
}));
vi.mock('../node-identity', () => ({ getNodeDid: async () => 'did:imajin:node' }));
vi.mock('../app-nav', () => ({ resolveAppDirectoryForIdentity: async () => [] }));
vi.mock('../../auth/require-internal-api-key', () => ({ requireInternalApiKey: vi.fn() }));
vi.mock('../corpus-owner', async original => ({
  ...await original<typeof import('../corpus-owner')>(),
  resolveCorpusDid: async (source: string, did: string) => source.startsWith('github:') ? ORG : did,
}));
vi.mock('../../mcp/tools', async () => {
  const { corpusTools } = await import('../../mcp/tools/corpus');
  return { ALL_TOOLS: corpusTools, toolByName: (name: string) => corpusTools.find(tool => tool.name === name) };
});
vi.mock('../../mcp/mcp-grant', () => ({ resolveActiveMcpGrant: async () => false }));

import { handleMcpRpc } from '../../mcp/server';
import { corpusAuthorizationStatus } from '../../mcp/corpus-denial';
import { POST as addMember } from '@/app/auth/api/groups/[groupDid]/controllers/route';
import { DELETE as removeMember } from '@/app/auth/api/groups/[groupDid]/controllers/[controllerDid]/route';
import { POST as corpusPost, GET as corpusGet } from '@/app/auth/api/corpus/[operation]/route';
import { listRecordEventsForPrincipal } from '../../jin/record-events';
import { POST as dashboardLoad } from '@/app/auth/corpus/api/load/route';
import { POST as dashboardSync } from '@/app/auth/corpus/api/sync/route';
import { POST as dashboardSyncConfig } from '@/app/auth/corpus/api/sync-config/route';
import { DELETE as dashboardRemove } from '@/app/auth/corpus/api/source/route';
import { GET as dashboardStatus } from '@/app/auth/corpus/api/status/route';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });
const ORG = 'did:imajin:org';
const OWNER = 'did:imajin:owner';
const MEMBER = 'did:imajin:member';
const AGENT = 'did:imajin:agent';
const STRANGER = 'did:imajin:stranger';
const keys = authCrypto.generateKeypair();
const document = { id: 'org-known-document', source: 'github:example/repo', evidence: ['known org ruling'] };
let harness: RecordEventsHarness;

function signedIn(id = OWNER, selectors: Partial<Identity> = {}) {
  mocks.requireAuth.mockResolvedValue({ identity: { id, scope: 'actor', subtype: 'human', ...selectors } });
}
function request(method: string, path: string, body?: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
function rpc(did = MEMBER, scopes = ['corpus:read'], actingFor?: string, name = 'corpus_search', args: Record<string, unknown> = {}) {
  return handleMcpRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: { query: 'known org ruling', onBehalfOf: ORG, ...args } },
  }, { did, appDid: 'did:imajin:mcp-client', scopes: new Set(scopes), ...(actingFor ? { actingFor } : {}) });
}
async function add(role = 'member') {
  signedIn();
  const response = await addMember(request('POST', `/auth/api/groups/${ORG}/controllers`, { did: MEMBER, role }), {
    params: Promise.resolve({ groupDid: ORG }),
  });
  expect(response.status).toBe(201);
}
async function remove() {
  signedIn(OWNER, { actingAs: ORG });
  const response = await removeMember(request('DELETE', `/auth/api/groups/${ORG}/controllers/${MEMBER}`), {
    params: Promise.resolve({ groupDid: ORG, controllerDid: MEMBER }),
  });
  expect(response.status).toBe(200);
}
async function grant(capability = 'corpus:read', delegatorDid = MEMBER, agentDid = AGENT) {
  await harness.db.insert(auth.delegationGrants).values({
    id: 'grant_corpus', delegatorDid, agentDid,
    audience: { type: 'dids', values: [ORG] }, status: 'active', expiresAt: new Date(Date.now() + 60_000),
  });
  await harness.db.insert(auth.delegationGrantCapabilities).values({
    grantId: 'grant_corpus', capability, status: 'active',
  });
}
function expectDocument(response: object | null) {
  const result = (response as { result: { isError: boolean; content: { text: string }[] } }).result;
  expect(result.isError).toBe(false);
  expect(JSON.parse(result.content[0].text).results).toEqual([document]);
}
async function denied(did = MEMBER, scopes = ['corpus:read'], actingFor?: string, name?: string, args?: Record<string, unknown>) {
  mocks.fetch.mockClear();
  const response = await rpc(did, scopes, actingFor, name, args);
  expect(corpusAuthorizationStatus(response!)).toBe(403);
  expect(JSON.stringify(response)).toContain(name?.includes('source') ? 'corpus:write' : 'corpus:read');
  expect(mocks.fetch).not.toHaveBeenCalled();
}
beforeAll(async () => {
  harness = await createRecordEventsHarness();
  mocks.db = harness.db;
  for (const table of [auth.delegationGrantCapabilities, auth.agentProvisions, connectors, orgConnectionMemberGrants]) {
    const config = getTableConfig(table);
    const columns = config.columns.map(column => `"${column.name}" ${column.getSQLType()}`);
    await harness.client.exec(`CREATE SCHEMA IF NOT EXISTS "${config.schema}";
      CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(', ')});`);
  }
});
beforeEach(async () => {
  await harness.client.exec(`TRUNCATE auth.identities, auth.identity_members, auth.attestations,
    auth.delegation_grants, auth.delegation_grant_capabilities, auth.agent_provisions,
    registry.system_events, kernel.connectors, kernel.org_connection_member_grants;`);
  await harness.db.insert(auth.identities).values([
    { id: ORG, scope: 'business', publicKey: ORG },
    ...[OWNER, MEMBER, STRANGER].map(id => ({ id, scope: 'actor', subtype: 'human', publicKey: id })),
    { id: AGENT, scope: 'actor', subtype: 'agent', publicKey: AGENT },
  ]);
  await harness.db.insert(auth.identityMembers).values({ identityDid: ORG, memberDid: OWNER, role: 'owner' });
  vi.stubEnv('AUTH_PRIVATE_KEY', keys.privateKey);
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.fetch.mockReset().mockImplementation(async (url: string) =>
    Response.json(url.endsWith('/status') ? { sources: [], threadCount: 1 } : { results: [document], totalHits: 1, tokensUsed: 4 }));
  signedIn();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => { await harness.close(); });

describe('layered corpus search through real membership storage and MCP', () => {
  function layered(args: Record<string, unknown> = {}, did = MEMBER, actingFor?: string) {
    return rpc(did, ['corpus:read'], actingFor, 'corpus_search', { onBehalfOf: undefined, ...args });
  }
  function payload(response: unknown) {
    const result = (response as { result: { isError: boolean; content: { text: string }[] } }).result;
    expect(result.isError).toBe(false);
    return JSON.parse(result.content[0].text);
  }
  function partitionedResults() {
    mocks.fetch.mockImplementation(async (url: string) => {
      const ownerDid = decodeURIComponent(url.split('/corpus/')[1].split('/')[0]);
      return Response.json({
        results: [{
          ...document, ownerDid: 'untrusted', score: 0.8,
          id: `${ownerDid}-document`, evidence: [`${ownerDid} ruling`],
        }],
        freshness: [{ ownerDid: 'untrusted', source: 'github:example/repo', threadCount: 1, lastSync: '' }],
        totalHits: 1, tokensUsed: 4,
      });
    });
  }
  it('one member call discovers both corpora, labels each owner/source and ranks the org first', async () => {
    await add();
    partitionedResults();
    const result = payload(await layered());
    expect(result.results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([ORG, MEMBER]);
    expect(result.results.every((hit: { source: string }) => hit.source === document.source)).toBe(true);
    expect(result.layers).toEqual([
      { ownerDid: ORG, status: 'searched' }, { ownerDid: MEMBER, status: 'searched' },
    ]);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(await harness.db.select().from(auth.delegationGrants)).toEqual([]);
  });
  it('applies source filters inside authorized layers without switching to the source owner or admitting a stranger', async () => {
    await add();
    partitionedResults();
    const args = { source: 'github:example/repo', ownerDids: [ORG, STRANGER, MEMBER] };
    const result = payload(await layered(args));
    expect(result.results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([ORG, MEMBER]);
    expect(result.layers[1].status).toBe('denied');
    for (const [, init] of mocks.fetch.mock.calls) {
      expect(JSON.parse(init.body)).toEqual({ query: 'known org ruling', source: args.source });
    }
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    await remove();
    expect(payload(await layered(args)).results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([MEMBER]);
  });
  it.each([false, true])('next identical call hides the removed org and reports denied, explicit owners=%s', async explicit => {
    await add();
    partitionedResults();
    const args = explicit ? { ownerDids: [ORG, MEMBER] } : {};
    expect(payload(await layered(args)).results).toHaveLength(2);
    await remove();
    mocks.fetch.mockClear();
    const result = payload(await layered(args));
    expect(result.results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([MEMBER]);
    expect(result.layers[0]).toEqual({ ownerDid: ORG, status: 'denied', requiredScope: 'corpus:read' });
    expect(result.freshness.map((source: { ownerDid: string }) => source.ownerDid)).toEqual([MEMBER]);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result.results)).not.toContain(`${ORG} ruling`);
  });
  it('never discovers a second member personal corpus, and refuses it even when explicitly requested', async () => {
    await add();
    await harness.db.insert(auth.identityMembers).values([
      { identityDid: ORG, memberDid: STRANGER, role: 'member' },
      // An assignment on a personal identity is not org corpus membership.
      { identityDid: STRANGER, memberDid: MEMBER, role: 'member' },
    ]);
    partitionedResults();
    const own = payload(await layered());
    expect(own.results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([ORG, MEMBER]);
    mocks.fetch.mockClear();
    const explicit = payload(await layered({ ownerDids: [ORG, STRANGER, MEMBER] }));
    expect(explicit.layers[1]).toEqual({ ownerDid: STRANGER, status: 'denied', requiredScope: 'corpus:read' });
    expect(explicit.results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([ORG, MEMBER]);
    expect(mocks.fetch.mock.calls.some(([url]) => url.includes(encodeURIComponent(STRANGER)))).toBe(false);
  });
  it.each([MEMBER, ORG])('suspension of %s denies only the org layer', async did => {
    await add();
    partitionedResults();
    await harness.db.update(auth.identities).set({ suspendedAt: new Date() }).where(eq(auth.identities.id, did));
    const result = payload(await layered());
    expect(result.layers[0].status).toBe('denied');
    expect(result.results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([MEMBER]);
  });
  it('checks delegation independently for each layer; assignment and token scopes do not widen the agent', async () => {
    await add();
    partitionedResults();
    const refused = payload(await layered({}, AGENT, MEMBER));
    expect(refused.results).toEqual([]);
    expect(refused.layers.every((layer: { status: string }) => layer.status === 'denied')).toBe(true);
    expect(mocks.fetch).not.toHaveBeenCalled();
    await grant();
    const orgOnly = payload(await layered({}, AGENT, MEMBER));
    expect(orgOnly.results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([ORG]);
    expect(orgOnly.layers[1]).toEqual({ ownerDid: MEMBER, status: 'denied', requiredScope: 'corpus:read' });
    await harness.db.update(auth.delegationGrants).set({ audience: { type: 'dids', values: [ORG, MEMBER] } });
    expect(payload(await layered({}, AGENT, MEMBER)).results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([ORG, MEMBER]);
    await remove();
    expect(payload(await layered({}, AGENT, MEMBER)).results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([MEMBER]);
  });
  it.each([false, true])('HTTP default discovery and owner labels follow verified acting identity, actingAs=%s', async actingAs => {
    await add();
    partitionedResults();
    signedIn(MEMBER, actingAs ? { actingAs: ORG } : {});
    const response = await corpusPost(request('POST', '/auth/api/corpus/search', { query: 'known' }), {
      params: Promise.resolve({ operation: 'search' }),
    });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual(actingAs ? [ORG] : [ORG, MEMBER]);
    if (actingAs) {
      expect(mocks.fetch.mock.calls.some(([url]) => url.includes(encodeURIComponent(MEMBER)))).toBe(false);
    }
  });
  it('HTTP accepts ordered owners and rejects malformed/ambiguous selectors before transport', async () => {
    await add();
    partitionedResults();
    signedIn(MEMBER);
    const context = { params: Promise.resolve({ operation: 'search' }) };
    const good = await corpusPost(request('POST', '/auth/api/corpus/search', {
      query: 'known', ownerDids: [MEMBER, ORG, MEMBER],
    }), context);
    expect(good.status).toBe(200);
    expect((await good.json()).results.map((hit: { ownerDid: string }) => hit.ownerDid)).toEqual([MEMBER, ORG]);
    mocks.fetch.mockClear();
    for (const args of [{ ownerDids: [] }, { ownerDids: ['org'] }, { ownerDids: [ORG], onBehalfOf: ORG }]) {
      const bad = await corpusPost(request('POST', '/auth/api/corpus/search', { query: 'known', ...args }), context);
      expect(bad.status).toBe(400);
    }
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe('live org corpus membership through real routes and MCP', () => {
  it('owner adds → member reads known document without a grant → owner removes → next identical call is 403', async () => {
    await denied();
    await add();
    expectDocument(await rpc());
    expect(await harness.db.select().from(auth.delegationGrants)).toEqual([]);
    await remove();
    await denied();
    expect(await harness.db.select().from(auth.identityMembers)).toContainEqual(expect.objectContaining({
      memberDid: MEMBER, removedAt: expect.any(Date),
    }));
    expect(await harness.db.select().from(auth.attestations)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'group.member.added' }),
      expect.objectContaining({ type: 'group.member.removed' }),
    ]));
  });
  it('denies non-members and members of another org', async () => {
    await add();
    await denied(STRANGER);
    await harness.db.update(auth.identityMembers).set({ identityDid: 'did:imajin:other-org' }).where(eq(auth.identityMembers.memberDid, MEMBER));
    await denied();
  });
  it.each(['member', 'maintainer', 'admin'])('%s reads without an org grant, but only admin can write', async role => {
    await add(role);
    expectDocument(await rpc());
    const response = await rpc(MEMBER, ['corpus:write'], undefined, 'corpus_source_add', { source: 'github:example/repo' });
    expect(corpusAuthorizationStatus(response!)).toBe(role === 'admin' ? undefined : 403);
    if (role !== 'admin') expect(JSON.stringify(response)).toContain('corpus:write');
    expectDocument(await rpc(OWNER));
  });
  it('owner writes and demotion takes effect on the next call', async () => {
    await add('admin');
    expectDocument(await rpc(OWNER, ['corpus:write'], undefined, 'corpus_sync'));
    expectDocument(await rpc(MEMBER, ['corpus:write'], undefined, 'corpus_sync'));
    await harness.db.update(auth.identityMembers).set({ role: 'member' }).where(eq(auth.identityMembers.memberDid, MEMBER));
    await denied(MEMBER, ['corpus:write'], undefined, 'corpus_source_add', { source: 'github:example/repo' });
  });
  it.each([MEMBER, ORG])('suspension of %s revokes the next membership read', async did => {
    await add();
    expectDocument(await rpc());
    await harness.db.update(auth.identities).set({ suspendedAt: new Date() }).where(eq(auth.identities.id, did));
    await denied();
  });
  it.each([[], ['pay']].map(services => ({ services })))('restricted services $services do not authorize the corpus', async ({ services }) => {
    await add();
    await harness.db.update(auth.identityMembers).set({ allowedServices: services }).where(eq(auth.identityMembers.memberDid, MEMBER));
    await denied();
    await harness.db.update(auth.identityMembers).set({ allowedServices: ['auth'] }).where(eq(auth.identityMembers.memberDid, MEMBER));
    expectDocument(await rpc());
  });
  it.each(['agent', 'device', null])('does not treat subtype %s as a human membership entitlement', async subtype => {
    await add();
    await harness.db.update(auth.identities).set({ subtype }).where(eq(auth.identities.id, MEMBER));
    await denied();
  });
  it('personal-owner assignment rows and missing identities never become org corpus access', async () => {
    await add();
    await harness.db.update(auth.identities).set({ scope: 'actor' }).where(eq(auth.identities.id, ORG));
    await denied();
    await harness.db.update(auth.identities).set({ scope: 'business' }).where(eq(auth.identities.id, ORG));
    await harness.db.update(auth.identityMembers).set({ memberDid: STRANGER }).where(eq(auth.identityMembers.memberDid, MEMBER));
    await denied();
  });
  it('a role-agent row is assignment, not a human read entitlement', async () => {
    await add('agent');
    await denied();
  });
  it('explicit owner grants coexist: a non-member reads, and grant revocation denies on the next request', async () => {
    await grant('corpus:read', ORG, STRANGER);
    expectDocument(await rpc(STRANGER));
    await harness.db.update(auth.delegationGrants).set({ status: 'revoked', revokedAt: new Date() });
    await denied(STRANGER);
  });
  it('uses a live member delegation, with both agent and member in provenance', async () => {
    await add();
    await grant();
    expectDocument(await rpc(AGENT, ['corpus:read'], MEMBER));
    const [row] = await harness.db.select().from(auth.attestations).where(eq(auth.attestations.type, 'corpus.access'));
    expect(row.payload).toMatchObject({ actorDid: AGENT, memberDid: MEMBER, principal: ORG });
    await remove();
    await denied(AGENT, ['corpus:read'], MEMBER);
  });
  it('OAuth scope and coarse assignment alone do not substitute for corpus delegation', async () => {
    await add();
    await denied(AGENT, ['corpus:read'], MEMBER);
    await grant('messages:read');
    await denied(AGENT, ['corpus:read'], MEMBER);
    await denied(AGENT, [], MEMBER);
  });
  it.each(['revoked', 'expired', 'wrong-audience', 'wrong-delegator', 'wrong-agent', 'capability-revoked'])('denies a %s member delegation', async state => {
    await add();
    await grant();
    if (state === 'revoked') await harness.db.update(auth.delegationGrants).set({ status: 'revoked' });
    if (state === 'expired') await harness.db.update(auth.delegationGrants).set({ expiresAt: new Date(0) });
    if (state === 'wrong-audience') await harness.db.update(auth.delegationGrants).set({ audience: { type: 'dids', values: [MEMBER] } });
    if (state === 'wrong-delegator') await harness.db.update(auth.delegationGrants).set({ delegatorDid: STRANGER });
    if (state === 'wrong-agent') await harness.db.update(auth.delegationGrants).set({ agentDid: STRANGER });
    if (state === 'capability-revoked') await harness.db.update(auth.delegationGrantCapabilities).set({ status: 'revoked' });
    await denied(AGENT, ['corpus:read'], MEMBER);
  });
  it('a member cannot delegate writes they do not possess', async () => {
    await add();
    await grant('corpus:write');
    await denied(AGENT, ['corpus:write'], MEMBER, 'corpus_source_add', { source: 'github:example/repo' });
  });
  it.each([false, true])('retains actual human actor and verified defaults, actingAs=%s', async actingAs => {
    await add();
    signedIn(MEMBER, actingAs ? { actingAs: ORG } : {});
    const body = { query: 'known org ruling', ...(actingAs ? {} : { onBehalfOf: ORG }) };
    const response = await corpusPost(request('POST', '/auth/api/corpus/search', body), { params: Promise.resolve({ operation: 'search' }) });
    expect(response.status).toBe(200);
    expect((await response.json()).results).toMatchObject([document]);
    const authorization = mocks.fetch.mock.calls.at(-1)![1].headers.Authorization as string;
    const claim = JSON.parse(Buffer.from(authorization.split(' ')[1].split('.')[0], 'base64url').toString());
    expect(claim).toMatchObject({ did: ORG, onBehalfOf: actingAs ? ORG : MEMBER });
    expect(await harness.db.select().from(auth.attestations).where(eq(auth.attestations.type, 'corpus.access')))
      .toMatchObject([{ payload: { actorDid: MEMBER, principal: ORG } }]);
    const write = await corpusPost(request('POST', '/auth/api/corpus/sources', { source: 'github:example/repo', onBehalfOf: ORG }), {
      params: Promise.resolve({ operation: 'sources' }),
    });
    expect(write.status).toBe(403);
    expect(await write.text()).toContain('corpus:write');
    await remove();
    signedIn(MEMBER, actingAs ? { actingAs: ORG } : {});
    expect((await corpusPost(request('POST', '/auth/api/corpus/search', body), {
      params: Promise.resolve({ operation: 'search' }),
    })).status).toBe(actingAs ? 200 : 403);
  });
  it('HTTP actingFor uses the same scope gate and never personal fallback', async () => {
    await add();
    signedIn(AGENT, { actingFor: MEMBER, subtype: 'agent' });
    const context = { params: Promise.resolve({ operation: 'status' }) };
    const url = `/auth/api/corpus/status?onBehalfOf=${ORG}`;
    expect((await corpusGet(request('GET', url), context)).status).toBe(403);
    await grant();
    expect((await corpusGet(request('GET', url), context)).status).toBe(200);
  });
  it.each([
    ['load', dashboardLoad, { source: 'github:example/repo' }],
    ['sync', dashboardSync, { source: 'github:example/repo' }],
    ['sync-config', dashboardSyncConfig, { source: 'github:example/repo', syncIntervalMinutes: 60 }],
    ['source', dashboardRemove, { source: 'github:example/repo' }],
  ] as const)('dashboard %s does not bypass the member write boundary through acting-as', async (path, handler, body) => {
    await add();
    signedIn(MEMBER, { actingAs: ORG });
    const response = await handler(request(path === 'source' ? 'DELETE' : 'POST', `/auth/corpus/api/${path}`, body));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('corpus:write');
    expect(mocks.fetch).not.toHaveBeenCalled();
    signedIn(OWNER, { actingAs: ORG });
    expect((await handler(request(path === 'source' ? 'DELETE' : 'POST', `/auth/corpus/api/${path}`, body))).status)
      .toBe(path === 'load' ? 201 : 200);
  });
  it('dashboard status checks live membership and preserves source owner in acting-as context', async () => {
    await add();
    signedIn(MEMBER, { actingAs: ORG });
    const response = await dashboardStatus(request('GET', '/auth/corpus/api/status'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ threadCount: 1 });
    await remove();
    signedIn(MEMBER, { actingAs: ORG });
    expect((await dashboardStatus(request('GET', '/auth/corpus/api/status'))).status).toBe(403);
  });
  it('org Record exposes both actors and principal after removal, never to personal/other-org views', async () => {
    await add();
    expectDocument(await rpc());
    await grant();
    expectDocument(await rpc(AGENT, ['corpus:read'], MEMBER));
    await remove();
    const page = await listRecordEventsForPrincipal(ORG, { action: 'corpus.access' }, { organization: true });
    expect(page.total).toBe(2);
    expect(new Set(page.events.map(row => row.who))).toEqual(new Set([MEMBER, AGENT]));
    expect(new Set(page.events.map(row => row.kind))).toEqual(new Set(['person', 'agent']));
    for (const event of page.events) {
      expect(event.payload).toMatchObject({ actorDid: event.who, principal: ORG, targetDid: ORG });
      expect(JSON.stringify(event.payload)).not.toContain('known org ruling');
      const [row] = await harness.db.select().from(auth.attestations).where(eq(auth.attestations.id, event.payload!.attestationId as string));
      const signed = canonicalize({
        subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
        context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
      });
      expect(authCrypto.verifySync(row.signature, signed, keys.publicKey)).toBe(true);
    }
    expect((await listRecordEventsForPrincipal(MEMBER, { action: 'corpus.access' })).total).toBe(0);
    expect((await listRecordEventsForPrincipal('did:imajin:other-org', {}, { organization: true })).total).toBe(0);
  });
  it('does not expose spoofed, mismatched or unwitnessed corpus attribution to org Record', async () => {
    await add();
    expectDocument(await rpc());
    const [event] = await harness.db.select().from(systemEvents);
    await harness.db.insert(systemEvents).values([
      { ...event, id: 'spoof_no_witness', did: STRANGER },
      { ...event, id: 'spoof_wrong_actor', payload: { ...(event.payload as object), principal: 'did:imajin:other-org' } },
    ]);
    expect((await listRecordEventsForPrincipal(ORG, {}, { organization: true })).total).toBe(1);
    await harness.db.update(systemEvents).set({ did: STRANGER }).where(eq(systemEvents.id, event.id));
    expect((await listRecordEventsForPrincipal(ORG, {}, { organization: true })).total).toBe(0);
  });
  it('audit projection failure rolls back the witness and refuses transport', async () => {
    await add();
    await harness.client.exec(`CREATE FUNCTION reject_corpus_event() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$;
      CREATE TRIGGER reject_corpus_event BEFORE INSERT ON registry.system_events
      FOR EACH ROW EXECUTE FUNCTION reject_corpus_event();`);
    try {
      mocks.fetch.mockClear();
      signedIn(MEMBER);
      const response = await corpusPost(request('POST', '/auth/api/corpus/search', { query: 'known', onBehalfOf: ORG }), {
        params: Promise.resolve({ operation: 'search' }),
      });
      expect(response.status).toBe(502);
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(await harness.db.select().from(auth.attestations).where(and(
        eq(auth.attestations.type, 'corpus.access'), eq(auth.attestations.subjectDid, ORG),
      ))).toEqual([]);
    } finally {
      await harness.client.exec('DROP TRIGGER reject_corpus_event ON registry.system_events; DROP FUNCTION reject_corpus_event();');
    }
  });
});
