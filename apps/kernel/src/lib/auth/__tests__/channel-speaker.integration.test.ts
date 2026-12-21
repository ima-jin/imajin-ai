import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import SwaggerParser from '@apidevtools/swagger-parser';

const h = vi.hoisted(() => ({
  db: null as unknown, session: vi.fn(), publish: vi.fn(), log: vi.fn(),
  sql: vi.fn(), effective: vi.fn(),
}));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), ...await import('@/src/db/schemas/registry'),
  get db() { return h.db; },
}));
vi.mock('@imajin/db', () => ({ getClient: () => h.sql }));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(), requireAuth: h.session,
}));
vi.mock('@imajin/bus', () => ({ publish: h.publish }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ info: h.log, error: h.log, warn: h.log }) }));
vi.mock('@imajin/config', async original => ({
  ...await original<typeof import('@imajin/config')>(), buildPublicUrlAbsolute: () => 'https://kernel.test',
}));
vi.mock('@/app/auth/lib/get-effective-did', () => ({ getEffectiveDid: h.effective }));
vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(`redirect:${url}`); } }));

import { identities, identityMembers, delegationGrants, channelLinks, channelLinkTokens, attestations, agentProvisions } from '@/src/db/schemas/auth';
import { registryApps } from '@/src/db/schemas/registry';
import { createAppToken, createAppServiceToken, createSessionToken } from '../jwt';
import { POST as speaker } from '@/app/auth/api/channel-link/speaker/route';
import { POST as mint } from '@/app/auth/api/channel-link/agent/route';
import { POST as approve } from '@/app/auth/api/channel-link/approve/route';
import { POST as approveForm } from '@/app/auth/api/channel-link/approve-redirect/route';
import { POST as appMint } from '@/app/auth/api/channel-link/route';
import { GET as appResolve } from '@/app/auth/api/channel-link/resolve/route';
import { POST as verifyToken } from '@/app/auth/api/apps/token/verify/route';
import Page from '@/app/auth/channel-link/[token]/page';
import { resolveTurnSpeaker } from '@/src/lib/inference/turn-speaker';
import { prepareInstanceEvent } from '../instance-event-signing';
import { instanceEventProof } from '../instance-events';
import { crypto, generateKeypair } from '@imajin/auth';
import { _resetSealingCache } from '@/src/lib/vault/sealing';
import { POST as ownerBinding } from '@/app/auth/api/agents/owner-binding/route';
import { ownerBindingContent, type OwnerBindingIntent } from '../agent-owner-binding-contract';
import { countersignedMessage } from '@/src/lib/notify/operator-countersign-fields';
import { resolveStoredAgentOwner } from '../agent-owner';
import { getInstance, listInstances, transitionInstance } from '../instance-registry';

const BOT = 'did:imajin:bot';
const OTHER_BOT = 'did:imajin:other-bot';
const ORG = 'did:imajin:org';
const HUMAN = 'did:imajin:human';
const OTHER_ORG = 'did:imajin:other-org';
const APP = 'did:imajin:app';
const INPUT = { channel: 'telegram', channelUid: 'sender-uid' };
const tables = [identities, identityMembers, delegationGrants, channelLinks, channelLinkTokens, registryApps, attestations, agentProvisions];
let client: PGlite;
let database: ReturnType<typeof drizzle>;
let credential: string;

vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });
beforeAll(async () => {
  client = new PGlite();
  await client.waitReady;
  await client.exec('CREATE SCHEMA auth; CREATE SCHEMA registry');
  for (const table of tables) {
    const { schema, name, columns } = getTableConfig(table);
    const fields = columns.map(column => {
      const fallback = column.default === undefined ? '' : ' DEFAULT ' +
        (typeof column.default === 'string' ? `'${column.default}'` : 'NULL');
      return `"${column.name}" ${column.getSQLType()}${fallback}`;
    }).join(',');
    await client.exec(`CREATE TABLE "${schema}"."${name}" (${fields})`);
  }
  await client.exec('CREATE UNIQUE INDEX link_pair ON auth.channel_links(channel, channel_uid, app_did)');
  database = drizzle(client);
  h.db = database;
  h.sql.mockImplementation(async (parts: TemplateStringsArray, ...values: unknown[]) => {
    const query = parts.reduce((text, part, index) => text + part + (index < values.length ? `$${index + 1}` : ''), '');
    return (await client.query(query, values)).rows;
  });
});

describe('presence personal owner from signed instance history', () => {
  const GUEST = 'did:imajin:presence-guest';
  const personalRequest = (body: unknown = INPUT, ownerDid = HUMAN) => request(body, { 'x-acting-as': ownerDid });
  async function instance(ownerDid = HUMAN, instanceId = randomUUID()) {
    const signed = await prepareInstanceEvent({
      eventId: randomUUID(), instanceId, ownerDid, actorDid: ownerDid, agentDid: BOT,
      handle: 'presence-bot', name: 'Presence Bot', template: 'example-org/fictional-jin@main:templates/sample-jin',
      target: 'owner-box', harness: 'openclaw', sequence: 0, previousEventId: null,
      at: new Date().toISOString(), context_id: instanceId, context_type: 'agent.instance',
    }, 'created');
    await database.insert(attestations).values(signed.row);
    return signed.event;
  }
  beforeEach(async () => {
    vi.stubEnv('AUTH_PRIVATE_KEY', generateKeypair().privateKey);
    _resetSealingCache();
    await database.update(identities).set({ subtype: 'presence' }).where(eq(identities.id, BOT));
    await database.insert(identities).values({ id: GUEST, scope: 'actor', subtype: 'human', publicKey: 'guest-public' });
    await database.insert(identityMembers).values({
      identityDid: HUMAN, memberDid: BOT, role: 'agent', allowedServices: ['infer'],
    });
  });
  afterEach(() => { _resetSealingCache(); });
  it('mints 201, approves and admits typed messages for the signed personal owner without a provision', async () => {
    await instance();
    expect(await database.select().from(agentProvisions)).toEqual([]);
    const response = await mint(personalRequest());
    expect(response.status).toBe(201);
    const { linkToken, url } = await response.json();
    expect(url).toBe(`https://kernel.test/auth/channel-link/${linkToken}`);
    expect((await database.select().from(channelLinkTokens))[0]).toMatchObject({ appDid: BOT, expectedOwnerDid: HUMAN });
    expect((await approve(personalRequest({ token: linkToken }))).status).toBe(201);
    const admitted = await speaker(personalRequest());
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toMatchObject({ did: HUMAN, admitted: true, reason: null, receiptId: expect.stringMatching(/^att_/) });
  });
  it('refuses a different personal owner despite their live infer assignment', async () => {
    await instance();
    await member(BOT, null, GUEST);
    expect((await mint(personalRequest(INPUT, GUEST))).status).toBe(403);
    expect(await database.select().from(channelLinkTokens)).toEqual([]);
  });
  it('does not substitute the signed-in personal owner for the verified acting org during approval', async () => {
    await instance();
    const { linkToken } = await (await mint(personalRequest())).json();
    h.session.mockResolvedValue({ identity: { id: HUMAN, scope: 'actor', subtype: 'human', actingAs: ORG } });
    expect((await approve(personalRequest({ token: linkToken }))).status).toBe(403);
    expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
    expect(await database.select().from(channelLinks)).toEqual([]);
  });
  it('also accepts a presence bot with an accepted personal provision', async () => {
    await database.insert(agentProvisions).values({
      id: randomUUID(), agentDid: BOT, servingDid: HUMAN, delegatorDid: HUMAN,
      handle: 'presence-bot', harness: 'openclaw', placement: 'local', status: 'booted', bindingStatus: 'accepted',
    });
    expect((await mint(personalRequest())).status).toBe(201);
  });
  it.each(['removed-assignment', 'excluded-service'])('requires live infer authority despite signed ownership: %s', async boundary => {
    await instance();
    await database.update(identityMembers)
      .set(boundary === 'removed-assignment' ? { removedAt: new Date() } : { allowedServices: [] })
      .where(eq(identityMembers.identityDid, HUMAN));
    expect((await mint(personalRequest())).status).toBe(403);
    expect(await database.select().from(channelLinkTokens)).toEqual([]);
  });
  it('rechecks signed instance retirement for approval and the next message', async () => {
    const event = await instance();
    const { linkToken } = await (await mint(personalRequest())).json();
    await link();
    expect((await speaker(personalRequest())).status).toBe(200);
    const { payload } = instanceEventProof(event).unsigned;
    const destroyed = await prepareInstanceEvent({
      ...payload, eventId: randomUUID(), previousEventId: payload.eventId, sequence: 1,
    }, 'destroyed');
    await database.insert(attestations).values(destroyed.row);
    expect((await speaker(personalRequest())).status).toBe(403);
    expect((await approve(personalRequest({ token: linkToken }))).status).toBe(403);
    expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
  });
  it('keeps org minting on its assignment lane without personal owner resolution', async () => {
    await instance();
    const response = await mint(request());
    expect(response.status).toBe(201);
    expect((await database.select().from(channelLinkTokens))[0].expectedOwnerDid).toBeNull();
    await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.identityDid, ORG));
    expect((await mint(request())).status).toBe(403);
  });
  it.each([
    { scope: 'business' }, { scope: 'community' }, { suspendedAt: new Date() },
    { subtype: 'human' }, { subtype: 'device' }, { subtype: null },
  ])('preserves bot eligibility boundaries %j', async patch => {
    await instance();
    await database.update(identities).set(patch).where(eq(identities.id, BOT));
    expect((await mint(personalRequest())).status).toBe(403);
    expect(await database.select().from(channelLinkTokens)).toEqual([]);
  });
  it.each([
    { scope: 'device' }, { suspendedAt: new Date() }, { subtype: 'presence' }, { subtype: 'agent' },
  ])('preserves personal human owner boundaries %j', async patch => {
    await instance();
    await database.update(identities).set(patch).where(eq(identities.id, HUMAN));
    expect((await mint(personalRequest())).status).toBe(403);
  });
  it.each(['missing', 'ambiguous', 'destroyed', 'tampered'] as const)('refuses %s instance ownership', async boundary => {
    if (boundary !== 'missing') {
      const event = await instance();
      if (boundary === 'ambiguous') await instance();
      if (boundary === 'destroyed') {
        const { payload } = instanceEventProof(event).unsigned;
        const destroyed = await prepareInstanceEvent({
          ...payload, eventId: randomUUID(), previousEventId: payload.eventId, sequence: 1,
        }, 'destroyed');
        await database.insert(attestations).values(destroyed.row);
      }
      if (boundary === 'tampered') await database.update(attestations)
        .set({ payload: { ...event.payload, ownerDid: GUEST } }).where(eq(attestations.contextId, event.payload.instanceId));
    }
    const response = await mint(personalRequest());
    expect(response.status).toBe(boundary === 'tampered' ? 503 : 403);
    expect(await database.select().from(channelLinkTokens)).toEqual([]);
  });
  it.each(['revoked', 'pending', 'other-owner', 'ambiguous'] as const)(
    'does not use instance history to bypass a %s provision', async boundary => {
      await instance();
      const provision = {
        id: randomUUID(), agentDid: BOT, servingDid: boundary === 'other-owner' ? GUEST : HUMAN, delegatorDid: HUMAN,
        handle: 'presence-bot', harness: 'openclaw', placement: 'local', status: 'booted',
        bindingStatus: boundary === 'pending' ? 'pending' : 'accepted',
        revokedAt: boundary === 'revoked' ? new Date() : null,
      };
      await database.insert(agentProvisions).values(provision);
      if (boundary === 'ambiguous') await database.insert(agentProvisions).values({ ...provision, id: randomUUID() });
      expect((await mint(personalRequest())).status).toBe(403);
      expect(await database.select().from(channelLinkTokens)).toEqual([]);
    },
  );
});

