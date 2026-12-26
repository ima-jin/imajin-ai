import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import { canonicalize, crypto } from '@imajin/auth';
import { didFromPublicKey } from '@/src/lib/auth/crypto';
import { NextRequest } from 'next/server';
import * as auth from '@/src/db/schemas/auth';
import * as graph from '@/src/db/schemas/connections';
import * as chat from '@/src/db/schemas/chat-v2';

const mocks = vi.hoisted(() => ({
  db: null as unknown, auth: vi.fn(), effective: vi.fn(), sign: vi.fn(), publish: vi.fn(), keyDocument: vi.fn(),
}));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'),
  ...await import('@/src/db/schemas/connections'),
  ...await import('@/src/db/schemas/chat-v2'),
  get db() { return mocks.db; },
}));
vi.mock('@imajin/auth', async original => ({
  ...await original<typeof import('@imajin/auth')>(), requireAuth: mocks.auth, resolveEffectiveDid: mocks.effective,
}));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: mocks.sign }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: async () => 'did:imajin:node' }));
vi.mock('@/src/lib/auth/kernel-signing-key', () => ({ getKernelSigningKeyDocument: mocks.keyDocument }));
vi.mock('@/src/lib/kernel/lookup', () => ({ lookupIdentity: async (did: string) => ({ did, handle: did, name: did }) }));
vi.mock('@imajin/bus', () => ({ publish: mocks.publish }));
vi.mock('@/src/lib/chat/mentions', () => ({ processMentions: vi.fn() }));
vi.mock('@/src/lib/chat/notify-message', () => ({ notifyMessageRecipients: vi.fn() }));
vi.mock('@/src/lib/auth/dfos', () => ({ getChainByImajinDid: vi.fn().mockResolvedValue(null) }));
vi.mock('@/src/lib/chat/message-helpers', () => ({
  ensureConversation: vi.fn(), ensureDmMembers: vi.fn(), resolvePreviewText: () => '', triggerLinkUnfurl: vi.fn(),
}));
// Access is separately tested; the real consent and identity/connection queries run here.
vi.mock('@/src/lib/kernel/access', () => ({ checkAccess: async () => ({ allowed: true }) }));
vi.mock('@/src/lib/connections/relationship-labels', () => ({ canManageRelationshipLabels: async () => false }));

import { GET, POST as brokerPost, DELETE as brokerDelete } from '@/app/connections/api/agent-connections/route';
import { POST as intentRoute } from '@/app/connections/api/agent-connections/intent/route';
import { GET as listRoute } from '@/app/connections/api/connections/route';
import { POST as messageRoute } from '@/app/chat/api/d/[did]/messages/route';
import { isConnected, canInitiateDm } from '@/src/lib/chat/connection-check';
import { dmDid } from '@/src/lib/chat/conversation-did';
import { instanceBindings } from '@/src/lib/auth/instance-bindings';
import { readAgentConnections } from '../agent-connections';

const pg = new PGlite();
const database = drizzle(pg, { schema: { ...auth, ...graph, ...chat } });
const keys = crypto.generateKeypair();
const owner = 'did:imajin:owner';
const org = 'did:imajin:org';
const agentKeys = crypto.generateKeypair();
const agent = didFromPublicKey(agentKeys.publicKey);
const presence = 'did:imajin:presence';
const other = 'did:imajin:other';
const pair = { didA: agent, didB: presence };
const tables = [auth.identities, auth.identityMembers, auth.agentProvisions, auth.attestations, auth.challenges,
  graph.connections, graph.nicknames, chat.conversationsV2, chat.conversationMembers, chat.messagesV2];

