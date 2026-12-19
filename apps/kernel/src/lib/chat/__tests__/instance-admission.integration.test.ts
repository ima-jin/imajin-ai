import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { eq, SQL } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { canonicalize, crypto, generateKeypair, resolveActingDid, type Identity } from '@imajin/auth';
import * as authSchema from '@/src/db/schemas/auth';
import * as chatSchema from '@/src/db/schemas/chat-v2';
import * as connectionSchema from '@/src/db/schemas/connections';

vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
const h = vi.hoisted(() => ({
  db: null as unknown, identity: null as Identity | null, publish: vi.fn(), access: vi.fn(),
  mentions: vi.fn(), notify: vi.fn(),
}));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'),
  ...await import('@/src/db/schemas/chat-v2'),
  ...await import('@/src/db/schemas/connections'),
  pods: (await import('@/src/db/schemas/connections')).podsInConnections,
  podMembers: (await import('@/src/db/schemas/connections')).podMembersInConnections,
  get db() { return h.db; },
}));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(),
  requireAuth: async () => h.identity ? { identity: h.identity } : { error: 'Unauthorized', status: 401 },
  resolveEffectiveDid: async () => h.identity
    ? { ok: true, effectiveDid: resolveActingDid(h.identity), via: 'session', composedBy: null }
    : { ok: false, error: 'Unauthorized', status: 401 },
}));
vi.mock('@imajin/bus', () => ({ publish: h.publish }));
vi.mock('@imajin/db', () => ({ getClient: () => vi.fn() }));
vi.mock('@/src/lib/kernel/access', () => ({ checkAccess: h.access }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: async () => 'did:imajin:test-node' }));
vi.mock('@/src/lib/auth/dfos', () => ({ getChainByImajinDid: async () => null }));
vi.mock('@/src/lib/chat/mentions', () => ({ processMentions: h.mentions }));
vi.mock('@/src/lib/chat/notify-message', () => ({ notifyMessageRecipients: h.notify }));
vi.mock('@/src/lib/chat/unfurl', () => ({ unfurlLinks: async () => [] }));

import { POST as sendDid } from '@/app/chat/api/d/[did]/messages/route';
import { POST as sendConversation } from '@/app/chat/api/conversations/[id]/messages/route';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { admitInstanceMessage, INSTANCE_MEMBERSHIP_REQUIRED } from '../instance-admission';
import { dmDid } from '../conversation-did';
import { sendTextMessageAsDid } from '../queries';
import { ceremonyAttestationRejection } from '@/src/lib/auth/ceremony-attestation-types';

const { identities, identityMembers, attestations } = authSchema;
const { conversationsV2, conversationMembers, messagesV2 } = chatSchema;
const ORG = 'did:imajin:admission-org';
const OTHER_ORG = 'did:imajin:other-org';
const MEMBER = 'did:imajin:member';
const OUTSIDER = 'did:imajin:outsider';
const OTHER_MEMBER = 'did:imajin:other-member';
const AGENT = 'did:imajin:hosted';
const UNHOSTED = 'did:imajin:unhosted';
const keys = generateKeypair();
const tables = [identities, identityMembers, attestations, ...Object.values(chatSchema).filter(
  (value): value is typeof conversationsV2 => typeof value === 'object' && value !== null,
), connectionSchema.podsInConnections, connectionSchema.podMembersInConnections, connectionSchema.connections];
const pg = new PGlite();
const database = drizzle(pg, { schema: { ...authSchema, ...chatSchema, ...connectionSchema } });