describe('owner-signed existing agent binding through the public route', () => {
  const humanKeys = generateKeypair();
  const bindingRequest = (body: unknown) => new Request('https://kernel.test/auth/api/agents/owner-binding', {
    method: 'POST', body: JSON.stringify(body),
  });
  function wish(ownerDid = HUMAN, action: OwnerBindingIntent['action'] = 'bind', overrides = {}) {
    const intent: OwnerBindingIntent = { action, agentDid: BOT, ownerDid, harness: 'openclaw' };
    const decidedAt = new Date().toISOString();
    return { action, agentDid: BOT, harness: 'openclaw', decidedAt, operatorSignature: {
      keyId: humanKeys.publicKey, alg: 'ed25519',
      sig: crypto.signSync(countersignedMessage({ contentHash: ownerBindingContent(intent), decision: 'approve', decidedAt }), humanKeys.privateKey),
    }, ...overrides };
  }
  async function bind(ownerDid = HUMAN, action: OwnerBindingIntent['action'] = 'bind') {
    return ownerBinding(bindingRequest(wish(ownerDid, action)));
  }
  async function organization() {
    h.session.mockResolvedValue({ identity: { id: HUMAN, scope: 'actor', subtype: 'human', actingAs: ORG, actingAsRole: 'owner' } });
    await database.update(identityMembers).set({ memberDid: ORG }).where(eq(identityMembers.identityDid, BOT));
    await database.insert(identityMembers).values({ identityDid: ORG, memberDid: HUMAN, role: 'owner', allowedServices: ['auth'] });
  }
  beforeEach(async () => {
    vi.stubEnv('AUTH_PRIVATE_KEY', generateKeypair().privateKey);
    _resetSealingCache();
    await database.update(identities).set({ publicKey: humanKeys.publicKey }).where(eq(identities.id, HUMAN));
    await database.insert(identityMembers).values([
      { identityDid: BOT, memberDid: HUMAN, role: 'owner' },
      { identityDid: HUMAN, memberDid: BOT, role: 'agent', allowedServices: ['infer'] },
    ]);
  });
  afterEach(() => { _resetSealingCache(); });
  it.each(['agent', 'presence'])('binds %s through signed genesis, enables approval, then revokes without deleting history', async subtype => {
    await database.update(identities).set({ subtype }).where(eq(identities.id, BOT));
    const personal = (body: unknown = INPUT) => request(body, { 'x-acting-as': HUMAN });
    expect((await mint(personal())).status).toBe(403);
    const response = await bind();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ agentDid: BOT, ownerDid: HUMAN, state: 'bound' });
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await resolveStoredAgentOwner(BOT)).toEqual({ ownerDid: HUMAN, employeeDid: null });
    expect(await database.select().from(agentProvisions)).toEqual([]);
    const [genesis] = await database.select().from(attestations);
    expect(genesis).toMatchObject({ type: 'instance.created', subjectDid: BOT, contextType: 'agent.instance',
      payload: { sequence: 0, previousEventId: null, ownerDid: HUMAN, actorDid: HUMAN,
        ownerBinding: { action: 'bind', operatorSignature: { keyId: humanKeys.publicKey } } } });
    expect(JSON.stringify(genesis)).not.toContain(humanKeys.privateKey);
    const minted = await mint(personal());
    expect(minted.status).toBe(201);
    const { linkToken, url } = await minted.json();
    expect(url).toContain(`/auth/channel-link/${linkToken}`);
    expect((await approve(personal({ token: linkToken }))).status).toBe(201);
    expect((await speaker(personal())).status).toBe(200);
    expect((await bind()).status).toBe(409);
    expect((await bind(HUMAN, 'revoke')).status).toBe(200);
    expect(await resolveStoredAgentOwner(BOT)).toBeNull();
    expect((await mint(personal())).status).toBe(403);
    expect((await speaker(personal())).status).toBe(403);
    expect((await bind()).status).toBe(409);
    expect((await bind(HUMAN, 'revoke')).status).toBe(409);
    const history = await database.select().from(attestations).where(eq(attestations.contextType, 'agent.instance'));
    expect(history.map(row => row.type).sort()).toEqual(['instance.created', 'instance.destroyed']);
    expect(history.find(row => row.type === 'instance.destroyed')?.payload).toMatchObject({
      sequence: 1, previousEventId: genesis.payload.eventId, ownerBinding: { action: 'revoke' },
    });
    expect((await database.select().from(identities).where(eq(identities.id, BOT)))[0].suspendedAt).toBeNull();
  });
  it('uses the acting organization as owner and retains the real signing human', async () => {
    await organization();
    const response = await bind(ORG);
    expect(response.status).toBe(200);
    const { instanceId } = await response.json();
    expect(await resolveStoredAgentOwner(BOT)).toEqual({ ownerDid: ORG, employeeDid: null });
    expect((await database.select().from(attestations))[0].payload).toMatchObject({ ownerDid: ORG, actorDid: HUMAN });
    expect(await listInstances(ORG)).toEqual([]);
    await expect(getInstance(ORG, instanceId)).rejects.toMatchObject({ status: 404 });
    await expect(transitionInstance(ORG, HUMAN, instanceId, 'started')).rejects.toMatchObject({ status: 404 });
    expect((await bind(ORG, 'revoke')).status).toBe(200);
  });
  it('does not fall back to personal ownership or a personal signature when acting as an org', async () => {
    await organization();
    expect((await bind()).status).toBe(403);
    expect(await database.select().from(attestations)).toEqual([]);
  });
  it.each(['admin', 'removed', 'excluded-service', 'suspended-org', 'missing'])('rechecks live org ownership: %s', async boundary => {
    await organization();
    if (boundary === 'admin') await database.update(identityMembers).set({ role: 'admin' }).where(eq(identityMembers.memberDid, HUMAN));
    if (boundary === 'removed') await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, HUMAN));
    if (boundary === 'excluded-service') await database.update(identityMembers).set({ allowedServices: [] }).where(eq(identityMembers.memberDid, HUMAN));
    if (boundary === 'missing') await database.update(identityMembers).set({ memberDid: OTHER_ORG }).where(eq(identityMembers.memberDid, HUMAN));
    if (boundary === 'suspended-org') await database.update(identities).set({ suspendedAt: new Date() }).where(eq(identities.id, ORG));
    expect((await bind(ORG)).status).toBe(403);
    expect(await database.select().from(attestations)).toEqual([]);
  });
  it.each(['missing', 'grant-only', 'admin', 'removed', 'other-owner', 'ambiguous', 'excluded-service'])('refuses target ownership boundary: %s', async boundary => {
    if (boundary === 'admin') await database.update(identityMembers).set({ role: 'admin' }).where(eq(identityMembers.identityDid, BOT));
    if (['missing', 'grant-only', 'other-owner'].includes(boundary)) await database.update(identityMembers).set({ memberDid: OTHER_ORG }).where(eq(identityMembers.identityDid, BOT));
    if (boundary === 'removed') await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.identityDid, BOT));
    if (boundary === 'excluded-service') await database.update(identityMembers).set({ allowedServices: [] }).where(eq(identityMembers.identityDid, BOT));
    if (boundary === 'ambiguous') await database.insert(identityMembers).values({ identityDid: BOT, memberDid: OTHER_ORG, role: 'owner' });
    if (boundary === 'grant-only') await database.insert(delegationGrants).values({
      id: randomUUID(), agentDid: BOT, delegatorDid: HUMAN, status: 'active', audience: { type: 'all' },
      issuedAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await bind()).status).toBe(403);
    expect(await database.select().from(attestations)).toEqual([]);
  });
  it.each([{ subtype: 'human' }, { subtype: 'device' }, { subtype: null }, { scope: 'business' }, { suspendedAt: new Date() }])(
    'rejects ineligible target %j', async patch => {
      await database.update(identities).set(patch).where(eq(identities.id, BOT));
      expect((await bind()).status).toBe(404);
    },
  );
  it.each([{ subtype: 'agent' }, { subtype: 'presence' }, { scope: 'business' }, { suspendedAt: new Date() }])(
    'rejects ineligible signing human %j', async patch => {
      await database.update(identities).set(patch).where(eq(identities.id, HUMAN));
      expect((await bind()).status).toBe(403);
    },
  );
  it.each(['unauthenticated', 'delegated', 'agent', 'org-member'])('rejects principal %s', async boundary => {
    h.session.mockResolvedValue(boundary === 'unauthenticated' ? { error: 'Unauthorized', status: 401 } : {
      identity: { id: HUMAN, scope: 'actor', subtype: boundary === 'agent' ? 'agent' : 'human',
        ...(boundary === 'delegated' ? { actingFor: ORG } : {}),
        ...(boundary === 'org-member' ? { actingAs: ORG, actingAsRole: 'member' } : {}) },
    });
    expect((await bind()).status).toBe(boundary === 'unauthenticated' ? 401 : 403);
  });
  it.each([
    null, [], { extra: true }, { action: 'replace' }, { agentDid: 'invalid' }, { agentDid: 42 },
    { agentDid: `did:imajin:${'a'.repeat(129)}` }, { harness: 'shell' }, { decidedAt: 'invalid' },
    { decidedAt: new Date(0).toISOString() }, { decidedAt: new Date(Date.now() + 120_000).toISOString() },
    { operatorSignature: undefined }, { operatorSignature: {} },
  ])('validates input before persistence: %j', async patch => {
    const body = patch === null || Array.isArray(patch) ? patch : wish(HUMAN, 'bind', patch);
    expect((await ownerBinding(bindingRequest(body))).status).toBe(400);
    expect(await database.select().from(attestations)).toEqual([]);
  });
  it('rejects malformed JSON and signatures over a changed target, harness, action or key', async () => {
    expect((await ownerBinding(new Request('https://kernel.test', { method: 'POST', body: '{' }))).status).toBe(400);
    for (const patch of [{ agentDid: OTHER_BOT }, { harness: 'nanoclaw' }, { action: 'revoke' }]) {
      if (patch.agentDid) await database.insert(identityMembers).values({ identityDid: OTHER_BOT, memberDid: HUMAN, role: 'owner' });
      expect((await ownerBinding(bindingRequest(wish(HUMAN, 'bind', patch)))).status).toBe(403);
    }
    const body = wish();
    body.operatorSignature.keyId = generateKeypair().publicKey;
    expect((await ownerBinding(bindingRequest(body))).status).toBe(403);
    expect(await database.select().from(attestations)).toEqual([]);
  });
  it.each(['accepted', 'pending', 'revoked'])('never overrides an existing %s provision', async status => {
    await database.insert(agentProvisions).values({ id: randomUUID(), agentDid: BOT, servingDid: HUMAN,
      delegatorDid: HUMAN, handle: 'existing', harness: 'openclaw', placement: 'local', status, bindingStatus: status });
    expect((await bind()).status).toBe(409);
    expect(await database.select().from(attestations)).toEqual([]);
  });
  it('serializes concurrent first-bind attempts and preserves one genesis', async () => {
    const results = await Promise.all([bind(), bind()]);
    expect(results.map(response => response.status).sort()).toEqual([200, 409]);
    expect(await database.select().from(attestations)).toHaveLength(1);
  });
  it('fails closed without node signing custody and never returns internal error text', async () => {
    vi.stubEnv('AUTH_PRIVATE_KEY', '');
    _resetSealingCache();
    const response = await bind();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Owner binding unavailable' });
    expect(await database.select().from(attestations)).toEqual([]);
  });
  it('reports absent revocation and retains committed history when bus delivery fails', async () => {
    expect((await bind(HUMAN, 'revoke')).status).toBe(404);
    h.publish.mockRejectedValue(new Error('unavailable'));
    expect((await bind()).status).toBe(200);
    expect(await resolveStoredAgentOwner(BOT)).toMatchObject({ ownerDid: HUMAN });
  });
});