beforeAll(async () => {
  mocks.db = database;
  await pg.exec('CREATE SCHEMA auth; CREATE SCHEMA connections; CREATE SCHEMA chat;');
  for (const table of tables) {
    const config = getTableConfig(table);
    const columns = config.columns.map(column => {
      const type = column.getSQLType();
      let fallback = '';
      if (column.hasDefault && type !== 'serial') {
        if (type.includes('timestamp')) fallback = ' DEFAULT now()';
        else if (type === 'integer') fallback = ' DEFAULT 0';
        else if (type === 'boolean') fallback = ' DEFAULT false';
        else if (type === 'jsonb') fallback = " DEFAULT '{}'";
        else if (type.endsWith('[]')) fallback = " DEFAULT '{}'";
        else fallback = " DEFAULT ''";
      }
      return `"${column.name}" ${type}${fallback}${column.primary ? ' PRIMARY KEY' : ''}`;
    });
    const pk = config.primaryKeys[0]?.columns.map(column => `"${column.name}"`);
    if (pk) columns.push(`PRIMARY KEY (${pk.join(',')})`);
    await pg.exec(`CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(',')});`);
  }
  await pg.exec('CREATE UNIQUE INDEX members_pair ON chat.conversation_members (conversation_did, member_did);');
});

async function proofBody(action = 'connect') {
  const response = await intentRoute(request('POST', { ...pair, action }));
  expect(response.status).toBe(200);
  const intent = await response.json();
  return { ...pair, challengeId: intent.challengeId, signature: crypto.signSync(intent.message, keys.privateKey) };
}

describe('owner signature boundaries', () => {
  it.each([
    {}, { challengeId: 'login_proof', signature: 'invalid' },
    { challengeId: 'agentconn_missing', signature: 1 },
  ])('refuses unsigned or malformed proof %j', async proof => {
    expect((await brokerPost(request('POST', { ...pair, ...proof }))).status).toBe(400);
  });
  it('refuses an unknown challenge', async () => {
    const proof = await proofBody();
    expect((await brokerPost(request('POST', { ...proof, challengeId: 'agentconn_missing' }))).status).toBe(403);
  });
  it('checks the real owner key and does not consume an invalid signature', async () => {
    const proof = await proofBody();
    const wrongKeys = crypto.generateKeypair();
    const [challenge] = await database.select().from(auth.challenges);
    expect(challenge.identityId).toBeNull();
    const signature = crypto.signSync(challenge.challenge, wrongKeys.privateKey);
    expect((await brokerPost(request('POST', { ...proof, signature }))).status).toBe(403);
    expect((await brokerPost(request('POST', proof))).status).toBe(201);
    expect((await brokerPost(request('POST', proof))).status).toBe(403);
  });
  it('refuses expired challenges', async () => {
    const proof = await proofBody();
    await database.update(auth.challenges).set({ expiresAt: new Date(0) });
    expect((await brokerPost(request('POST', proof))).status).toBe(403);
  });
  it('does not let a connect signature authorize disconnect', async () => {
    const proof = await proofBody();
    expect((await brokerDelete(request('DELETE', proof))).status).toBe(403);
  });
  it('does not let a disconnect signature authorize connect', async () => {
    const proof = await proofBody('disconnect');
    expect((await brokerPost(request('POST', proof))).status).toBe(403);
  });
  it('binds the exact pair even when all three agents are controlled', async () => {
    const proof = await proofBody();
    await database.insert(auth.identityMembers).values({ identityDid: other, memberDid: owner, role: 'owner' });
    expect((await brokerPost(request('POST', { ...proof, didB: other }))).status).toBe(403);
  });
  it('rechecks ownership after the owner signs', async () => {
    const proof = await proofBody();
    await database.update(auth.identityMembers).set({ removedAt: new Date() });
    expect((await brokerPost(request('POST', proof))).status).toBe(403);
  });
  it('rejects an old-key signature after identity key rotation', async () => {
    const proof = await proofBody();
    await database.update(auth.identities).set({ publicKey: crypto.generateKeypair().publicKey })
      .where(eq(auth.identities.id, owner));
    expect((await brokerPost(request('POST', proof))).status).toBe(403);
  });
  it.each([undefined, 'unknown', 123])('validates intent action %s', async action => {
    expect((await intentRoute(request('POST', { ...pair, action }))).status).toBe(400);
  });
  it('rejects malformed preparation JSON and storage failures without claiming success', async () => {
    expect((await intentRoute(new NextRequest('http://localhost/', { method: 'POST', body: '{' }))).status).toBe(400);
    const transaction = vi.spyOn(database, 'transaction').mockRejectedValueOnce(new Error('unavailable'));
    try { expect((await intentRoute(request('POST', { ...pair, action: 'connect' }))).status).toBe(503); }
    finally { transaction.mockRestore(); }
  });
});
afterAll(() => pg.close());
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
beforeEach(async () => {
  for (const table of [...tables].reverse()) {
    const config = getTableConfig(table);
    await pg.exec(`TRUNCATE "${config.schema}"."${config.name}"`);
  }
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ identity: { id: owner, subtype: 'human', tier: 'established' } });
  mocks.effective.mockResolvedValue({ ok: true, effectiveDid: agent, via: 'session' });
  mocks.publish.mockResolvedValue({});
  mocks.keyDocument.mockReturnValue({ current: 'current', keys: [{ kid: 'current', publicKey: keys.publicKey }] });
  const real = await vi.importActual<typeof import('@/src/lib/auth/emit-mechanical-attestation')>('@/src/lib/auth/emit-mechanical-attestation');
  mocks.sign.mockImplementation(input => real.prepareMechanicalAttestation(input, undefined, {
    issuerDid: 'did:imajin:node', privateKey: keys.privateKey,
  }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response()));
  await database.insert(auth.identities).values([
    { id: owner, scope: 'actor', subtype: 'human', publicKey: keys.publicKey, tier: 'established', handle: 'ryan' },
    { id: org, scope: 'business', publicKey: 'org-public', tier: 'established', handle: 'artifact' },
    { id: agent, scope: 'actor', subtype: 'agent', publicKey: agentKeys.publicKey, tier: 'preliminary', handle: 'ryan-artifact-jin' },
    { id: presence, scope: 'actor', subtype: 'presence', publicKey: 'presence-public', tier: 'preliminary', handle: 'jin' },
    { id: other, scope: 'actor', subtype: 'agent', publicKey: 'other-public', tier: 'preliminary', handle: 'other-jin' },
  ]);
  await database.insert(auth.identityMembers).values([
    { identityDid: agent, memberDid: owner, role: 'owner' },
    { identityDid: owner, memberDid: presence, role: 'agent' },
  ]);
});

