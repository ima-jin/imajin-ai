import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { eq, SQL } from 'drizzle-orm';
import { generateKeypair, requireAuth } from '@imajin/auth';
import { publicSshKey } from '../../../../../../scripts/__tests__/fixtures/ssh-public.mjs';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ db: null as unknown, auth: {} as Record<string, unknown>,
  node: { senderDid: '', senderPubkey: '', privateKeyHex: '' }, bindings: vi.fn() }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), ...await import('@/src/db/schemas/profile'),
  get db() { return h.db; },
}));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(), requireAuth: vi.fn(async () => h.auth),
}));
vi.mock('@/src/lib/vault/sealing', () => ({ getNodeSigningIdentity: () => h.node }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: () => h.node.senderDid }));
vi.mock('@/src/lib/auth/instance-bindings', () => ({ instanceBindings: h.bindings }));
import { identities, identityMembers, attestations, delegationGrants, delegationGrantCapabilities, agentProvisions } from '@/src/db/schemas/auth';
import { profiles } from '@/src/db/schemas/profile';
import { GET, POST, DELETE } from '@/app/profile/api/profile/[id]/ssh-keys/route';
import { changeProfileSshKey, listProfileSshKeys } from '../ssh-keys';
import { boxAccessKeys } from '@/src/lib/auth/box-access-keys';
import { controllersOf } from '@/src/lib/auth/agent-controllers';
import { GET as controllerLookup } from '@/app/auth/api/agents/[did]/controllers/[controllerDid]/route';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const HUMAN = 'did:imajin:sshhuman', ORG = 'did:imajin:sshorg', OPERATOR = 'did:imajin:sshop', AGENT = 'did:imajin:sshagent';
const ADMIN = 'did:imajin:sshadmin', MEMBER = 'did:imajin:sshmember', BOT = 'did:imajin:sshbot';
const EMPLOYEE = 'did:imajin:sshemployee';
const tables = [identities, identityMembers, attestations, profiles, delegationGrants, delegationGrantCapabilities, agentProvisions];
let client: PGlite;
let database: ReturnType<typeof drizzle>;
const context = (id = HUMAN) => ({ params: Promise.resolve({ id }) });
const req = (body?: unknown) => new Request('https://kernel.test/profile/api/profile/key/ssh-keys',
  { method: 'POST', body: JSON.stringify(body ?? {}) });