afterAll(async () => { await client.close(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
beforeEach(async () => {
  await client.exec('TRUNCATE auth.identities, auth.identity_members, auth.delegation_grants, auth.channel_links, auth.channel_link_tokens, auth.agent_provisions, auth.attestations, registry.apps');
  vi.clearAllMocks();
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('AUTH_PRIVATE_KEY', '');
  vi.stubEnv('AUTH_SERVICE_URL', 'https://kernel.test/auth');
  h.publish.mockResolvedValue(undefined);
  h.session.mockResolvedValue({ identity: { id: HUMAN, scope: 'actor', subtype: 'human' } });
  h.effective.mockResolvedValue({ sessionDid: HUMAN, effectiveDid: HUMAN });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe('https://kernel.test/auth/api/apps/token/verify');
    return verifyToken(new NextRequest(url, init));
  }));
  await database.insert(identities).values([
    { id: BOT, scope: 'actor', subtype: 'agent', publicKey: 'bot-public', name: 'Artifact Bot' },
    { id: OTHER_BOT, scope: 'actor', subtype: 'agent', publicKey: 'other-bot-public' },
    { id: ORG, scope: 'business', publicKey: 'org-public', name: 'Artifact' },
    { id: OTHER_ORG, scope: 'business', publicKey: 'other-org-public' },
    { id: HUMAN, scope: 'actor', subtype: 'human', publicKey: 'human-public' },
  ]);
  await database.insert(identityMembers).values({
    identityDid: ORG, memberDid: BOT, role: 'agent', allowedServices: ['infer'],
  });
  credential = await token();
});