function request(method = 'POST', body: unknown = pair) {
  return new NextRequest('http://localhost/connections/api/agent-connections', {
    method, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  });
}
async function signedRequest(req: NextRequest, handler: typeof brokerPost) {
  const body = await req.clone().json().catch(() => null);
  const prepared = await intentRoute(request('POST', {
    ...body, action: req.method === 'DELETE' ? 'disconnect' : 'connect',
  }));
  if (!prepared.ok) return prepared;
  const intent = await prepared.json();
  return handler(request(req.method, {
    ...body, challengeId: intent.challengeId, signature: crypto.signSync(intent.message, keys.privateKey),
  }));
}
const POST = (req: NextRequest) => signedRequest(req, brokerPost);
const DELETE = (req: NextRequest) => signedRequest(req, brokerDelete);

async function send() {
  const content = { type: 'text', text: 'Jin to Jin' };
  const createdAt = new Date().toISOString();
  const signature = crypto.signSync(canonicalize({
    conversationDid: dmDid(agent, presence), content, fromDid: agent, createdAt,
  }), agentKeys.privateKey);
  return messageRoute(new NextRequest(`http://localhost/chat/api/d/${presence}/messages`, {
    method: 'POST', body: JSON.stringify({ content, recipientDid: presence, signature, createdAt }),
  }), { params: Promise.resolve({ did: presence }) });
}
async function events() { return database.select().from(auth.attestations); }