function defaultSql(column: ReturnType<typeof getTableConfig>['columns'][number]): string {
  if (column.default instanceof SQL) return new PgDialect().sqlToQuery(column.default).sql;
  if (column.default === undefined) return '';
  return `'${typeof column.default === 'object' ? JSON.stringify(column.default) : column.default}'`;
}
function ddl(table: PgTable): string {
  const config = getTableConfig(table);
  return `CREATE TABLE "${config.schema}"."${config.name}" (${config.columns.map(column => {
    const fallback = defaultSql(column);
    return `"${column.name}" ${column.getSQLType()}${fallback ? ` DEFAULT ${fallback}` : ''}`;
  }).join(',')})`;
}
async function registry() {
  const unsigned = {
    type: 'instance.created' as const, issuer: `did:imajin:${keys.publicKey.slice(0, 16)}`,
    subject: AGENT, scope: 'instance',
    payload: {
      eventId: 'iev-admission', instanceId: 'inst-admission', ownerDid: ORG, actorDid: MEMBER,
      agentDid: AGENT, handle: 'org-jin', name: 'Org Jin', template: 'example/jin@main:template',
      target: 'imajin-ml', harness: 'nanoclaw', sequence: 0, previousEventId: null,
      at: new Date().toISOString(), context_id: 'inst-admission', context_type: 'agent.instance',
    },
  };
  await database.insert(attestations).values(await prepareMechanicalAttestation({
    subjectDid: AGENT, type: 'instance.created', contextId: 'inst-admission', contextType: 'agent.instance',
    payload: { ...unsigned.payload, signature: {
      keyId: keys.publicKey, alg: 'ed25519', sig: crypto.signSync(canonicalize(unsigned), keys.privateKey),
    } },
  }, undefined, { issuerDid: unsigned.issuer, privateKey: keys.privateKey }));
}
function as(did: string | null, actingAs?: string) {
  h.identity = did ? { id: did, tier: 'established', scope: 'actor', actingAs } as Identity : null;
}
function send(lane: string, target = AGENT, extra: Record<string, unknown> = {}) {
  const request = new NextRequest(`https://kernel.test/chat/api/d/${target}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: { type: 'text', text: 'admission probe' }, ...extra }),
  });
  return lane === 'did'
    ? sendDid(request, { params: Promise.resolve({ did: target }) })
    : sendConversation(request, { params: Promise.resolve({ id: encodeURIComponent(target) }) });
}
async function records() {
  return database.select().from(attestations).where(eq(attestations.type, 'chat.instance.refused'));
}
async function expectRefusal(response: Response) {
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: INSTANCE_MEMBERSHIP_REQUIRED });
  expect(await database.select().from(messagesV2)).toHaveLength(0);
  expect(h.publish).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(h.mentions).not.toHaveBeenCalled();
  expect(h.notify).not.toHaveBeenCalled();
  const [record] = await records();
  expect(record).toMatchObject({ subjectDid: AGENT, attestationStatus: null,
    payload: { agentDid: AGENT, ownerDid: ORG, reason: 'membership_required' } });
  expect(JSON.stringify(record)).not.toContain('admission probe');
  expect(crypto.verifySync(record.signature, canonicalize({
    subject_did: record.subjectDid, type: record.type, context_id: record.contextId,
    context_type: record.contextType, payload: record.payload, issued_at: record.issuedAt.getTime(),
  }), keys.publicKey)).toBe(true);
}
beforeAll(async () => {
  h.db = database;
  await pg.exec('CREATE SCHEMA auth; CREATE SCHEMA chat; CREATE SCHEMA connections;');
  for (const table of tables) await pg.exec(ddl(table));
  await pg.exec('CREATE UNIQUE INDEX admission_members ON chat.conversation_members(conversation_did,member_did)');
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('AUTH_PRIVATE_KEY', keys.privateKey);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  h.publish.mockResolvedValue({});
  h.access.mockResolvedValue({ allowed: true });
  for (const table of tables) {
    const config = getTableConfig(table);
    await pg.exec(`TRUNCATE "${config.schema}"."${config.name}"`);
  }
  await database.insert(identities).values([
    { id: ORG, scope: 'business', publicKey: ORG }, { id: OTHER_ORG, scope: 'business', publicKey: OTHER_ORG },
    ...[MEMBER, OUTSIDER, OTHER_MEMBER].map(id => ({ id, publicKey: id, scope: 'actor', tier: 'established' })),
    ...[AGENT, UNHOSTED].map(id => ({ id, publicKey: id, scope: 'actor', subtype: 'agent', tier: 'established' })),
  ]);
  await database.insert(identityMembers).values([
    { identityDid: ORG, memberDid: MEMBER, role: 'member', removedAt: null },
    { identityDid: OTHER_ORG, memberDid: OTHER_MEMBER, role: 'owner', removedAt: null },
  ]);
  await registry();
  as(MEMBER);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => { await pg.close(); });

describe.each(['did', 'conversation'])('%s hosted-instance ingress', lane => {
  it.each([OUTSIDER, OTHER_MEMBER])('refuses %s, records evidence and never delivers', async sender => {
    as(sender);
    await expectRefusal(await send(lane));
  });
  it.each([undefined, ORG])('admits a plain member in personal/org context (%s)', async actingAs => {
    as(MEMBER, actingAs);
    const response = await send(lane);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ message: { fromDid: actingAs ?? MEMBER } });
    expect(await records()).toHaveLength(0);
    expect(h.publish).toHaveBeenCalledWith('message.send', expect.anything());
  });
  it('checks membership again on the next message in the existing thread', async () => {
    expect((await send(lane)).status).toBe(201);
    await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, MEMBER));
    vi.clearAllMocks();
    const response = await send(lane, dmDid(MEMBER, AGENT), { recipientDid: AGENT });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: INSTANCE_MEMBERSHIP_REQUIRED });
    expect(await database.select().from(messagesV2)).toHaveLength(1);
    expect(await records()).toHaveLength(1);
    expect(h.publish).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('refuses an unauthenticated sender before any delivery or membership lookup', async () => {
    as(null);
    const response = await send(lane, AGENT, { memberDid: MEMBER });
    expect(response.status).toBe(401);
    expect(await database.select().from(messagesV2)).toHaveLength(0);
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.access).not.toHaveBeenCalled();
  });
  it('does not trust a member DID from the body or membership in a different acting org', async () => {
    as(OTHER_MEMBER, OTHER_ORG);
    await expectRefusal(await send(lane, AGENT, { memberDid: MEMBER, ownerDid: OTHER_ORG }));
  });
});

describe('hosted admission bypass boundaries', () => {
  it('recovers an instance from stored DM membership despite a false recipient selector', async () => {
    const did = dmDid(OUTSIDER, AGENT);
    await database.insert(conversationsV2).values({ did, createdBy: OUTSIDER });
    await database.insert(conversationMembers).values({ conversationDid: did, memberDid: AGENT });
    as(OUTSIDER);
    await expectRefusal(await send('did', did, { recipientDid: UNHOSTED }));
  });
  it('gates a legacy raw-agent thread even when it already exists', async () => {
    await database.insert(conversationsV2).values({ did: AGENT, createdBy: OUTSIDER });
    as(OUTSIDER);
    await expectRefusal(await send('did'));
  });
  it('does not exempt the owner DID without an authenticated live member', async () => {
    as(ORG);
    await expectRefusal(await send('did'));
  });
  it('does not change ordinary unhosted agent admission', async () => {
    as(OUTSIDER);
    expect((await send('did', UNHOSTED)).status).toBe(201);
  });
  it('refuses an unprovable bare hash rather than skipping the hosted check', async () => {
    const result = await admitInstanceMessage({
      requestedDid: dmDid(OUTSIDER, AGENT), conversationDid: dmDid(OUTSIDER, AGENT), senderDid: OUTSIDER,
    });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('never delivers if refusal evidence cannot be signed', async () => {
    as(OUTSIDER);
    const { instanceBindings } = await import('@/src/lib/auth/instance-bindings');
    const binding = await instanceBindings({ agentDid: AGENT });
    // Keep verified registry resolution available while the audit signer fails.
    const registryModule = await import('@/src/lib/auth/instance-bindings');
    vi.spyOn(registryModule, 'instanceBindings').mockResolvedValue(binding);
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    try {
      expect((await send('did')).status).toBe(500);
      expect(await database.select().from(messagesV2)).toHaveLength(0);
      expect(h.publish).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
  it('also gates in-process MCP sends', async () => {
    const result = await sendTextMessageAsDid(OUTSIDER, AGENT, 'admission probe');
    expect(result).toMatchObject({ ok: false, status: 403, error: INSTANCE_MEMBERSHIP_REQUIRED });
    expect(await records()).toHaveLength(1);
    expect(await database.select().from(messagesV2)).toHaveLength(0);
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('recovers the counterparty from an active personal pod on an in-process bare-hash send', async () => {
    const did = dmDid(OUTSIDER, AGENT);
    await database.insert(connectionSchema.podsInConnections).values({
      id: 'admission-pod', ownerDid: OUTSIDER, name: 'Existing DM', conversationDid: did,
    });
    await database.insert(connectionSchema.podMembersInConnections).values([
      { podId: 'admission-pod', did: OUTSIDER }, { podId: 'admission-pod', did: AGENT },
    ]);
    const result = await sendTextMessageAsDid(OUTSIDER, did, 'admission probe');
    expect(result).toMatchObject({ ok: false, status: 403, error: INSTANCE_MEMBERSHIP_REQUIRED });
    expect(await records()).toHaveLength(1);
    expect(await database.select().from(messagesV2)).toHaveLength(0);
  });
  it('fails closed if the registry proof is corrupt', async () => {
    await database.update(attestations).set({ payload: {} }).where(eq(attestations.type, 'instance.created'));
    expect((await send('did')).status).toBe(500);
    expect(await database.select().from(messagesV2)).toHaveLength(0);
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('requires the chat admission ceremony for refusal records', () => {
    expect(ceremonyAttestationRejection('chat.instance.refused')).toContain('chat admission');
  });
});
