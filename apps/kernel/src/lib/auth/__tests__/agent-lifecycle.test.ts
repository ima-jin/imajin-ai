import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, is, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { crypto } from '@imajin/auth';
import * as auth from '@/src/db/schemas/auth';
import * as oauth from '@/src/db/schemas/oauth';
import { registryApps } from '@/src/db/schemas/registry';
import { messagesV2 } from '@/src/db/schemas/chat-v2';
import { publicKeys } from '@/src/db/schemas/chat';
import { loopEvents, surfaceLease } from '@/src/db/schemas/loops';
import { inferenceAttestations } from '@/src/db/schemas/inference';
import { usageIncurred } from '@/src/db/schemas/usage';
import { relayIdentityChains, relayDocuments, relayPublicCredentials, relayRevocations, relayCountersignatures } from '@/src/db/schemas/relay';

const fixture = vi.hoisted(() => ({ db: null as unknown, revokeGrant: vi.fn() }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'),
  ...await import('@/src/db/schemas/oauth'),
  ...await import('@/src/db/schemas/registry'),
  get db() { return fixture.db; },
}));
vi.mock('../grants', () => ({ revokeGrant: fixture.revokeGrant }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: async () => 'did:imajin:node' }));
import { agentDeletionStatus, hardDeleteAgent, revokeAgent, revokedAgentHandle, AGENT_HISTORY_REASON } from '../agent-lifecycle';
import { agentHandleError } from '../agent-handle';
import { mintAgentIdentity } from '../agent-identity';