function ddl(table: PgTable) {
  const config = getTableConfig(table);
  const columns = config.columns.map(column => {
    let fallback = '';
    if (['issued_at', 'created_at', 'updated_at'].includes(column.name)) fallback = ' DEFAULT now()';
    else if (typeof column.default === 'string') fallback = ` DEFAULT '${column.default}'`;
    else if (typeof column.default === 'boolean') fallback = ` DEFAULT ${column.default}`;
    else if (column.default instanceof SQL) fallback = ` DEFAULT ${new PgDialect().sqlToQuery(column.default).sql}`;
    else if (column.default !== undefined) fallback = ` DEFAULT '${JSON.stringify(column.default)}'`;
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${fallback}`;
  });
  return `CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(',')})`;
}
beforeAll(async () => {
  client = new PGlite(); await client.waitReady;
  await client.exec(`CREATE SCHEMA auth; CREATE SCHEMA profile;
    CREATE FUNCTION pg_advisory_xact_lock(bigint) RETURNS void LANGUAGE SQL AS 'SELECT';`);
  for (const table of tables) await client.exec(ddl(table));
  database = drizzle(client, { schema: { profiles } }); h.db = database;
  const node = generateKeypair();
  h.node = { senderDid: 'did:imajin:sshnode', senderPubkey: node.publicKey, privateKeyHex: node.privateKey };
}, 30_000);
afterAll(async () => { await client.close(); });
beforeEach(async () => {
  vi.clearAllMocks();
  h.bindings.mockReset().mockResolvedValue([]);
  for (const table of tables) {
    const config = getTableConfig(table);
    await client.exec(`TRUNCATE "${config.schema}"."${config.name}"`);
  }
  await database.insert(identities).values([HUMAN, ORG, OPERATOR, AGENT, ADMIN, MEMBER, BOT, EMPLOYEE].map(id => ({
    id, publicKey: 'public-only', scope: id === ORG ? 'business' : 'actor',
    subtype: id === ORG ? null : [AGENT, BOT].includes(id) ? 'agent' : 'human',
  })));
  await database.insert(profiles).values([HUMAN, ORG, OPERATOR].map(did => ({ did, displayName: did })));
  h.auth = { identity: { id: HUMAN, subtype: 'human', scope: 'actor' } };
});

it.each([false, true])('adds/lists/removes only the effective profile, org=%s; retains signed history and idempotency', async org => {
  if (org) h.auth = { identity: { id: HUMAN, subtype: 'human', actingAs: ORG, actingAsRole: 'owner' } };
  const did = org ? ORG : HUMAN, key = publicSshKey();
  const added = await POST(req({ publicKey: `${key} workstation` }), context(did));
  expect(added.status).toBe(200);
  expect(added.headers.get('cache-control')).toContain('no-store');
  const { keys } = await added.json();
  expect(keys).toMatchObject([{ publicKey: key }]);
  expect((await POST(req({ publicKey: key }), context(did))).status).toBe(200);
  expect(await (await GET(req(), context(did))).json()).toEqual({ keys });
  expect(await listProfileSshKeys(org ? HUMAN : ORG)).toEqual([]);
  expect(await (await DELETE(req({ fingerprint: keys[0].fingerprint }), context(did))).json()).toEqual({ keys: [] });
  expect((await DELETE(req({ fingerprint: keys[0].fingerprint }), context(did))).status).toBe(200);
  const rows = await database.select().from(attestations);
  expect(rows).toHaveLength(2);
  expect(rows.map(row => row.type)).toEqual(['profile.ssh-key.added', 'profile.ssh-key.removed']);
  expect(rows.every(row => row.signature.length === 128 && row.subjectDid === did)).toBe(true);
  expect(rows[0].payload).toMatchObject({ actorDid: HUMAN, sequence: 0 });
  expect(requireAuth).toHaveBeenCalledWith(expect.any(Request), { service: 'profile' });
});

it.each([
  { error: 'Unauthenticated', status: 401 }, { error: 'Denied act-as or service', status: 403 },
  { identity: { id: OPERATOR, subtype: 'human' } },
  { identity: { id: HUMAN, subtype: 'agent' } },
  { identity: { id: HUMAN, subtype: 'human', actingFor: HUMAN } },
  { identity: { id: HUMAN, subtype: 'human', actingAs: ORG, actingAsRole: 'admin' } },
  { identity: { id: HUMAN, subtype: 'human', actingAs: ORG, actingAsRole: 'member' } },
])('refuses unauthorized read/add/remove %j', async auth => {
  h.auth = auth;
  const target = 'identity' in auth && auth.identity.actingAs ? ORG : HUMAN;
  for (const route of [GET, POST, DELETE]) {
    expect((await route(req({ publicKey: publicSshKey() }), context(target))).status).toBe('status' in auth ? auth.status : 403);
  }
  expect(await database.select().from(attestations)).toEqual([]);
});

it('does not use personal authority under an organization context', async () => {
  h.auth = { identity: { id: HUMAN, subtype: 'human', actingAs: ORG, actingAsRole: 'owner' } };
  expect((await POST(req({ publicKey: publicSshKey() }), context(HUMAN))).status).toBe(403);
});

it('refuses invalid fields, private-shaped material, invalid JSON and fingerprints without storing input', async () => {
  for (const body of [[], null, { publicKey: '-----BEGIN OPENSSH PRIVATE KEY-----' }, { publicKey: publicSshKey(), extra: true },
    { publicKey: 1 }, { publicKey: 'ssh-ed25519 AAAA' }, { publicKey: 'a'.repeat(10_001) }]) {
    expect((await POST(req(body), context())).status).toBe(400);
  }
  expect((await POST(new Request('https://kernel.test', { method: 'POST', body: '{' }), context())).status).toBe(400);
  expect((await DELETE(req({ fingerprint: 'invalid' }), context())).status).toBe(400);
  expect(await database.select().from(attestations)).toEqual([]);
});

it('fails closed for missing profiles and signing/storage refusal, with generic diagnostics', async () => {
  h.auth = { identity: { id: 'did:imajin:absent', subtype: 'human' } };
  expect((await GET(req(), context('did:imajin:absent'))).status).toBe(404);
  h.auth = { identity: { id: HUMAN, subtype: 'human' } };
  const spy = vi.spyOn(await import('@/src/lib/auth/emit-mechanical-attestation'), 'prepareMechanicalAttestation')
    .mockRejectedValueOnce(new Error('untrusted diagnostics'));
  const response = await POST(req({ publicKey: publicSshKey() }), context());
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'SSH key operation unavailable' });
  expect(await database.select().from(attestations)).toEqual([]);
  spy.mockRestore();
});

it('enforces 32 active keys but permits removal and re-add, without deleting history', async () => {
  const keys = Array.from({ length: 33 }, () => publicSshKey());
  for (const key of keys.slice(0, 32)) await changeProfileSshKey(HUMAN, HUMAN, 'add', key);
  await expect(changeProfileSshKey(HUMAN, HUMAN, 'add', keys[32])).rejects.toMatchObject({ status: 409 });
  const first = (await listProfileSshKeys(HUMAN))[0];
  await changeProfileSshKey(HUMAN, HUMAN, 'remove', first.fingerprint);
  await changeProfileSshKey(HUMAN, HUMAN, 'add', first.publicKey);
  expect(await listProfileSshKeys(HUMAN)).toHaveLength(32);
  expect(await database.select().from(attestations)).toHaveLength(34);
});

it('refuses tampered or discontinuous signed history', async () => {
  await changeProfileSshKey(HUMAN, HUMAN, 'add', publicSshKey());
  await database.update(attestations).set({ signature: '0'.repeat(128) });
  await expect(listProfileSshKeys(HUMAN)).rejects.toThrow('history');
});

it.each(['sequence', 'binding'])('refuses a signed invalid %s', async failure => {
  const key = publicSshKey();
  const row = await prepareMechanicalAttestation({
    subjectDid: HUMAN, type: 'profile.ssh-key.added', contextId: HUMAN, contextType: 'profile.ssh-key',
    payload: { sequence: failure === 'sequence' ? 1 : 0, fingerprint: 'incorrect', key: { publicKey: key } },
  }, undefined, { issuerDid: h.node.senderDid, privateKey: h.node.privateKeyHex });
  await database.insert(attestations).values(row);
  await expect(listProfileSshKeys(HUMAN)).rejects.toThrow(failure);
});

async function accessFixture() {
  await database.insert(agentProvisions).values({
    id: 'prov_ssh', agentDid: AGENT, servingDid: ORG, delegatorDid: ORG,
    handle: 'ssh-jin', harness: 'openclaw', placement: 'local', status: 'envelope_rendered',
  });
  await database.insert(identityMembers).values({ identityDid: ORG, memberDid: HUMAN, role: 'owner' });
  await database.insert(delegationGrants).values({
    id: 'grant_ssh', agentDid: OPERATOR, delegatorDid: ORG, audience: { type: 'dids', values: [AGENT] },
    onBehalfOf: [], expiresAt: new Date(Date.now() + 60_000), status: 'active',
  });
  await database.insert(delegationGrantCapabilities).values({ id: 'gcap_ssh', grantId: 'grant_ssh', capability: 'runtime:operate', status: 'active' });
  const keys = [publicSshKey(), publicSshKey(), publicSshKey()];
  for (const [index, did] of [ORG, HUMAN, OPERATOR].entries()) await changeProfileSshKey(did, HUMAN, 'add', keys[index]);
  return keys;
}
it('pulls only current owner and named runtime operator keys; profile removal is immediately visible', async () => {
  const keys = await accessFixture();
  expect(await boxAccessKeys(ORG, AGENT)).toEqual(keys.slice(1).sort((a, b) => a.localeCompare(b, 'en')));
  const operator = (await listProfileSshKeys(OPERATOR))[0];
  await changeProfileSshKey(OPERATOR, OPERATOR, 'remove', operator.fingerprint);
  expect(await boxAccessKeys(ORG, AGENT)).toEqual([keys[1]]);
});
it.each(['expired', 'revoked', 'capability', 'audience', 'suspended'])('excludes a %s operator on the next pull', async failure => {
  const keys = await accessFixture();
  if (failure === 'expired') await database.update(delegationGrants).set({ expiresAt: new Date(0) });
  if (failure === 'revoked') await database.update(delegationGrants).set({ status: 'revoked' });
  if (failure === 'capability') await database.update(delegationGrantCapabilities).set({ status: 'revoked' });
  if (failure === 'audience') await database.update(delegationGrants).set({ audience: { type: 'dids', values: [HUMAN] } });
  if (failure === 'suspended') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, OPERATOR));
  expect(await boxAccessKeys(ORG, AGENT)).toEqual([keys[1]]);
});
it.each(['removed', 'member', 'restricted'])('excludes a %s owner membership on the next pull', async failure => {
  const keys = await accessFixture();
  if (failure === 'removed') await database.update(identityMembers).set({ removedAt: new Date() });
  if (failure === 'member') await database.update(identityMembers).set({ role: 'member' });
  if (failure === 'restricted') await database.update(identityMembers).set({ allowedServices: ['pay'] });
  expect(await boxAccessKeys(ORG, AGENT)).toEqual([keys[2]]);
});
it('advertises all owner key operations in the profile spec', async () => {
  const spec = parse(await readFile('apps/kernel/api-spec/profile.yaml', 'utf8'));
  const route = spec.paths['/api/profile/{id}/ssh-keys'];
  expect([route.get.operationId, route.post.operationId, route.delete.operationId]).toEqual([
    'listProfileSshKeys', 'addProfileSshKey', 'removeProfileSshKey',
  ]);
});

async function lookup(controllerDid: string, agentDid = AGENT, headers?: HeadersInit) {
  return controllerLookup(new NextRequest('https://kernel.test/auth/api/agents/lookup', { headers }), {
    params: Promise.resolve({ did: agentDid, controllerDid }),
  });
}

async function controllerFixture() {
  const keys = await accessFixture();
  await database.insert(identityMembers).values([
    { identityDid: ORG, memberDid: ADMIN, role: 'admin' },
    { identityDid: ORG, memberDid: MEMBER, role: 'member' },
    { identityDid: ORG, memberDid: EMPLOYEE, role: 'member' },
  ]);
  await database.update(agentProvisions).set({ employeeDid: EMPLOYEE });
  h.auth = { identity: { id: AGENT, subtype: 'agent' } };
  return keys;
}

it.each([
  { did: ORG, via: null }, { did: HUMAN, via: 'org_owner' }, { did: EMPLOYEE, via: 'employee' },
  { did: ADMIN, via: 'org_admin' }, { did: OPERATOR, via: 'runtime_operate' },
  { did: MEMBER, via: null }, { did: BOT, via: null }, { did: 'did:imajin:nonmember', via: null },
])('returns exact command authority for $did via $via without exposing keys', async ({ did, via }) => {
  await controllerFixture();
  expect((await controllersOf(AGENT))?.controllers.get(did) ?? null).toBe(via);
  const response = await lookup(did);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual({ controller: via !== null, via });
  expect(requireAuth).toHaveBeenLastCalledWith(expect.any(Request), { service: 'auth' });
});

it('adds admin SSH keys only, preserving sorted deduplication and stored-owner binding', async () => {
  const keys = await controllerFixture(), adminKey = publicSshKey();
  await database.insert(profiles).values({ did: ADMIN, displayName: 'Admin' });
  await changeProfileSshKey(ADMIN, ADMIN, 'add', adminKey);
  await changeProfileSshKey(ADMIN, ADMIN, 'add', keys[1]);
  expect(await boxAccessKeys(ORG, AGENT)).toEqual([...keys.slice(1), adminKey].sort((a, b) => a.localeCompare(b, 'en')));
  expect(await boxAccessKeys(HUMAN, AGENT)).toEqual([]);
  expect(await boxAccessKeys(ORG, 'did:imajin:unknown')).toEqual([]);
});

it.each([EMPLOYEE, HUMAN, ADMIN, OPERATOR])('allows controller %s to query a non-controller', async id => {
  await controllerFixture();
  h.auth = { identity: { id, subtype: 'human' } };
  const response = await lookup(MEMBER);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ controller: false, via: null });
});

it.each([false, true])('checks the verified acting-for member, not chat membership; controller=%s', async controller => {
  await controllerFixture();
  const actingFor = controller ? ADMIN : MEMBER;
  h.auth = { identity: { id: BOT, subtype: 'agent', actingFor } };
  expect((await lookup(MEMBER, AGENT, { 'X-Acting-For': actingFor })).status).toBe(controller ? 200 : 403);
  h.auth = { identity: { id: AGENT, subtype: 'agent', actingFor: MEMBER } };
  expect((await lookup(HUMAN)).status).toBe(403);
});

it.each([false, true])('does not promote a plain member via acting-as; org context=%s', async org => {
  await controllerFixture();
  h.auth = { identity: { id: MEMBER, subtype: 'human', ...(org ? { actingAs: ORG, actingAsRole: 'member' } : {}) } };
  expect((await lookup(HUMAN)).status).toBe(403);
  h.auth = { identity: { id: ADMIN, subtype: 'human', ...(org ? { actingAs: ORG, actingAsRole: 'admin' } : {}) } };
  expect((await lookup(HUMAN)).status).toBe(200);
});

it('rejects agent-self acting-as, other agents and unverified selector headers', async () => {
  await controllerFixture();
  h.auth = { identity: { id: AGENT, subtype: 'agent', actingAs: ORG } };
  expect((await lookup(HUMAN)).status).toBe(403);
  h.auth = { identity: { id: MEMBER, subtype: 'human' } };
  expect((await lookup(HUMAN, AGENT, { 'X-Acting-For': ADMIN, 'X-Acting-As': ORG })).status).toBe(403);
  h.auth = { identity: { id: BOT, subtype: 'agent' } };
  expect((await lookup(HUMAN)).status).toBe(403);
});

it.each(['revoked', 'expired', 'capability', 'audience', 'foreign issuer', 'removed', 'demoted', 'restricted', 'suspended'])(
  'reflects %s authority loss on the very next route call', async failure => {
    await controllerFixture();
    const operator = ['revoked', 'expired', 'capability', 'audience', 'foreign issuer'].includes(failure);
    const did = operator ? OPERATOR : ADMIN;
    expect(await (await lookup(did)).json()).toMatchObject({ controller: true });
    if (failure === 'revoked') await database.update(delegationGrants).set({ status: 'revoked', revokedAt: new Date() });
    if (failure === 'expired') await database.update(delegationGrants).set({ expiresAt: new Date(0) });
    if (failure === 'capability') await database.update(delegationGrantCapabilities).set({ status: 'revoked' });
    if (failure === 'audience') await database.update(delegationGrants).set({ audience: { type: 'dids', values: [BOT] } });
    if (failure === 'foreign issuer') await database.update(delegationGrants).set({ delegatorDid: HUMAN });
    if (failure === 'removed') await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, ADMIN));
    if (failure === 'demoted') await database.update(identityMembers).set({ role: 'member' }).where(eq(identityMembers.memberDid, ADMIN));
    if (failure === 'restricted') await database.update(identityMembers).set({ allowedServices: [] }).where(eq(identityMembers.memberDid, ADMIN));
    if (failure === 'suspended') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, ADMIN));
    expect(await (await lookup(did)).json()).toEqual({ controller: false, via: null });
    h.auth = { identity: { id: did, subtype: 'human' } };
    expect((await lookup(HUMAN)).status).toBe(403);
  },
);

it('accepts all-audience expiring operators, prioritizing membership over grants', async () => {
  await controllerFixture();
  await database.update(delegationGrants).set({ audience: { type: 'all' }, agentDid: ADMIN });
  expect((await controllersOf(AGENT))?.controllers.get(ADMIN)).toBe('org_admin');
  await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, ADMIN));
  expect((await controllersOf(AGENT))?.controllers.get(ADMIN)).toBe('runtime_operate');
});

it.each(['business', 'community', 'family', 'actor'])('only expands org roles for org owners; scope=%s', async scope => {
  await controllerFixture();
  await database.update(identities).set({ scope }).where(eq(identities.id, ORG));
  expect((await controllersOf(AGENT))?.controllers.get(ADMIN) ?? null).toBe(scope === 'actor' ? null : 'org_admin');
});

it('uses unique instance binding ownership only without provisions, never metadata or membership fallback', async () => {
  await database.insert(identityMembers).values({ identityDid: AGENT, memberDid: HUMAN, role: 'owner' });
  await database.update(identities).set({ metadata: { ownerDid: HUMAN, actAs: ORG } }).where(eq(identities.id, AGENT));
  expect((await controllersOf(AGENT))?.controllers.size).toBe(0);
  h.bindings.mockResolvedValue([{ ownerDid: HUMAN }]);
  expect((await controllersOf(AGENT))?.controllers.get(HUMAN)).toBe('owner');
  expect(h.bindings).toHaveBeenLastCalledWith({ agentDid: AGENT }, database, true);
  h.bindings.mockResolvedValue([{ ownerDid: HUMAN }, { ownerDid: ORG }]);
  expect((await controllersOf(AGENT))?.controllers.size).toBe(0);
});

it.each(['revoked', 'ambiguous', 'suspended owner', 'missing owner'])('fails closed for %s ownership without binding fallback', async failure => {
  await controllerFixture();
  h.bindings.mockResolvedValue([{ ownerDid: HUMAN }]);
  if (failure === 'revoked') await database.update(agentProvisions).set({ status: 'revoked', revokedAt: new Date() });
  if (failure === 'ambiguous') {
    const [row] = await database.select().from(agentProvisions);
    await database.insert(agentProvisions).values({ ...row, id: 'prov_ssh_duplicate' });
  }
  if (failure === 'suspended owner') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, ORG));
  if (failure === 'missing owner') await database.update(agentProvisions).set({ servingDid: 'did:imajin:absent' });
  expect((await controllersOf(AGENT))?.controllers.size).toBe(0);
  expect(h.bindings).not.toHaveBeenCalled();
});

it.each(['unknown', 'human', 'suspended'])('returns 404 for %s agents', async failure => {
  await controllerFixture();
  if (failure === 'human') await database.update(identities).set({ subtype: 'human' }).where(eq(identities.id, AGENT));
  if (failure === 'suspended') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, AGENT));
  const response = await lookup(HUMAN, failure === 'unknown' ? 'did:imajin:unknown' : AGENT);
  expect(response.status).toBe(404);
  expect(response.headers.get('cache-control')).toContain('no-store');
});

it.each([401, 403, 503])('preserves auth refusal %s and returns no-store', async status => {
  h.auth = { error: 'Auth refused', status };
  const response = await lookup(HUMAN);
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toContain('no-store');
});

it('fails closed with sanitized 503 for broken binding history and auth exceptions', async () => {
  h.bindings.mockRejectedValueOnce(new Error('untrusted internal diagnostics'));
  const response = await lookup(HUMAN);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'Agent controllers unavailable' });
  vi.mocked(requireAuth).mockRejectedValueOnce(new Error('untrusted auth diagnostics'));
  expect((await lookup(HUMAN)).status).toBe(503);
});

it('publishes the controller route and exact response contract in the auth spec', async () => {
  const spec = parse(await readFile('apps/kernel/api-spec/auth.yaml', 'utf8'));
  const route = spec.paths['/api/agents/{agentDid}/controllers/{did}'].get;
  expect(route.operationId).toBe('agentControllerLookup');
  expect(route.responses['200'].content['application/json'].schema.properties.via.enum).toEqual([
    'owner', 'employee', 'org_owner', 'org_admin', 'runtime_operate', null,
  ]);
  expect(Object.keys(route.responses)).toEqual(['200', '401', '403', '404', '503']);
});

it.each(['removed', 'suspended', 'nonhuman', 'missing membership', 'wrong org', 'unbound'])(
  'refuses employee control immediately when %s, while retaining the binding', async failure => {
    await controllerFixture();
    expect(await (await lookup(EMPLOYEE)).json()).toEqual({ controller: true, via: 'employee' });
    if (failure === 'removed') await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, EMPLOYEE));
    if (failure === 'suspended') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, EMPLOYEE));
    if (failure === 'nonhuman') await database.update(identities).set({ subtype: 'agent' }).where(eq(identities.id, EMPLOYEE));
    if (failure === 'missing membership') await database.update(agentProvisions).set({ employeeDid: BOT });
    if (failure === 'wrong org') await database.update(identityMembers).set({ identityDid: HUMAN }).where(eq(identityMembers.memberDid, EMPLOYEE));
    if (failure === 'unbound') await database.update(agentProvisions).set({ employeeDid: null });
    expect(await (await lookup(EMPLOYEE)).json()).toEqual({ controller: false, via: null });
    h.auth = { identity: { id: EMPLOYEE, subtype: 'human' } };
    expect((await lookup(MEMBER)).status).toBe(403);
    const [provision] = await database.select().from(agentProvisions);
    if (failure === 'removed' || failure === 'suspended') expect(provision.employeeDid).toBe(EMPLOYEE);
  },
);

it('never permits the serving org itself, including through a self-issued runtime grant', async () => {
  await controllerFixture();
  await database.update(agentProvisions).set({ employeeDid: ORG });
  await database.update(delegationGrants).set({ agentDid: ORG });
  expect(await (await lookup(ORG)).json()).toEqual({ controller: false, via: null });
  h.auth = { identity: { id: ORG } };
  expect((await lookup(EMPLOYEE)).status).toBe(403);
});

it('retains owner authority for a personally provisioned agent without employee membership', async () => {
  await accessFixture();
  await database.update(agentProvisions).set({ servingDid: HUMAN, employeeDid: null });
  h.auth = { identity: { id: AGENT, subtype: 'agent' } };
  expect(await (await lookup(HUMAN)).json()).toEqual({ controller: true, via: 'owner' });
});