describe('owner-brokered agent connections', () => {
  it('lists only controlled agent/presence DIDs, never a grant or an unrelated identity', async () => {
    await readAgentConnections({ id: owner } as Parameters<typeof readAgentConnections>[0]);
    const response = await GET(request('GET'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      ownerDid: owner, agents: [{ did: presence, subtype: 'presence' }, { did: agent, subtype: 'agent' }], connections: [],
    });
  });

  it('connects preliminary agents, records signed broker evidence, and lists both directions through the ordinary route', async () => {
    expect((await POST(request())).status).toBe(201);
    expect(await isConnected(agent, presence)).toBe(true);
    expect(await isConnected(presence, agent)).toBe(true);
    for (const [self, peer] of [[agent, presence], [presence, agent]]) {
      mocks.effective.mockResolvedValue({ ok: true, effectiveDid: self, via: 'session' });
      expect(await (await listRoute(request('GET'))).json()).toMatchObject({ connections: [{ did: peer }] });
    }
    const [event] = await events();
    expect(event).toMatchObject({ type: 'connection.accepted', issuerDid: 'did:imajin:node',
      payload: { ...pair, brokerDid: owner, actorDid: owner, action: 'connect' } });
    const ownerProof = (event.payload as { ownerProof: { message: string; signature: string; signerDid: string } }).ownerProof;
    expect(ownerProof.signerDid).toBe(owner);
    expect(crypto.verifySync(ownerProof.signature, ownerProof.message, keys.publicKey)).toBe(true);
    expect(crypto.verifySync(event.signature, canonicalize({
      subject_did: event.subjectDid, type: event.type, context_id: event.contextId, context_type: event.contextType,
      payload: event.payload, issued_at: event.issuedAt.getTime(),
    }), keys.publicKey)).toBe(true);
    const agents = await database.select().from(auth.identities).where(eq(auth.identities.subtype, 'agent'));
    expect(agents.every(row => row.tier === 'preliminary')).toBe(true);
    expect(await database.select().from(chat.conversationMembers)).toEqual([
      expect.objectContaining({ memberDid: agent }), expect.objectContaining({ memberDid: presence }),
    ]);
    expect(await database.select().from(chat.messagesV2)).toEqual([expect.objectContaining({
      fromDid: 'did:imajin:node', contentType: 'system',
      content: expect.objectContaining({ actorDid: owner, text: 'Connected by @ryan. You can now DM each other.' }),
    })]);
  });

  it('admits signed DM sends for connected agents acting as themselves', async () => {
    mocks.auth.mockResolvedValue({ identity: { id: agent, subtype: 'agent', tier: 'preliminary' } });
    expect((await send()).status).toBe(403);
    expect(await canInitiateDm(agent, presence)).toBe(false);
    mocks.auth.mockResolvedValue({ identity: { id: owner, subtype: 'human' } });
    await POST(request());
    expect(await canInitiateDm(agent, presence)).toBe(true);
    mocks.auth.mockResolvedValue({ identity: { id: agent, subtype: 'agent', tier: 'preliminary' } });
    const response = await send();
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toMatchObject({ message: {
      fromDid: agent, composedBy: null, conversationDid: dmDid(agent, presence), content: { text: 'Jin to Jin' },
    } });
    const { signature, conversationDid, content, fromDid, createdAt } = body.message;
    expect(crypto.verifySync(signature, canonicalize({
      conversationDid, content, fromDid, createdAt,
    }), agentKeys.publicKey)).toBe(true);
  });

  it('disconnects without deleting any history, then reconnects the same ordinary row', async () => {
    await POST(request());
    expect((await DELETE(request('DELETE'))).status).toBe(200);
    expect(await isConnected(agent, presence)).toBe(false);
    expect(await database.select().from(graph.connections)).toHaveLength(1);
    expect((await GET(request('GET')).then(res => res.json())).connections).toEqual([]);
    expect((await events()).map(event => event.type)).toEqual(['connection.accepted', 'connection.disconnected']);
    expect((await POST(request('POST', { didA: presence, didB: agent }))).status).toBe(201);
    expect(await database.select().from(graph.connections)).toHaveLength(1);
    expect(await events()).toHaveLength(3);
    expect(await database.select().from(chat.messagesV2)).toHaveLength(2);
  });

  it.each(['POST', 'DELETE'])('rejects foreign agents and client-supplied owner spoofing with 403 (%s)', async method => {
    const response = await (method === 'POST' ? POST : DELETE)(request(method, { didA: agent, didB: other, ownerDid: owner }));
    expect(response.status).toBe(403);
    expect(await events()).toHaveLength(0);
  });

  it.each([null, [], {}, { ...pair, didA: 12 }, { ...pair, didB: agent }, { ...pair, didA: 'invalid' },
    { ...pair, didB: 'did:has space' }])('rejects invalid pair %j', async body => {
    expect((await POST(request('POST', body))).status).toBe(400);
  });
  it('rejects malformed JSON', async () => {
    expect((await POST(new NextRequest('http://localhost/', { method: 'POST', body: '{' }))).status).toBe(400);
  });
  it('returns 409 for duplicates and 404 for missing disconnect without adding history', async () => {
    expect((await DELETE(request('DELETE'))).status).toBe(404);
    await POST(request());
    expect((await POST(request())).status).toBe(409);
    expect(await events()).toHaveLength(1);
  });
  it('allows an unverified owner to disconnect but not create', async () => {
    await database.update(auth.identities).set({ tier: 'soft' }).where(eq(auth.identities.id, owner));
    expect((await POST(request())).status).toBe(403);
    await database.insert(graph.connections).values(pair);
    expect((await DELETE(request('DELETE'))).status).toBe(200);
  });
  it.each(['agent', 'presence'])('forbids a %s broker even with a client-declared human subtype', async subtype => {
    await database.update(auth.identities).set({ subtype }).where(eq(auth.identities.id, owner));
    expect((await POST(request())).status).toBe(403);
  });
  it('refuses delegation, missing authentication and removed serviceOf/owner links', async () => {
    mocks.auth.mockResolvedValueOnce({ identity: { id: owner, actingFor: owner } });
    expect((await POST(request())).status).toBe(403);
    mocks.auth.mockResolvedValueOnce({ error: 'Unauthorized', status: 401 });
    expect((await GET(request('GET'))).status).toBe(401);
    await database.update(auth.identityMembers).set({ removedAt: new Date() });
    expect((await POST(request())).status).toBe(403);
  });
  it.each(['suspended', 'human', 'missing'])('refuses an unavailable or non-agent target: %s', async mode => {
    if (mode === 'suspended') await database.update(auth.identities).set({ suspendedAt: new Date() }).where(eq(auth.identities.id, presence));
    if (mode === 'human') await database.update(auth.identities).set({ subtype: 'human' }).where(eq(auth.identities.id, presence));
    const body = mode === 'missing' ? { ...pair, didB: 'did:imajin:missing' } : pair;
    expect((await POST(request('POST', body))).status).toBe(403);
  });
  it('fails closed and rolls back connection and system messages if signing fails', async () => {
    mocks.sign.mockRejectedValueOnce(new Error('signer unavailable'));
    expect((await POST(request())).status).toBe(503);
    expect(await database.select().from(graph.connections)).toHaveLength(0);
    expect(await database.select().from(chat.messagesV2)).toHaveLength(0);
  });
});