function token(overrides: Partial<Parameters<typeof createAppToken>[0]> = {}) {
  return createAppToken({ sub: BOT, azp: BOT, scope: 'infer:completions', attestationId: randomUUID(), ...overrides });
}
function request(body: unknown = INPUT, headers: Record<string, string> = {}) {
  return new NextRequest('https://kernel.test/auth/api/channel-link/speaker', {
    method: 'POST', headers: { authorization: `Bearer ${credential}`, 'x-acting-as': ORG, ...headers },
    body: JSON.stringify(body),
  });
}
async function member(did = HUMAN, removedAt: Date | null = null, org = ORG) {
  await database.insert(identityMembers).values({ identityDid: org, memberDid: did, role: 'member', removedAt });
}
async function link(appDid = BOT, did = HUMAN, status = 'active', channel = INPUT.channel, channelUid = INPUT.channelUid) {
  await database.insert(channelLinks).values({ id: randomUUID(), ...INPUT, channel, channelUid, appDid, did, status, scopes: ['channel:speaker'] });
}
async function result(expected: { did: string | null; admitted: boolean; reason: string | null }) {
  const response = await speaker(request());
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  const body = await response.json();
  expect(body).toEqual({ ...expected, receiptId: expected.admitted ? expect.stringMatching(/^att_/) : null });
  if (body.receiptId) {
    const [receipt] = await database.select().from(attestations).where(eq(attestations.id, body.receiptId));
    expect(receipt).toMatchObject({
      type: 'inference.channel-speaker', subjectDid: expected.did, contextId: BOT,
      payload: { botDid: BOT, orgDid: ORG, ...INPUT }, attestationStatus: null,
    });
  }
}

describe('speaker admission and fresh bot-scoped SQL', () => {
  it('returns exactly the linked member result without roles or other member data', async () => {
    await link();
    await member();
    await member(OTHER_ORG);
    await result({ did: HUMAN, admitted: true, reason: null });
    expect(h.publish).not.toHaveBeenCalled();
  });
  it.each(['missing', 'revoked', 'other-bot', 'app', 'wrong-channel', 'wrong-uid'])(
    'returns unknown_sender for %s links', async boundary => {
      if (boundary === 'revoked') await link(BOT, HUMAN, 'revoked');
      if (boundary === 'other-bot') await link(OTHER_BOT);
      if (boundary === 'app') await link(APP);
      if (boundary === 'wrong-channel') await link(BOT, HUMAN, 'active', 'signal');
      if (boundary === 'wrong-uid') await link(BOT, HUMAN, 'active', 'telegram', 'another-uid');
      await member();
      await result({ did: null, admitted: false, reason: 'unknown_sender' });
    },
  );
  it('does not treat another org membership or an assignment grant as sender admission', async () => {
    await link();
    await member(HUMAN, null, OTHER_ORG);
    await database.insert(delegationGrants).values({
      id: randomUUID(), agentDid: HUMAN, delegatorDid: ORG, audience: { type: 'all' },
      issuedAt: new Date(), expiresAt: new Date(Date.now() + 60_000), status: 'active',
    });
    await result({ did: HUMAN, admitted: false, reason: 'not_member' });
  });
  it('prefers an active row over removed history without consulting sender roles or services', async () => {
    await link();
    await member(HUMAN, new Date());
    await result({ did: HUMAN, admitted: false, reason: 'removed' });
    await database.insert(identityMembers).values({
      identityDid: ORG, memberDid: HUMAN, role: 'member', allowedServices: [],
    });
    await result({ did: HUMAN, admitted: true, reason: null });
  });
  it.each(['presence', 'agent'])('refuses %s senders with or without a membership', async subtype => {
    await link();
    await database.update(identities).set({ subtype }).where(eq(identities.id, HUMAN));
    const expected = { did: HUMAN, admitted: false, reason: `${subtype}_refused` };
    await result(expected);
    await member();
    await result(expected);
  });
  it('observes membership removal and unlink on the very next call', async () => {
    await link();
    await member();
    await result({ did: HUMAN, admitted: true, reason: null });
    await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, HUMAN));
    await result({ did: HUMAN, admitted: false, reason: 'removed' });
    await database.update(channelLinks).set({ status: 'revoked', revokedAt: new Date() });
    await result({ did: null, admitted: false, reason: 'unknown_sender' });
  });
  it('separates two bots even when the channel and uid are identical', async () => {
    await link(OTHER_BOT, OTHER_ORG);
    await link();
    await member();
    await result({ did: HUMAN, admitted: true, reason: null });
    credential = await token({ sub: OTHER_BOT, azp: OTHER_BOT });
    await database.insert(identityMembers).values({ identityDid: ORG, memberDid: OTHER_BOT, role: 'agent' });
    await result({ did: OTHER_ORG, admitted: false, reason: 'not_member' });
  });
});

describe.each([['speaker', speaker], ['mint', mint]] as const)('%s caller boundaries', (_name, route) => {
  it.each(['unassigned', 'removed', 'wrong-role', 'excluded-service', 'empty-services', 'suspended-bot', 'suspended-org'])(
    'refuses %s on every call', async boundary => {
      if (boundary === 'unassigned') await database.update(identityMembers).set({ identityDid: OTHER_ORG });
      if (boundary === 'removed') await database.update(identityMembers).set({ removedAt: new Date() });
      if (boundary === 'wrong-role') await database.update(identityMembers).set({ role: 'member' });
      if (boundary === 'excluded-service') await database.update(identityMembers).set({ allowedServices: ['warp'] });
      if (boundary === 'empty-services') await database.update(identityMembers).set({ allowedServices: [] });
      if (boundary.startsWith('suspended-')) await database.update(identities).set({ suspendedAt: new Date() })
        .where(eq(identities.id, boundary === 'suspended-bot' ? BOT : ORG));
      const response = await route(request());
      expect(response.status).toBe(403);
      expect(Object.keys(await response.json())).toEqual(['error']);
      expect(await database.select().from(channelLinkTokens)).toEqual([]);
    },
  );
  it.each(['human', 'device', null])('does not let subtype %s borrow an assignment', async subtype => {
    await database.update(identities).set({ subtype }).where(eq(identities.id, BOT));
    expect((await route(request())).status).toBe(403);
  });
  it.each(['missing-org', 'self', 'personal-target', 'unknown-org', 'acting-for'])('refuses %s selectors', async boundary => {
    const req = request();
    if (boundary === 'missing-org') req.headers.delete('x-acting-as');
    if (boundary === 'self') req.headers.set('x-acting-as', BOT);
    if (boundary === 'personal-target') req.headers.set('x-acting-as', HUMAN);
    if (boundary === 'unknown-org') req.headers.set('x-acting-as', 'did:imajin:missing');
    if (boundary === 'acting-for') req.headers.set('x-acting-for', HUMAN);
    expect((await route(req)).status).toBe(403);
  });
  it.each(['borrowed-human', 'org-subject', 'other-app', 'service', 'scope', 'audience', 'bound-acting-for'])(
    'refuses a valid JWT with %s', async boundary => {
      const overrides: Partial<Parameters<typeof createAppToken>[0]> = {};
      if (boundary === 'borrowed-human') overrides.sub = HUMAN;
      if (boundary === 'org-subject') overrides.sub = ORG;
      if (boundary === 'other-app') overrides.azp = APP;
      if (boundary === 'scope') overrides.scope = 'media:read';
      if (boundary === 'audience') overrides.aud = 'other-audience';
      if (boundary === 'bound-acting-for') overrides.actingFor = ORG;
      credential = boundary === 'service'
        ? await createAppServiceToken({ azp: BOT, scope: 'infer:completions' }) : await token(overrides);
      expect((await route(request())).status).toBe(403);
    },
  );
  it.each(['missing', 'tampered', 'session', 'malformed-header'])('rejects %s credentials without session fallback', async boundary => {
    const req = request();
    if (boundary === 'missing') req.headers.delete('authorization');
    if (boundary === 'tampered') req.headers.set('authorization', `Bearer ${credential.split('.').slice(0, 2).join('.')}.${Buffer.alloc(64).toString('base64url')}`);
    if (boundary === 'session') req.headers.set('authorization', `Bearer ${await createSessionToken({ sub: BOT, scope: 'actor', tier: 'soft' })}`);
    if (boundary === 'malformed-header') {
      req.headers.set('authorization', 'Basic invalid');
      req.headers.set('x-api-key', credential);
    }
    expect((await route(req)).status).toBe(401);
    expect(h.session).not.toHaveBeenCalled();
  });
  it('refuses an unknown bot identity even with a matching assignment row', async () => {
    credential = await token({ sub: 'did:imajin:missing', azp: 'did:imajin:missing' });
    await database.insert(identityMembers).values({ identityDid: ORG, memberDid: 'did:imajin:missing', role: 'agent' });
    expect((await route(request())).status).toBe(403);
  });
  it('rejects expired JWTs at the real verifier', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect((await route(request())).status).toBe(401);
  });
  it('never falls back from an invalid bearer to x-api-key', async () => {
    const req = request();
    req.headers.set('authorization', 'Bearer invalid');
    req.headers.set('x-api-key', credential);
    expect((await route(req)).status).toBe(401);
  });
  it('supports x-api-key only when Authorization is absent', async () => {
    const req = request();
    req.headers.delete('authorization');
    req.headers.set('x-api-key', credential);
    expect((await route(req)).status).toBe(_name === 'mint' ? 201 : 200);
  });
  it('uses assignment rather than subtype as authority for a presence caller', async () => {
    await database.update(identities).set({ subtype: 'presence' }).where(eq(identities.id, BOT));
    expect((await route(request())).ok).toBe(true);
    await database.update(identityMembers).set({ removedAt: new Date() });
    expect((await route(request())).status).toBe(403);
  });
  it('uses the canonical live delegation assignment and respects explicit service restrictions', async () => {
    await database.update(identityMembers).set({ identityDid: OTHER_ORG });
    await database.insert(delegationGrants).values({
      id: 'assignment', agentDid: BOT, delegatorDid: ORG, audience: { type: 'dids', values: [ORG] },
      issuedAt: new Date(), expiresAt: new Date(Date.now() + 60_000), status: 'active',
    });
    expect((await route(request())).ok).toBe(true);
    await database.insert(identityMembers).values({ identityDid: ORG, memberDid: BOT, role: 'agent', allowedServices: [] });
    expect((await route(request())).status).toBe(403);
  });
  it.each([null, [], 'text', {}, { ...INPUT, channel: 'email' }, { ...INPUT, channel: 1 },
    { ...INPUT, channelUid: '' }, { ...INPUT, channelUid: '  ' }, { ...INPUT, channelUid: 42 },
    { ...INPUT, appDid: OTHER_BOT }, { ...INPUT, actingFor: HUMAN }])('rejects invalid body %j', async body => {
    expect((await route(request(body))).status).toBe(400);
    expect(await database.select().from(channelLinkTokens)).toEqual([]);
  });
  it('rejects malformed JSON and trims a valid uid', async () => {
    const malformed = new NextRequest(request().url, { method: 'POST', headers: request().headers, body: '{' });
    expect((await route(malformed)).status).toBe(400);
    expect((await route(request({ ...INPUT, channelUid: ' sender-uid ' }))).ok).toBe(true);
  });
  it('redacts unexpected store failures', async () => {
    const select = vi.spyOn(database, 'select').mockImplementationOnce(() => { throw new Error('private-store-diagnostic'); });
    const response = await route(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Channel link unavailable' });
    select.mockRestore();
  });
});