const HUMAN = 'did:imajin:owner';
const ORG = 'did:imajin:org';
const DID = 'did:imajin:agent';
const pg = new PGlite();
const database = drizzle(pg);
const tables = [
  auth.identities, auth.identityMembers, auth.agentProvisions, auth.attestations, auth.attestationSignatures,
  auth.identityChains, auth.tokens, auth.delegationGrants, oauth.oauthRefreshTokens,
  oauth.appAuthorizationUsage, auth.channelLinks, registryApps, messagesV2, loopEvents,
  auth.devices, auth.challenges, publicKeys, surfaceLease, inferenceAttestations, usageIncurred,
  relayIdentityChains, relayDocuments, relayPublicCredentials, relayRevocations, relayCountersignatures,
];
function createTable(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const columns = config.columns.map(column => {
    let defaultSql = '';
    if (column.default !== undefined) {
      const value = is(column.default, SQL) ? dialect.sqlToQuery(column.default).sql
        : `'${String(typeof column.default === 'object' ? JSON.stringify(column.default) : column.default).replaceAll("'", "''")}'`;
      defaultSql = ` DEFAULT ${value}`;
    }
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${column.isUnique ? ' UNIQUE' : ''}${defaultSql}`;
  });
  return `CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(', ')})`;
}
beforeAll(async () => {
  await pg.waitReady;
  fixture.db = database;
  await pg.exec('CREATE SCHEMA auth; CREATE SCHEMA registry; CREATE SCHEMA chat; CREATE SCHEMA kernel; CREATE SCHEMA inference; CREATE SCHEMA usage; CREATE SCHEMA relay;');
  for (const table of tables) await pg.exec(createTable(table));
  await pg.exec('CREATE UNIQUE INDEX uniq_channel_links_pair ON auth.channel_links (channel, channel_uid, app_did)');
  vi.stubEnv('AUTH_PRIVATE_KEY', crypto.generateKeypair().privateKey);
});
beforeEach(async () => {
  await pg.exec(`TRUNCATE ${tables.map(table => {
    const config = getTableConfig(table);
    return `"${config.schema}"."${config.name}"`;
  }).join(', ')} CASCADE`);
  await database.insert(auth.identities).values([
    { id: HUMAN, scope: 'actor', subtype: 'human', publicKey: crypto.generateKeypair().publicKey },
    { id: ORG, scope: 'business', publicKey: crypto.generateKeypair().publicKey },
    { id: DID, handle: 'test-jin', scope: 'actor', subtype: 'agent', publicKey: crypto.generateKeypair().publicKey },
  ]);
  await database.insert(auth.identityMembers).values([
    { identityDid: DID, memberDid: HUMAN, role: 'owner' },
    { identityDid: HUMAN, memberDid: DID, role: 'agent' },
  ]);
  fixture.revokeGrant.mockReset().mockResolvedValue({ revoked: true });
});
afterAll(async () => { vi.unstubAllEnvs(); await pg.close(); });

async function orgProvision() {
  await database.insert(auth.agentProvisions).values({
    id: 'prov', servingDid: ORG, employeeDid: HUMAN, delegatorDid: ORG, agentDid: DID, handle: 'test-jin',
    harness: 'openclaw', placement: 'local',
  });
}
async function identity() {
  return (await database.select().from(auth.identities).where(eq(auth.identities.id, DID)))[0];
}
async function seedAttestation(fields: Partial<typeof auth.attestations.$inferInsert> = {}) {
  await database.insert(auth.attestations).values({
    id: 'history', issuerDid: HUMAN, subjectDid: DID, type: 'agent.turn.evidence',
    signature: 'historical-proof', ...fields,
  });
}

describe('agent lifecycle', () => {
  it('includes the stored employee in agent detail without changing the management gate', async () => {
    expect((await agentDeletionStatus(DID, HUMAN)).employeeDid).toBeNull();
    await orgProvision();
    expect((await agentDeletionStatus(DID, ORG)).employeeDid).toBe(HUMAN);
    await expect(agentDeletionStatus(DID, HUMAN)).rejects.toMatchObject({ status: 403 });
  });
  it('uses a deterministic reserved tombstone distinct for each DID and invalid as user input', () => {
    const handle = revokedAgentHandle(DID);
    expect(handle).toMatch(/^~revoked-[a-f0-9]{64}$/);
    expect(revokedAgentHandle(DID)).toBe(handle);
    expect(revokedAgentHandle(`${DID}-other`)).not.toBe(handle);
    expect(agentHandleError(handle)).not.toBeNull();
  });
  it.each([HUMAN, ORG])('revoke releases the exact handle immediately, preserves DID/key/history and is idempotent (%s)', async owner => {
    if (owner === ORG) await orgProvision();
    const original = await identity();
    await seedAttestation();
    await database.insert(auth.identityChains).values({ did: DID, dfosDid: 'did:dfos:retained', log: ['genesis', 'rotation'], headCid: 'rotation' });
    const chain = await database.select().from(auth.identityChains);
    const evidence = await database.select().from(auth.attestations);
    await revokeAgent(DID, owner, HUMAN);
    expect(await identity()).toMatchObject({ id: DID, publicKey: original.publicKey, handle: revokedAgentHandle(DID) });
    expect((await identity()).suspendedAt).toBeInstanceOf(Date);
    expect(await database.select().from(auth.identityChains)).toEqual(chain);
    expect(await database.select().from(auth.attestations).where(eq(auth.attestations.id, 'history'))).toEqual(evidence);
    const replacement = await mintAgentIdentity({ actingDid: HUMAN, handle: 'test-jin' });
    expect(replacement.handle).toBe('test-jin');
    expect(replacement.did).not.toBe(DID);
    await revokeAgent(DID, owner, HUMAN);
    const audits = await database.select().from(auth.attestations).where(eq(auth.attestations.type, 'agent.revoked'));
    expect(audits).toHaveLength(1);
    expect(audits[0].payload).toMatchObject({ ownerDid: owner, actorDid: HUMAN });
    expect(await agentDeletionStatus(DID, owner)).toMatchObject({ revoked: true, hardDeleteAllowed: false });
  });
  it.each([HUMAN, ORG])('hard deletes only a history-free bootstrap identity and signs the outcome (%s)', async owner => {
    if (owner === ORG) await orgProvision();
    await database.insert(auth.identityChains).values({ did: DID, dfosDid: 'did:dfos:genesis', log: ['genesis'], headCid: 'genesis' });
    await database.insert(auth.challenges).values({ id: 'pending', identityId: DID, challenge: 'public-challenge', expiresAt: new Date() });
    expect(await agentDeletionStatus(DID, owner)).toMatchObject({ hardDeleteAllowed: true, deleteUnavailableReason: null });
    expect(await hardDeleteAgent(DID, owner, HUMAN)).toEqual({ deleted: true, did: DID });
    expect(await identity()).toBeUndefined();
    expect(await database.select().from(auth.identityChains)).toHaveLength(0);
    expect(await database.select().from(auth.challenges)).toHaveLength(0);
    expect(await database.select().from(auth.identityMembers)).toHaveLength(0);
    expect(await database.select().from(auth.attestations)).toEqual([expect.objectContaining({
      type: 'agent.deleted', subjectDid: DID, payload: { ownerDid: owner, actorDid: HUMAN, reason: 'zero-signed-history' },
    })]);
    if (owner === ORG) {
      expect(await database.select().from(auth.agentProvisions)).toEqual([expect.objectContaining({ status: 'deleted', agentDid: null })]);
    }
  });
  const historyCases: Array<[string, () => PromiseLike<unknown>]> = [
    ['relay identity update', () => database.insert(relayIdentityChains).values({ did: DID, log: ['genesis', 'update'], state: {} })],
    ['relay document signature', () => database.insert(relayDocuments).values({ contentId: 'content', operationCid: 'op', signerDid: DID })],
    ['relay credential', () => database.insert(relayPublicCredentials).values({ cid: 'credential', issuerDid: DID })],
    ['relay revocation', () => database.insert(relayRevocations).values({ cid: 'revocation', issuerDid: DID, credentialCid: 'credential', jwsToken: 'proof' })],
    ['relay countersignature', () => database.insert(relayCountersignatures).values({ operationCid: 'op', witnessDid: DID, jwsToken: 'proof' })],
    ['device (even revoked)', () => database.insert(auth.devices).values({ id: 'device', did: DID, fingerprint: 'fingerprint', name: 'Device', revoked: true })],
    ['used challenge', () => database.insert(auth.challenges).values({ id: 'challenge', identityId: DID, challenge: 'public-challenge', expiresAt: new Date(0), usedAt: new Date() })],
    ['signed E2EE prekey', () => database.insert(publicKeys).values({ did: DID, identityKey: 'public', signedPreKey: 'public', signature: 'proof' })],
    ['signed surface lease', () => database.insert(surfaceLease).values({ surface: 'surface', loopId: 'loop', principal: HUMAN, issuer: DID, signature: {}, signedPayload: {}, acquiredAt: new Date(), expiresAt: new Date(), heartbeatAt: new Date() })],
    ['inference attestation', () => database.insert(inferenceAttestations).values({ id: 'inference', sessionId: 'session', ownerDid: DID, vocabularyName: 'test', intentType: 'test', consentTier: 'deliberate', resolutionReceipt: {}, sourceAssetId: 'asset', signature: 'proof' })],
    ['metered usage', () => database.insert(usageIncurred).values({ id: 'usage', principalDid: HUMAN, agentDid: DID, resource: 'model:test', provider: 'test', model: 'test' })],
    ['subject attestation (even revoked)', () => seedAttestation({ revokedAt: new Date() })],
    ['issued attestation', () => seedAttestation({ issuerDid: DID, subjectDid: HUMAN })],
    ['delegator attestation', () => seedAttestation({ subjectDid: HUMAN, delegatorDid: DID })],
    ['third-party signature', () => database.insert(auth.attestationSignatures).values({ id: 'sig', signerDid: DID, attestationId: 'elsewhere' })],
    ['expired session', () => database.insert(auth.tokens).values({ id: 'expired', identityId: DID, expiresAt: new Date(0), revokedAt: new Date() })],
    ['chain beyond genesis', () => database.insert(auth.identityChains).values({ did: DID, dfosDid: 'did:dfos:test', headCid: 'head', log: ['genesis', 'rotation'] })],
    ['deleted chain', () => database.insert(auth.identityChains).values({ did: DID, dfosDid: 'did:dfos:test', headCid: 'head', log: ['genesis'], isDeleted: true })],
    ['grant record', () => database.insert(auth.delegationGrants).values({ id: 'grant', agentDid: DID, delegatorDid: HUMAN, audience: { type: 'all' }, expiresAt: new Date(0), status: 'revoked' })],
    ['refresh token', () => database.insert(oauth.oauthRefreshTokens).values({ id: 'refresh', tokenHash: 'hash', clientId: 'app', userDid: DID, scope: '', attestationId: 'elsewhere', expiresAt: new Date(0) })],
    ['app registration', () => database.insert(registryApps).values({ id: 'app', appDid: DID, ownerDid: HUMAN, name: 'Agent', publicKey: 'public', callbackUrl: 'https://agent.invalid/callback' })],
    ['message sent', () => database.insert(messagesV2).values({ id: 'message', fromDid: DID, conversationDid: 'conversation', content: {}, signature: 'proof' })],
    ['delegated message', () => database.insert(messagesV2).values({ id: 'message', fromDid: HUMAN, composedBy: DID, conversationDid: 'conversation', content: {} })],
    ['loop receipt', () => database.insert(loopEvents).values({ id: 'event', loopId: 'loop', type: 'loop.progress', issuer: DID, principal: HUMAN, payload: {}, occurredAt: new Date() })],
  ];
  it.each(historyCases)('refuses 409 for %s without deleting anything', async (_label, seed) => {
    await seed();
    const original = await identity();
    expect(await agentDeletionStatus(DID, HUMAN)).toMatchObject({ hardDeleteAllowed: false, deleteUnavailableReason: AGENT_HISTORY_REASON });
    await expect(hardDeleteAgent(DID, HUMAN)).rejects.toMatchObject({ status: 409 });
    expect(await identity()).toEqual(original);
    expect(await database.select().from(auth.identityMembers)).toHaveLength(2);
  });
  it('rechecks history written after eligibility was read', async () => {
    expect((await agentDeletionStatus(DID, HUMAN)).hardDeleteAllowed).toBe(true);
    await seedAttestation();
    await expect(hardDeleteAgent(DID, HUMAN)).rejects.toMatchObject({ status: 409 });
  });
  it('also refuses signed history recorded under the DFOS alias', async () => {
    await database.insert(auth.identityChains).values({ did: DID, dfosDid: 'did:dfos:alias', log: ['genesis'], headCid: 'genesis' });
    await database.insert(relayDocuments).values({ contentId: 'content', operationCid: 'op', signerDid: 'did:dfos:alias' });
    await expect(hardDeleteAgent(DID, HUMAN)).rejects.toMatchObject({ status: 409 });
    expect(await identity()).toBeDefined();
  });
  it('does not treat removed ownership as authority over an active agent', async () => {
    await database.update(auth.identityMembers).set({ removedAt: new Date() }).where(eq(auth.identityMembers.identityDid, DID));
    await expect(hardDeleteAgent(DID, HUMAN)).rejects.toMatchObject({ status: 404 });
    await expect(revokeAgent(DID, HUMAN)).rejects.toMatchObject({ status: 404 });
  });
  it('still offers revocation/handle release for a suspended but not tombstoned agent', async () => {
    await database.update(auth.identities).set({ suspendedAt: new Date() }).where(eq(auth.identities.id, DID));
    expect(await agentDeletionStatus(DID, HUMAN)).toMatchObject({ revoked: false });
    await revokeAgent(DID, HUMAN);
    expect(await agentDeletionStatus(DID, HUMAN)).toMatchObject({ revoked: true });
  });
  it.each([agentDeletionStatus, hardDeleteAgent, revokeAgent])('refuses nonowners and provision-owner mismatch before mutations', async operation => {
    await expect(operation(DID, ORG)).rejects.toMatchObject({ status: 404 });
    await orgProvision();
    await expect(operation(DID, HUMAN)).rejects.toMatchObject({ status: 403 });
    expect((await identity()).handle).toBe('test-jin');
    expect(fixture.revokeGrant).not.toHaveBeenCalled();
  });
  it('rejects non-agent identities and multiple owners', async () => {
    await expect(hardDeleteAgent(HUMAN, HUMAN)).rejects.toMatchObject({ status: 404 });
    await database.insert(auth.identityMembers).values({ identityDid: DID, memberDid: ORG, role: 'owner' });
    await expect(hardDeleteAgent(DID, HUMAN)).rejects.toMatchObject({ status: 409 });
  });
  it('rolls back identity changes if the audit signer is unavailable', async () => {
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    await expect(revokeAgent(DID, HUMAN)).rejects.toThrow('AUTH_PRIVATE_KEY');
    expect((await identity()).handle).toBe('test-jin');
    await expect(hardDeleteAgent(DID, HUMAN)).rejects.toThrow('AUTH_PRIVATE_KEY');
    expect(await identity()).toBeDefined();
    vi.stubEnv('AUTH_PRIVATE_KEY', crypto.generateKeypair().privateKey);
  });
  it('fails closed when a grant cannot be revoked', async () => {
    await database.insert(auth.delegationGrants).values({ id: 'grant', agentDid: DID, delegatorDid: HUMAN, audience: { type: 'all' }, expiresAt: new Date(Date.now() + 60_000) });
    fixture.revokeGrant.mockResolvedValue({ error: 'unavailable', status: 503 });
    await expect(revokeAgent(DID, HUMAN)).rejects.toMatchObject({ status: 503 });
    expect((await identity()).handle).toBe('test-jin');
  });
});
