import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { eq, SQL } from 'drizzle-orm';

const h = vi.hoisted(() => ({ db: null as unknown, warn: vi.fn(), grant: vi.fn(), channel: vi.fn() }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), ...await import('@/src/db/schemas/chat-v2'),
  get db() { return h.db; },
}));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: h.warn, error: vi.fn() }) }));
vi.mock('@/src/lib/auth/grants', () => ({ introspectGrant: h.grant }));
vi.mock('@/src/lib/auth/channel-speaker', () => ({ resolveChannelSpeaker: h.channel }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: async () => 'did:imajin:testnode' }));

import { identities, attestations } from '@/src/db/schemas/auth';
import { messagesV2, conversationMembers } from '@/src/db/schemas/chat-v2';
import { _resetSealingCache } from '@/src/lib/vault/sealing';
import { issueChannelSpeakerReceipt, resolveTurnSpeaker, SPEAKER_MAX_AGE_MS } from '../turn-speaker';
import { inferenceBrainContext, inferenceTurnReference } from '../route-context';

const BOT = 'did:imajin:bot';
const HUMAN = 'did:imajin:speaker';
const ORG = 'did:imajin:org';
const caller = { actorDid: BOT, actingAs: ORG };
let client: PGlite;
let database: ReturnType<typeof drizzle>;
function tableSql(table: PgTable) {
  const { schema, name, columns } = getTableConfig(table);
  const dialect = new PgDialect();
  return `CREATE TABLE "${schema}"."${name}" (${columns.map(column => {
    const fallback = column.default instanceof SQL ? ` DEFAULT ${dialect.sqlToQuery(column.default).sql}` : '';
    return `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${fallback}`;
  }).join(',')})`;
}
beforeAll(async () => {
  client = new PGlite();
  await client.exec('CREATE SCHEMA auth; CREATE SCHEMA chat;');
  for (const table of [identities, attestations, messagesV2, conversationMembers]) await client.exec(tableSql(table));
  database = drizzle(client);
  h.db = database;
  vi.stubEnv('AUTH_PRIVATE_KEY', randomBytes(32).toString('hex'));
  _resetSealingCache();
  await database.insert(identities).values([
    { id: BOT, scope: 'actor', subtype: 'agent', publicKey: BOT },
    { id: HUMAN, scope: 'actor', subtype: 'human', publicKey: HUMAN },
  ]);
});
afterAll(async () => { await client.close(); vi.unstubAllEnvs(); _resetSealingCache(); });
beforeEach(async () => {
  h.warn.mockClear();
  h.grant.mockReset().mockResolvedValue({ authorized: false });
  h.channel.mockReset().mockResolvedValue({ admitted: true, did: HUMAN });
  await database.update(identities).set({ suspendedAt: null, scope: 'actor', subtype: 'human' }).where(eq(identities.id, HUMAN));
});