describe('mint, existing human consent, then resolve/admit', () => {
  it('retains the org form server-error redirect and leaves consent unconsumed', async () => {
    const { linkToken } = await (await mint(request())).json();
    const insert = vi.spyOn(database, 'insert').mockImplementationOnce(() => { throw new Error('synthetic store failure'); });
    const response = await approveForm(new NextRequest(request().url, {
      method: 'POST', body: new URLSearchParams({ token: linkToken, returnTo: '/auth/settings' }),
    }));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://kernel.test/auth/settings?error=server+error');
    expect(await database.select().from(channelLinks)).toEqual([]);
    expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
    insert.mockRestore();
  });
  it.each(['json', 'form'])('round-trips via %s approval without app registration', async transport => {
    await member();
    await result({ did: null, admitted: false, reason: 'unknown_sender' });
    const response = await mint(request());
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.url).toBe(`https://kernel.test/auth/channel-link/${body.linkToken}`);
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
    const [stored] = await database.select().from(channelLinkTokens);
    expect(stored.appDid).toBe(BOT);
    expect(stored.requestedScopes).toEqual(['channel:speaker']);
    const page = await Page({ params: Promise.resolve({ token: body.linkToken }), searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(page);
    expect(html).toContain('Artifact Bot');
    expect(html).toContain('check your org membership');
    expect(html).not.toContain('act on your behalf');
    expect(html).not.toContain('name="bindAs"');
    if (transport === 'json') {
      expect((await approve(request({ token: body.linkToken }))).status).toBe(201);
    } else {
      const form = new URLSearchParams({ token: body.linkToken, returnTo: '/auth/settings' });
      expect((await approveForm(new NextRequest(request().url, { method: 'POST', body: form }))).status).toBe(307);
    }
    expect(h.publish).toHaveBeenCalledWith('channel.link.created', expect.objectContaining({ issuer: HUMAN, subject: BOT }));
    expect((await database.select().from(channelLinkTokens))[0].consumedBy).toBe(HUMAN);
    await result({ did: HUMAN, admitted: true, reason: null });
    expect((await approve(request({ token: body.linkToken }))).status).toBe(400);
  });
  it('redacts token insert failures without logging the token or uid', async () => {
    const insert = vi.spyOn(database, 'insert').mockImplementationOnce(() => { throw new Error('private-store-diagnostic'); });
    const response = await mint(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'Channel link unavailable' });
    expect(h.log).not.toHaveBeenCalled();
    insert.mockRestore();
  });
  it('falls back to the bot DID rather than a personal session label', async () => {
    const { linkToken } = await (await mint(request())).json();
    await database.update(identities).set({ name: null, handle: null }).where(eq(identities.id, BOT));
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ token: linkToken }), searchParams: Promise.resolve({}) }));
    expect(html).toContain(BOT);
    expect(html).not.toContain(HUMAN);
  });
  it('keeps the registry app label first and falls back to bot handle when unnamed', async () => {
    const { linkToken } = await (await mint(request())).json();
    await database.update(identities).set({ name: null, handle: 'artifact-bot' }).where(eq(identities.id, BOT));
    const props = { params: Promise.resolve({ token: linkToken }), searchParams: Promise.resolve({}) };
    expect(renderToStaticMarkup(await Page(props))).toContain('artifact-bot');
    await database.insert(registryApps).values({ appDid: BOT, name: 'Registry Bot', slug: 'bot', publicKey: 'app-public', ownerDid: ORG });
    expect(renderToStaticMarkup(await Page(props))).toContain('Registry Bot');
  });
  it('rejects expired consent challenges', async () => {
    const { linkToken } = await (await mint(request())).json();
    await database.update(channelLinkTokens).set({ expiresAt: new Date(0) });
    expect((await approve(request({ token: linkToken }))).status).toBe(400);
    expect(renderToStaticMarkup(await Page({ params: Promise.resolve({ token: linkToken }), searchParams: Promise.resolve({}) }))).toContain('Link unavailable');
    await result({ did: null, admitted: false, reason: 'unknown_sender' });
  });
});

