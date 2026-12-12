import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { eq, SQL } from 'drizzle-orm';
import { generateKeypair, requireAuth } from '@imajin/auth';
import { publicSshKey } from '../../../../../../scripts/__tests__/fixtures/ssh-public.mjs';

const h = vi.hoisted(() => ({ db: null as unknown, auth: {} as Record<string, unknown>,
  node: { senderDid: '', senderPubkey: '', privateKeyHex: '' } }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), ...await import('@/src/db/schemas/profile'),
  get db() { return h.db; },
}));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(), requireAuth: vi.fn(async () => h.auth),
}));
vi.mock('@/src/lib/vault/sealing', () => ({ getNodeSigningIdentity: () => h.node }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: () => h.node.senderDid }));
import { identities, identityMembers, attestations, delegationGrants, delegationGrantCapabilities } from '@/src/db/schemas/auth';
import { profiles } from '@/src/db/schemas/profile';
import { GET, POST, DELETE } from '@/app/profile/api/profile/[id]/ssh-keys/route';
import { changeProfileSshKey, listProfileSshKeys } from '../ssh-keys';
import { boxAccessKeys } from '@/src/lib/auth/box-access-keys';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const HUMAN = 'did:imajin:sshhuman', ORG = 'did:imajin:sshorg', OPERATOR = 'did:imajin:sshop', AGENT = 'did:imajin:sshagent';
const tables = [identities, identityMembers, attestations, profiles, delegationGrants, delegationGrantCapabilities];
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
  for (const table of tables) {
    const config = getTableConfig(table);
    await client.exec(`TRUNCATE "${config.schema}"."${config.name}"`);
  }
  await database.insert(identities).values([HUMAN, ORG, OPERATOR].map(id => ({
    id, publicKey: 'public-only', scope: id === ORG ? 'business' : 'actor', subtype: id === ORG ? null : 'human',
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
  expect(await boxAccessKeys(ORG, AGENT)).toEqual([...keys].sort((a, b) => a.localeCompare(b, 'en')));
  const operator = (await listProfileSshKeys(OPERATOR))[0];
  await changeProfileSshKey(OPERATOR, OPERATOR, 'remove', operator.fingerprint);
  expect(await boxAccessKeys(ORG, AGENT)).toEqual(keys.slice(0, 2).sort((a, b) => a.localeCompare(b, 'en')));
});
it.each(['expired', 'revoked', 'capability', 'audience', 'suspended'])('excludes a %s operator on the next pull', async failure => {
  const keys = await accessFixture();
  if (failure === 'expired') await database.update(delegationGrants).set({ expiresAt: new Date(0) });
  if (failure === 'revoked') await database.update(delegationGrants).set({ status: 'revoked' });
  if (failure === 'capability') await database.update(delegationGrantCapabilities).set({ status: 'revoked' });
  if (failure === 'audience') await database.update(delegationGrants).set({ audience: { type: 'dids', values: [HUMAN] } });
  if (failure === 'suspended') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, OPERATOR));
  expect(await boxAccessKeys(ORG, AGENT)).toEqual(keys.slice(0, 2).sort((a, b) => a.localeCompare(b, 'en')));
});
it.each(['removed', 'member', 'restricted'])('excludes a %s owner membership on the next pull', async failure => {
  const keys = await accessFixture();
  if (failure === 'removed') await database.update(identityMembers).set({ removedAt: new Date() });
  if (failure === 'member') await database.update(identityMembers).set({ role: 'member' });
  if (failure === 'restricted') await database.update(identityMembers).set({ allowedServices: ['pay'] });
  expect(await boxAccessKeys(ORG, AGENT)).toEqual([keys[0], keys[2]].sort((a, b) => a.localeCompare(b, 'en')));
});
it('advertises all owner key operations in the profile spec', async () => {
  const spec = parse(await readFile('apps/kernel/api-spec/profile.yaml', 'utf8'));
  const route = spec.paths['/api/profile/{id}/ssh-keys'];
  expect([route.get.operationId, route.post.operationId, route.delete.operationId]).toEqual([
    'listProfileSshKeys', 'addProfileSshKey', 'removeProfileSshKey',
  ]);
});