let nextId = 0;
async function message(overrides: Partial<typeof messagesV2.$inferInsert> = {}, joined = true) {
  const id = `msg_test${++nextId}`;
  const conversationDid = `conversation-${nextId}`;
  await database.insert(messagesV2).values({
    id, conversationDid, fromDid: HUMAN, createdAt: new Date(), content: {}, ...overrides,
  });
  if (joined) await database.insert(conversationMembers).values({ conversationDid, memberDid: BOT });
  return id;
}
describe('turn speaker references', () => {
  it('accepts a recent human message only with live bot membership', async () => {
    const id = await message();
    expect(await resolveTurnSpeaker(id, caller, ORG)).toEqual({ speakerDid: HUMAN, speakerReferenceId: id });
    expect(h.warn).not.toHaveBeenCalled();
  });
  it.each([
    ['stale', { createdAt: new Date(Date.now() - SPEAKER_MAX_AGE_MS - 1000) }],
    ['future', { createdAt: new Date(Date.now() + 60_000) }],
    ['deleted', { deletedAt: new Date() }],
    ['agent-composed', { composedBy: BOT }],
    ['non-human', { fromDid: BOT }],
    ['unknown author', { fromDid: 'did:imajin:unknown' }],
    ['missing timestamp', { createdAt: null }],
  ])('treats a %s message as no speaker and logs once', async (_name, values) => {
    expect(await resolveTurnSpeaker(await message(values), caller, ORG)).toBeUndefined();
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(h.warn).toHaveBeenCalledWith({}, expect.any(String));
  });
  it('rejects foreign conversations and departed membership', async () => {
    expect(await resolveTurnSpeaker(await message({}, false), caller, ORG)).toBeUndefined();
    const id = await message();
    await database.update(conversationMembers).set({ leftAt: new Date() });
    expect(await resolveTurnSpeaker(id, caller, ORG)).toBeUndefined();
  });
  it.each(['msg_forged', 'did:imajin:someone', '', 'att_' + 'a'.repeat(151), 15, {}])('rejects malformed or forged reference %j without throwing', async value => {
    expect(await resolveTurnSpeaker(value, caller, ORG)).toBeUndefined();
    expect(h.warn).toHaveBeenCalledTimes(1);
  });
  it.each(['device', 'presence', 'agent'])('never treats %s as a human speaker', async subtype => {
    await database.update(identities).set({ subtype }).where(eq(identities.id, HUMAN));
    expect(await resolveTurnSpeaker(await message(), caller, ORG)).toBeUndefined();
  });
  it('refuses suspended humans and org-scoped authors', async () => {
    const id = await message();
    await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, HUMAN));
    expect(await resolveTurnSpeaker(id, caller, ORG)).toBeUndefined();
    await database.update(identities).set({ suspendedAt: null, scope: 'business' }).where(eq(identities.id, HUMAN));
    expect(await resolveTurnSpeaker(id, caller, ORG)).toBeUndefined();
  });
  it('ignores raw DID headers; header reference takes precedence over the field', () => {
    const request = new Request('https://kernel.test', { headers: { 'x-imajin-speaker-did': HUMAN } });
    expect(inferenceTurnReference(request, {})).toEqual({ reference: null });
    expect(inferenceTurnReference(request, { turnSpeakerReference: 'msg_body' })).toEqual({ reference: 'msg_body' });
    request.headers.set('x-imajin-speaker-reference', 'bad');
    expect(inferenceTurnReference(request, { turnSpeakerReference: 'msg_body' })).toEqual({ reference: 'bad' });
    expect(inferenceBrainContext({ ownerDid: ORG, caller }, { reference: null })).toMatchObject({ caller, turn: { reference: null } });
  });
  it('uses X-Acting-For only with a live inference capability and records the grant id', async () => {
    const delegated = { ...caller, actingFor: HUMAN };
    expect(await resolveTurnSpeaker(null, delegated, ORG)).toBeUndefined();
    h.grant.mockResolvedValue({ authorized: true, grantId: 'grant_inference' });
    expect(await resolveTurnSpeaker(null, delegated, ORG)).toEqual({ speakerDid: HUMAN, speakerReferenceId: 'grant_inference' });
    expect(h.grant).toHaveBeenLastCalledWith({
      agentDid: BOT, delegatorDid: HUMAN, targetDid: HUMAN, capability: 'intent-capture:write',
    });
    // A supplied bad event never downgrades to otherwise valid delegated evidence.
    expect(await resolveTurnSpeaker('msg_missing', delegated, ORG)).toBeUndefined();
  });
  it('requires delegation even for a valid member message reference', async () => {
    const id = await message();
    expect(await resolveTurnSpeaker(id, { ...caller, actingFor: HUMAN }, ORG)).toBeUndefined();
  });
  it('fails soft on reference lookup or grant storage errors without logging the error', async () => {
    h.grant.mockRejectedValue(new Error('private diagnostics'));
    expect(await resolveTurnSpeaker(null, { ...caller, actingFor: HUMAN }, ORG)).toBeUndefined();
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(h.warn).toHaveBeenCalledWith({}, expect.any(String));
  });
});

describe('node-signed channel receipts', () => {
  it('issues an opaque receipt id and verifies bot/org binding and current admission', async () => {
    const id = await issueChannelSpeakerReceipt(BOT, ORG, HUMAN, 'telegram', 'channel-user');
    expect(id).toMatch(/^att_/);
    expect(await resolveTurnSpeaker(id, caller, ORG)).toEqual({ speakerDid: HUMAN, speakerReferenceId: id });
    expect(h.channel).toHaveBeenCalledWith(BOT, ORG, 'telegram', 'channel-user');
    expect(await resolveTurnSpeaker(id, { actorDid: BOT }, 'did:imajin:foreign-org')).toBeUndefined();
    h.channel.mockResolvedValue({ admitted: false, did: HUMAN });
    expect(await resolveTurnSpeaker(id, caller, ORG)).toBeUndefined();
  });
  it('refuses forged signatures, payload changes, revocation and stale receipts', async () => {
    for (const mutation of [
      { signature: randomBytes(64).toString('hex') },
      { payload: { botDid: BOT, orgDid: ORG, channel: 'signal', channelUid: 'forged' } },
      { revokedAt: new Date() },
      { issuedAt: new Date(Date.now() - SPEAKER_MAX_AGE_MS - 1000) },
      { contextId: 'did:imajin:foreign-bot' },
    ]) {
      const id = await issueChannelSpeakerReceipt(BOT, ORG, HUMAN, 'telegram', 'channel-user');
      await database.update(attestations).set(mutation).where(eq(attestations.id, id!));
      expect(await resolveTurnSpeaker(id, caller, ORG)).toBeUndefined();
    }
  });
  it('never issues a receipt for non-human subjects', async () => {
    expect(await issueChannelSpeakerReceipt(BOT, ORG, BOT, 'telegram', 'channel-user')).toBeNull();
  });
});