describe.each(['json', 'form', 'form-json'] as const)('%s approval binds as explicitly selected', transport => {
  beforeEach(() => {
    // These are verified requireAuth contexts; raw selectors never reach the policy directly.
    h.session.mockImplementation(async (req: Request) => ({
      identity: { id: HUMAN, scope: 'actor', subtype: 'human', actingAs: req.headers.get('x-acting-as') ?? undefined },
    }));
  });
  async function submit(linkToken: string, bindAs?: unknown, actingAs?: string) {
    const headers = new Headers(actingAs ? { 'x-acting-as': actingAs } : {});
    const fields = { token: linkToken, returnTo: '/auth/settings?approved=1', ...(bindAs === undefined ? {} : { bindAs }) };
    const route = transport === 'json' ? approve : approveForm;
    let body: string | URLSearchParams;
    if (transport === 'form') {
      body = new URLSearchParams(Object.entries(fields).map(([key, value]) => [key, String(value)]));
    } else {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(fields);
    }
    return route(new NextRequest(`https://kernel.test/auth/api/channel-link/${transport === 'json' ? 'approve' : 'approve-redirect'}`, {
      method: 'POST', headers, body,
    }));
  }
  async function assertUnchanged(linkToken: string) {
    expect(await database.select().from(channelLinks)).toEqual([]);
    const [challenge] = await database.select().from(channelLinkTokens).where(eq(channelLinkTokens.token, linkToken));
    expect(challenge.consumedAt).toBeNull();
    expect(challenge.consumedBy).toBeNull();
    expect(h.publish).not.toHaveBeenCalled();
  }
  it.each([undefined, 'self'])('binds the user for bindAs=%s under x-acting-as on app and agent tokens', async bindAs => {
    for (const appDid of [APP, BOT]) {
      const linkToken = randomUUID();
      await database.insert(channelLinkTokens).values({
        id: randomUUID(), token: linkToken, ...INPUT, channelUid: appDid, appDid,
        requestedScopes: ['channel:speaker'], expiresAt: new Date(Date.now() + 60_000),
      });
      const response = await submit(linkToken, bindAs, ORG);
      expect(response.status).toBe(transport === 'json' ? 201 : 307);
      const [binding] = await database.select().from(channelLinks).where(eq(channelLinks.appDid, appDid));
      expect(binding.did).toBe(HUMAN);
      const [challenge] = await database.select().from(channelLinkTokens).where(eq(channelLinkTokens.token, linkToken));
      expect(challenge.consumedBy).toBe(HUMAN);
      expect(h.publish).toHaveBeenCalledWith('channel.link.created', expect.objectContaining({ issuer: HUMAN, subject: appDid }));
    }
  });
  it('keeps the human speaker and follows human membership after default approval in org context', async () => {
    const { linkToken } = await (await mint(request())).json();
    expect((await submit(linkToken, undefined, ORG)).status).toBe(transport === 'json' ? 201 : 307);
    await result({ did: HUMAN, admitted: false, reason: 'not_member' });
    await member();
    await result({ did: HUMAN, admitted: true, reason: null });
    await database.update(identityMembers).set({ removedAt: new Date() }).where(eq(identityMembers.memberDid, HUMAN));
    await result({ did: HUMAN, admitted: false, reason: 'removed' });
  });
  it('binds the org only with explicit bindAs=org under verified org context', async () => {
    const { linkToken } = await (await mint(request())).json();
    expect((await submit(linkToken, 'org', ORG)).status).toBe(transport === 'json' ? 201 : 307);
    const [binding] = await database.select().from(channelLinks);
    expect(binding.did).toBe(ORG);
    const [challenge] = await database.select().from(channelLinkTokens);
    expect(challenge.consumedBy).toBe(ORG);
    expect(h.publish).toHaveBeenCalledWith('channel.link.created', expect.objectContaining({ issuer: ORG, subject: BOT }));
  });
  it('refuses org binding without acting-as and leaves the challenge unconsumed', async () => {
    const { linkToken } = await (await mint(request())).json();
    const response = await submit(linkToken, 'org');
    if (transport === 'json') {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'bindAs=org requires acting as an org' });
    } else {
      expect(response.status).toBe(307);
      const location = new URL(response.headers.get('location')!);
      expect(location.searchParams.get('error')).toBe('bindAs=org requires acting as an org');
      expect(location.searchParams.get('approved')).toBe('1');
    }
    await assertUnchanged(linkToken);
  });
  it.each(['', 'ORG', 'human'])('rejects invalid bindAs=%s without a write or consumption', async bindAs => {
    const { linkToken } = await (await mint(request())).json();
    const response = await submit(linkToken, bindAs, ORG);
    if (transport === 'json') {
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid bindAs' });
    } else {
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toContain('error=invalid+bindAs');
    }
    await assertUnchanged(linkToken);
  });
  it('does not bypass existing authentication or acting-as validation', async () => {
    const { linkToken } = await (await mint(request())).json();
    h.session.mockResolvedValue({ error: 'Not authorized to act as this group', status: 403 });
    const response = await submit(linkToken, 'org', ORG);
    expect(response.status).toBe(transport === 'json' ? 403 : 307);
    if (transport !== 'json') expect(response.headers.get('location')).toContain('/auth/login?next=');
    await assertUnchanged(linkToken);
  });
});

describe('unchanged app-auth contract and service documentation', () => {
  it('validates all documented channel-link operations as OpenAPI 3.1', async () => {
    const spec = parseDocument(readFileSync('apps/kernel/api-spec/auth.yaml', 'utf8')).toJS();
    const paths = Object.fromEntries(Object.entries(spec.paths).filter(([path]) => path.startsWith('/api/channel-link')));
    await expect(SwaggerParser.validate({
      openapi: spec.openapi, info: spec.info, paths,
      components: { securitySchemes: spec.components.securitySchemes },
    })).resolves.toBeDefined();
  });
  it('retains app-auth mint defaults and resolve response, validation, isolation and unlink behavior', async () => {
    credential = await createAppServiceToken({ azp: APP, scope: '' });
    const req = request();
    req.headers.delete('x-acting-as');
    const minted = await appMint(req);
    expect(minted.status).toBe(201);
    const { linkToken } = await minted.json();
    expect((await database.select().from(channelLinkTokens))[0]).toMatchObject({
      appDid: APP, requestedScopes: ['availability:read', 'availability:write'],
    });
    await approve(request({ token: linkToken }));
    const resolve = (query = '?channel=telegram&channelUid=sender-uid') => appResolve(new Request(
      `https://kernel.test/auth/api/channel-link/resolve${query}`, { headers: { authorization: `Bearer ${credential}` } },
    ));
    const response = await resolve();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ did: HUMAN, scopes: ['availability:read', 'availability:write'] });
    expect((await resolve('')).status).toBe(400);
    credential = await createAppServiceToken({ azp: OTHER_BOT, scope: '' });
    expect((await resolve()).status).toBe(404);
    credential = await createAppServiceToken({ azp: APP, scope: '' });
    await database.update(channelLinks).set({ status: 'revoked', revokedAt: new Date() });
    expect(await (await resolve()).json()).toEqual({ error: 'No active channel link found' });
    expect((await appResolve(new Request('https://kernel.test/auth/api/channel-link/resolve'))).status).toBe(401);
  });
  it('documents request/auth/reasons and failures for both new routes and the existing resolve', () => {
    const spec = parseDocument(readFileSync('apps/kernel/api-spec/auth.yaml', 'utf8'));
    expect(spec.errors).toEqual([]);
    const paths = spec.toJS().paths;
    for (const path of ['/api/channel-link/speaker', '/api/channel-link/agent']) {
      const operation = paths[path].post;
      expect(operation.security).toEqual([{ orgBotAuth: [] }]);
      expect(operation.requestBody.content['application/json'].schema.additionalProperties).toBe(false);
      expect(operation.responses['403']).toBeDefined();
    }
    expect(paths['/api/channel-link/speaker'].post.responses['200'].content['application/json'].schema.properties.reason.enum)
      .toEqual([null, 'not_member', 'removed', 'unknown_sender', 'presence_refused', 'agent_refused', 'not_owner']);
    expect(paths['/api/channel-link/resolve'].get.responses['200'].content['application/json'].schema.required)
      .toEqual(['did', 'scopes']);
    const approval = paths['/api/channel-link/approve'].post;
    expect(approval.requestBody.content['application/json'].schema.properties.bindAs).toMatchObject({
      enum: ['self', 'org'], default: 'self',
    });
    expect(approval.responses['400']).toBeDefined();
    expect(approval.responses['403']).toBeDefined();
    const redirect = paths['/api/channel-link/approve-redirect'].post;
    expect(redirect.requestBody.content['application/x-www-form-urlencoded'].schema.properties.bindAs.default).toBe('self');
    expect(redirect.responses['307'].description).toContain('400/403');
  });
});