describe('signed bindings and rollback', () => {
  it('rolls back the connection, conversation and messages if the attestation insert fails', async () => {
    const record = await mocks.sign({ type: 'connection.accepted', subjectDid: presence,
      contextId: null, contextType: 'connection', payload: {} });
    mocks.sign.mockResolvedValueOnce({ ...record, id: null });
    expect((await POST(request())).status).toBe(503);
    expect(await database.select().from(graph.connections)).toHaveLength(0);
    expect(await database.select().from(chat.conversationsV2)).toHaveLength(0);
    expect(await database.select().from(chat.messagesV2)).toHaveLength(0);
  });
  it('returns an empty picker when no active owner/serviceOf relation remains', async () => {
    await database.update(auth.identityMembers).set({ removedAt: new Date() });
    expect(await GET(request('GET')).then(response => response.json())).toMatchObject({ agents: [], connections: [] });
  });
  it('recognizes signed instance serviceOf for presence without widening default instance lookups', async () => {
    await database.update(auth.identityMembers).set({ removedAt: new Date() })
      .where(eq(auth.identityMembers.memberDid, presence));
    const event = {
      type: 'instance.created', issuer: `did:imajin:${keys.publicKey.slice(0, 16)}`, subject: presence, scope: 'instance',
      payload: { instanceId: 'instance', agentDid: presence, ownerDid: owner, sequence: 0,
        context_id: 'instance', context_type: 'agent.instance', at: new Date().toISOString() },
    };
    const record = await mocks.sign({
      type: event.type, subjectDid: presence, contextId: 'instance', contextType: 'agent.instance',
      payload: { ...event.payload, signature: {
        keyId: keys.publicKey, alg: 'ed25519', sig: crypto.signSync(canonicalize(event), keys.privateKey),
      } },
    });
    await database.insert(auth.attestations).values({ ...record, issuerDid: event.issuer });
    expect(await instanceBindings({ ownerDid: owner })).toEqual([]);
    expect(await instanceBindings({ ownerDid: owner }, database, true)).toMatchObject([{ did: presence }]);
    expect((await POST(request())).status).toBe(201);
  });
});

describe('acting-as organization', () => {
  beforeEach(async () => {
    mocks.auth.mockResolvedValue({ identity: { id: owner, actingAs: org, actingAsRole: 'owner', subtype: 'human' } });
    await database.update(auth.identityMembers).set({ removedAt: new Date() });
    await database.insert(auth.identityMembers).values([
      { identityDid: org, memberDid: owner, role: 'owner' },
      { identityDid: org, memberDid: presence, role: 'agent' },
    ]);
    await database.insert(auth.agentProvisions).values({
      id: 'provision', servingDid: org, agentDid: agent, handle: 'ryan-artifact-jin', harness: 'openclaw',
      placement: 'local', status: 'booted',
    });
  });
  it('uses the org ownership, verified tier, name and broker DID rather than the human session', async () => {
    expect((await GET(request('GET')).then(res => res.json())).ownerDid).toBe(org);
    await database.update(auth.identities).set({ tier: 'soft' }).where(eq(auth.identities.id, owner));
    expect((await POST(request())).status).toBe(201);
    expect((await events())[0].payload).toMatchObject({ brokerDid: org, actorDid: owner });
    expect((await database.select().from(chat.messagesV2))[0].content).toMatchObject({
      actorDid: org, text: 'Connected by @artifact. You can now DM each other.',
    });
    expect((await DELETE(request('DELETE'))).status).toBe(200);
  });
  it('rejects an unverified org even when the authenticated human is verified', async () => {
    await database.update(auth.identities).set({ tier: 'soft' }).where(eq(auth.identities.id, org));
    expect((await POST(request())).status).toBe(403);
  });
  it.each(['removed', 'admin', 'member', 'service'])('checks current org authority, not cached owner role: %s', async mode => {
    const patch = mode === 'removed' ? { removedAt: new Date() }
      : mode === 'service' ? { allowedServices: ['vault'] } : { role: mode };
    await database.update(auth.identityMembers).set(patch).where(eq(auth.identityMembers.memberDid, owner));
    expect((await POST(request())).status).toBe(403);
    expect((await DELETE(request('DELETE'))).status).toBe(403);
  });
  it('does not borrow a human-owned agent while acting as an org', async () => {
    await database.update(auth.agentProvisions).set({ servingDid: owner });
    expect((await POST(request())).status).toBe(403);
  });
});