describe('personal-owner channel admission', () => {
  const GUEST = 'did:imajin:guest';
  const personalRequest = (body: unknown = INPUT) => request(body, { 'x-acting-as': HUMAN });
  beforeEach(async () => {
    await database.insert(identities).values({ id: GUEST, scope: 'actor', subtype: 'human', publicKey: 'guest-public' });
    await database.insert(agentProvisions).values({
      id: 'personal-provision', agentDid: BOT, servingDid: HUMAN, delegatorDid: HUMAN,
      handle: 'personal-bot', harness: 'openclaw', placement: 'local', status: 'booted', bindingStatus: 'accepted',
    });
    await database.insert(identityMembers).values({
      identityDid: HUMAN, memberDid: BOT, role: 'agent', allowedServices: ['infer'],
    });
  });
  async function mintOwner() {
    const response = await mint(personalRequest());
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    return response.json() as Promise<{ linkToken: string; url: string; expiresAt: string }>;
  }
  async function check(expected: object, status = 200) {
    const response = await speaker(personalRequest());
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body).toMatchObject(expected);
    return body;
  }
  async function submit(transport: string, linkToken: string, extra: object = {}) {
    if (transport === 'json') return approve(personalRequest({ token: linkToken, ...extra }));
    return approveForm(new NextRequest(request().url, {
      method: 'POST', body: new URLSearchParams({ token: linkToken, returnTo: `/auth/channel-link/${linkToken}?approved=1`, ...extra }),
    }));
  }
  describe.each([
    { name: 'Caddy with APP_URL', appUrl: 'https://public.test/node', baseUrl: 'https://other.test', forwarded: true, origin: 'https://public.test' },
    { name: 'Caddy with NEXT_PUBLIC_BASE_URL', appUrl: '', baseUrl: 'https://public.test', forwarded: true, origin: 'https://public.test' },
    { name: 'trusted config overrides forwarded host', appUrl: 'https://configured.test', baseUrl: '', forwarded: true, origin: 'https://configured.test' },
    { name: 'configured origin without proxy headers', appUrl: 'https://public.test', baseUrl: '', forwarded: false, origin: 'https://public.test' },
    { name: 'direct local development', appUrl: '', baseUrl: '', forwarded: false, origin: 'http://localhost:3000' },
  ])('$name approval redirects', ({ appUrl, baseUrl, forwarded, origin }) => {
    beforeEach(() => {
      vi.stubEnv('APP_URL', appUrl);
      vi.stubEnv('NEXT_PUBLIC_BASE_URL', baseUrl);
    });
    const scenarios: {
      branch: string; org?: boolean; personal?: boolean; unauthenticated?: boolean; bindAs?: string;
      missing?: boolean; expired?: boolean; refused?: boolean; storeFailure?: 'personal' | 'org'; error?: string;
    }[] = [
      { branch: 'personal-success', personal: true },
      { branch: 'org-success', org: true, bindAs: 'org' },
      { branch: 'unauthenticated', unauthenticated: true },
      { branch: 'invalid-binding', bindAs: 'invalid', error: 'invalid bindAs' },
      { branch: 'org-binding-refused', bindAs: 'org', error: 'bindAs=org requires acting as an org' },
      { branch: 'missing-token', missing: true, error: 'missing token' },
      { branch: 'expired-token', expired: true, error: 'link expired or used' },
      { branch: 'personal-refused', personal: true, refused: true, error: 'Approve as the personal owner of this bot' },
      { branch: 'personal-store-error', personal: true, storeFailure: 'personal', error: 'Channel link unavailable' },
      { branch: 'org-store-error', org: true, bindAs: 'org', storeFailure: 'org', error: 'server error' },
    ];
    async function expectRedirect(response: Response, linkToken: string, scenario: typeof scenarios[number]) {
      const { personal, unauthenticated, error } = scenario;
      const path = personal ? `/auth/channel-link/${linkToken}` : '/auth/settings';
      const expected = new URL(unauthenticated ? '/auth/login?next=/auth/settings' : path, origin);
      if (error) expected.searchParams.set('error', error);
      else if (personal) expected.searchParams.set('approved', '1');
      expect(response.status).toBe(personal ? 303 : 307);
      expect(response.headers.get('location')).toBe(expected.href);
      if (personal) expect(response.headers.get('cache-control')).toBe('private, no-store');
      if (error) expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
      if (!error && !unauthenticated) {
        expect((await database.select().from(channelLinks))[0].did).toBe(scenario.org ? ORG : HUMAN);
      }
    }
    it.each(scenarios)('keeps $branch on the public origin', async scenario => {
      const { org, unauthenticated, bindAs, missing, expired, refused, storeFailure } = scenario;
      const { linkToken } = await mintOwner();
      const fields: Record<string, string> = { token: linkToken, returnTo: '/auth/settings' };
      if (org) await database.update(channelLinkTokens).set({ expectedOwnerDid: null });
      if (org || refused) {
        h.session.mockResolvedValue({ identity: { id: HUMAN, scope: 'actor', subtype: 'human', actingAs: ORG } });
      }
      if (unauthenticated) h.session.mockResolvedValue({ error: 'Unauthorized', status: 401 });
      if (bindAs) fields.bindAs = bindAs;
      if (missing) delete fields.token;
      if (expired) await database.update(channelLinkTokens).set({ expiresAt: new Date(0) });
      const transactionFailure = storeFailure === 'personal'
        ? vi.spyOn(database, 'transaction').mockRejectedValueOnce(new Error('synthetic store failure')) : undefined;
      const insertFailure = storeFailure === 'org'
        ? vi.spyOn(database, 'insert').mockImplementationOnce(() => { throw new Error('synthetic store failure'); }) : undefined;
      try {
        const response = await approveForm(new NextRequest('http://localhost:3000/auth/api/channel-link/approve-redirect', {
          method: 'POST', body: new URLSearchParams(fields),
          headers: forwarded ? { 'x-forwarded-host': 'public.test', 'x-forwarded-proto': 'https' } : {},
        }));
        await expectRedirect(response, linkToken, scenario);
      } finally {
        transactionFailure?.mockRestore();
        insertFailure?.mockRestore();
      }
    });
  });
  describe.each(['json', 'form'])('%s same-origin return paths', transport => {
    it.each(['https://external.test/path', '//external.test/path', '/\\external.test/path',
      '/\t/external.test', '/auth/\nsettings', 'auth/settings', ''])('rejects returnTo=%j', async returnTo => {
      vi.stubEnv('APP_URL', 'https://public.test');
      const { linkToken } = await mintOwner();
      await database.update(channelLinkTokens).set({ expectedOwnerDid: null });
      for (const token of ['', linkToken]) {
        const fields = { token, returnTo };
        const response = await approveForm(new NextRequest('http://localhost:3000/auth/api/channel-link/approve-redirect', {
          method: 'POST',
          headers: { 'x-forwarded-host': 'public.test', 'x-forwarded-proto': 'https',
            ...(transport === 'json' ? { 'content-type': 'application/json' } : {}) },
          body: transport === 'json' ? JSON.stringify(fields) : new URLSearchParams(fields),
        }));
        expect(response.status).toBe(307);
        expect(response.headers.get('location')).toBe(`https://public.test/auth/settings${token ? '' : '?error=missing+token'}`);
      }
    });
  });
  it.each(['json', 'form'])('mints in the own bot namespace and admits only after %s human approval', async transport => {
    await check({ did: null, admitted: false, reason: 'unknown_sender' });
    const { linkToken, url } = await mintOwner();
    expect(url).toBe(`https://kernel.test/auth/channel-link/${linkToken}`);
    const [challenge] = await database.select().from(channelLinkTokens);
    expect(challenge).toMatchObject({ appDid: BOT, expectedOwnerDid: HUMAN, requestedScopes: ['channel:speaker'] });
    const props = { params: Promise.resolve({ token: linkToken }), searchParams: Promise.resolve({}) };
    const html = renderToStaticMarkup(await Page(props));
    expect(html).toContain('personal bot');
    expect(html).not.toContain('check your org membership');
    expect(html).not.toContain(INPUT.channelUid);
    expect((await submit(transport, linkToken)).status).toBe(transport === 'json' ? 201 : 303);
    expect((await database.select().from(channelLinkTokens))[0].consumedBy).toBe(HUMAN);
    const body = await check({ did: HUMAN, admitted: true, reason: null, receiptId: expect.stringMatching(/^att_/) });
    const [receipt] = await database.select().from(attestations).where(eq(attestations.id, body.receiptId));
    expect(receipt.payload).toMatchObject({ botDid: BOT, orgDid: HUMAN });
    expect(await resolveTurnSpeaker(body.receiptId, { actorDid: BOT, actingAs: HUMAN }))
      .toEqual({ speakerDid: HUMAN, speakerReferenceId: body.receiptId });
    const proofs = await database.select().from(attestations).where(eq(attestations.contextId, challenge.id));
    expect(proofs.map(proof => proof.type).sort()).toEqual(['channel.link.created', 'channel.link.requested']);
    expect(JSON.stringify(proofs)).not.toContain(linkToken);
    expect(JSON.stringify(proofs)).not.toContain(INPUT.channelUid);
    expect((await approve(personalRequest({ token: linkToken }))).status).toBe(400);
    await database.update(channelLinks).set({ status: 'revoked', revokedAt: new Date() });
    await check({ did: null, admitted: false, reason: 'unknown_sender' });
    expect(await resolveTurnSpeaker(body.receiptId, { actorDid: BOT, actingAs: HUMAN })).toBeUndefined();
  });
  it.each(['json', 'form'])('refuses wrong human, agent, presence, acting-for and acting-org %s approvals without consuming the link', async transport => {
    const { linkToken } = await mintOwner();
    for (const identity of [
      { id: GUEST, scope: 'actor', subtype: 'human' },
      { id: GUEST, scope: 'actor', subtype: 'human', actingAs: HUMAN },
      { id: HUMAN, scope: 'actor', subtype: 'agent' },
      { id: HUMAN, scope: 'actor', subtype: 'presence' },
      { id: HUMAN, scope: 'actor', subtype: 'human', actingFor: HUMAN },
      { id: HUMAN, scope: 'actor', subtype: 'human', actingAs: ORG },
    ]) {
      h.session.mockResolvedValue({ identity });
      const response = await submit(transport, linkToken);
      expect(response.status).toBe(transport === 'json' ? 403 : 303);
      if (transport === 'form') {
        const location = new URL(response.headers.get('location')!);
        expect(location.searchParams.has('error')).toBe(true);
        expect(location.searchParams.has('approved')).toBe(false);
      }
      expect(await database.select().from(channelLinks)).toEqual([]);
      expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
    }
    h.session.mockResolvedValue({ identity: { id: HUMAN, scope: 'actor', subtype: 'human', actingAs: ORG } });
    expect((await submit(transport, linkToken, { bindAs: 'org' })).status).toBe(transport === 'json' ? 403 : 303);
    expect(h.publish).not.toHaveBeenCalled();
    const html = renderToStaticMarkup(await Page({
      params: Promise.resolve({ token: linkToken }),
      searchParams: Promise.resolve({ approved: '1', error: 'Approve as the personal owner of this bot' }),
    }));
    expect(html).not.toContain('Account linked');
    expect(html).toContain('Approve as the personal owner');
  });
  it.each(['missing', 'revoked', 'other-bot', 'app', 'wrong-channel', 'wrong-uid'])('refuses %s personal links', async boundary => {
    if (boundary === 'revoked') await link(BOT, HUMAN, 'revoked');
    if (boundary === 'other-bot') await link(OTHER_BOT);
    if (boundary === 'app') await link(APP);
    if (boundary === 'wrong-channel') await link(BOT, HUMAN, 'active', 'signal');
    if (boundary === 'wrong-uid') await link(BOT, HUMAN, 'active', 'telegram', 'another-uid');
    await check({ did: null, admitted: false, reason: 'unknown_sender', receiptId: null });
  });
  it.each(['human', 'presence', 'agent'])('refuses a linked different %s even with membership or runtime grants', async subtype => {
    await database.update(identities).set({ subtype }).where(eq(identities.id, GUEST));
    await link(BOT, GUEST);
    await member(GUEST, null, HUMAN);
    await database.insert(delegationGrants).values({
      id: 'operator-grant', agentDid: GUEST, delegatorDid: HUMAN, audience: { type: 'all' },
      issuedAt: new Date(), expiresAt: new Date(Date.now() + 60_000), status: 'active',
    });
    await check({ did: GUEST, admitted: false, reason: subtype === 'human' ? 'not_owner' : `${subtype}_refused`, receiptId: null });
  });
  it.each(['revoked', 'owner-changed', 'pending', 'ambiguous', 'suspended-owner', 'suspended-bot', 'owner-presence', 'owner-agent', 'bot-device', 'assignment-revoked', 'service-excluded'])(
    'refuses %s ownership on mint, approval, and the next message', async boundary => {
      const { linkToken } = await mintOwner();
      await link();
      await check({ admitted: true });
      if (boundary === 'revoked') await database.update(agentProvisions).set({ revokedAt: new Date() });
      if (boundary === 'owner-changed') await database.update(agentProvisions).set({ servingDid: GUEST });
      if (boundary === 'pending') await database.update(agentProvisions).set({ bindingStatus: 'pending' });
      if (boundary === 'ambiguous') await database.insert(agentProvisions).values({
        id: 'duplicate', agentDid: BOT, servingDid: HUMAN, delegatorDid: HUMAN, handle: 'duplicate', harness: 'openclaw', placement: 'local',
      });
      if (boundary.startsWith('suspended-')) await database.update(identities).set({ suspendedAt: new Date() })
        .where(eq(identities.id, boundary === 'suspended-owner' ? HUMAN : BOT));
      if (boundary === 'owner-presence' || boundary === 'owner-agent') await database.update(identities)
        .set({ subtype: boundary === 'owner-presence' ? 'presence' : 'agent' }).where(eq(identities.id, HUMAN));
      if (boundary === 'bot-device') await database.update(identities).set({ subtype: 'device' }).where(eq(identities.id, BOT));
      if (boundary === 'assignment-revoked') await database.update(identityMembers).set({ removedAt: new Date() });
      if (boundary === 'service-excluded') await database.update(identityMembers).set({ allowedServices: [] });
      expect((await mint(personalRequest())).status).toBe(403);
      await check({ error: expect.any(String) }, 403);
      expect((await approve(personalRequest({ token: linkToken }))).status).toBe(403);
      expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
    },
  );
  it('refuses an unbound agent even with a live assignment or delegation', async () => {
    await database.update(agentProvisions).set({ agentDid: OTHER_BOT });
    expect((await mint(personalRequest())).status).toBe(403);
    expect((await speaker(personalRequest())).status).toBe(403);
  });
  it('keeps bot namespaces separate for personal targets', async () => {
    await link();
    credential = await token({ sub: OTHER_BOT, azp: OTHER_BOT });
    expect((await mint(personalRequest())).status).toBe(403);
    expect((await speaker(personalRequest())).status).toBe(403);
  });
  it.each(['json', 'form'])('rolls back %s approval when signing/history storage fails', async transport => {
    const { linkToken } = await mintOwner();
    const insert = vi.spyOn(database, 'transaction').mockRejectedValueOnce(new Error('private-store-diagnostic'));
    const response = await submit(transport, linkToken);
    expect(response.status).toBe(transport === 'json' ? 503 : 303);
    expect(JSON.stringify(await (transport === 'json' ? response.json() : Promise.resolve(response.headers.get('location')))))
      .not.toContain('private-store-diagnostic');
    expect(await database.select().from(channelLinks)).toEqual([]);
    expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
    insert.mockRestore();
  });
  it('fails closed without caching when the ownership store becomes unavailable', async () => {
    await link();
    await check({ admitted: true });
    const select = vi.spyOn(database, 'select').mockImplementationOnce(() => { throw new Error('private-store-diagnostic'); });
    await check({ error: 'Channel link unavailable' }, 503);
    select.mockRestore();
    await check({ admitted: true });
  });
  it('applies the additive migration idempotently', async () => {
    const migration = readFileSync('migrations/0259_personal_owner_channel_link.sql', 'utf8');
    await client.exec(migration);
    await client.exec(migration);
    const columns = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='auth' AND table_name='channel_link_tokens' AND column_name='expected_owner_did'");
    expect(columns.rows).toHaveLength(1);
  });
  it('reactivates a retained revoked binding with its real linkId and fresh consent', async () => {
    await link(BOT, HUMAN, 'revoked');
    const [existing] = await database.select().from(channelLinks);
    const { linkToken } = await mintOwner();
    const response = await approve(personalRequest({ token: linkToken }));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ linkId: existing.id });
    const rows = await database.select().from(channelLinks);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: existing.id, status: 'active', revokedAt: null });
    await check({ admitted: true });
  });
  it('consumes concurrent personal approval attempts only once', async () => {
    const { linkToken } = await mintOwner();
    const responses = await Promise.all([approve(personalRequest({ token: linkToken })), approve(personalRequest({ token: linkToken }))]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 400]);
    expect(await database.select().from(channelLinks)).toHaveLength(1);
  });
  it('leaves an expired personal challenge unconsumed', async () => {
    const { linkToken } = await mintOwner();
    await database.update(channelLinkTokens).set({ expiresAt: new Date(0) });
    expect((await approve(personalRequest({ token: linkToken }))).status).toBe(400);
    expect(await database.select().from(channelLinks)).toEqual([]);
    expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
  });
  it('rolls back the written binding and consumption if attestation insertion fails', async () => {
    const { linkToken } = await mintOwner();
    const original = database.transaction.bind(database);
    const transaction = vi.spyOn(database, 'transaction').mockImplementationOnce(callback => original(async tx => {
      const insert = tx.insert.bind(tx);
      vi.spyOn(tx, 'insert').mockImplementation(table => {
        if (table === attestations) throw new Error('private-history-diagnostic');
        return insert(table);
      });
      return callback(tx);
    }));
    expect((await approve(personalRequest({ token: linkToken }))).status).toBe(503);
    expect(await database.select().from(channelLinks)).toEqual([]);
    expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
    transaction.mockRestore();
  });
  it.each([{ scopes: [] }, { scopes: ['unrequested'] }, { scopes: ['channel:speaker', 'channel:speaker'] }])('refuses invalid personal scope approval %j', async ({ scopes }) => {
    const { linkToken } = await mintOwner();
    expect((await approve(personalRequest({ token: linkToken, scopes }))).status).toBe(400);
    expect(await database.select().from(channelLinks)).toEqual([]);
    expect((await database.select().from(channelLinkTokens))[0].consumedAt).toBeNull();
  });
});
