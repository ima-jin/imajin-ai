/**
 * Tests for POST /chat/api/d/:did/messages (#1649, #855).
 *
 * The guard itself is unit-tested in dm-guard.test.ts. What matters here is the
 * route's wiring: the URL param is a REQUEST, not a destination — every write
 * and every access check downstream must use the DID the guard resolved. A test
 * that let the raw param through would still pass the old code, so each
 * assertion below pins the canonical DID explicitly.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { canonicalize, crypto as authCrypto } from '@imajin/auth';
import { didFromPublicKey } from '@/src/lib/auth/crypto';

// ─── Mocks ──────────────────────────────────────────────────────────────────

const h = vi.hoisted(() => {
  // Rows the fake drizzle `select()` chain hands back, keyed by table. Tests
  // rewrite these in place so a GET can be driven from the same mock a POST
  // uses.
  const rows: Record<string, Record<string, unknown>[]> = {
    messages_v2: [],
    message_reactions_v2: [],
    identities: [{ id: 'did:imajin:alice', subtype: 'human' }],
  };

  // Built as flat steps rather than a nested literal: the drizzle select chain
  // is four calls deep, which trips sonarjs/no-nested-functions when inlined.
  // The chain object is also thenable, because GET awaits some links directly
  // (`.where(...)`) and others only after `.orderBy(...).limit(...)`.
  const chain = (table: string): PromiseLike<unknown[]> =>
    Object.assign(Promise.resolve(rows[table] ?? []), {
      where: () => chain(table),
      orderBy: () => chain(table),
      limit: () => chain(table),
    });
  const from = (table: { name: string }) => chain(table.name);

  return {
    rows,
    resolveDmConversationTarget: vi.fn(),
    resolveDmSendRecipient: vi.fn(),
    checkAccess: vi.fn(),
    ensureConversation: vi.fn(),
    ensureDmMembers: vi.fn(),
    triggerLinkUnfurl: vi.fn(),
    processMentions: vi.fn(),
    notifyMessageRecipients: vi.fn(),
    publish: vi.fn(),
    requireAuth: vi.fn(),
    signCustodiedAgentMessage: vi.fn(),
    getChainByImajinDid: vi.fn(),
    verifyChain: vi.fn(),
    inserted: [] as Record<string, unknown>[],
    updatedWhere: [] as unknown[],
    selectChain: () => ({ from }),
  };
});

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

vi.mock('@imajin/bus', () => ({ publish: h.publish }));

// The delegation helpers are unit-tested in packages/auth/tests/acting-did.test.ts;
// these stubs only need to reproduce the precedence so the route's wiring is
// what is under test here.
vi.mock('@imajin/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@imajin/auth')>()),
  requireAuth: h.requireAuth,
  isVerifiedTier: (tier?: string) => tier !== 'soft',
  resolveActingDid: (identity: { id: string; actingFor?: string; actingAs?: string }) =>
    identity.actingFor ?? identity.actingAs ?? identity.id,
  resolveComposedBy: (identity: { id: string; actingFor?: string }) =>
    identity.actingFor && identity.actingFor !== identity.id ? identity.id : null,
}));

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ col, val }),
  and: (...preds: unknown[]) => ({ preds }),
  desc: (col: unknown) => col,
  lt: (col: unknown, val: unknown) => ({ col, val }),
  isNull: (col: unknown) => ({ col }),
  inArray: (col: unknown, vals: unknown) => ({ col, vals }),
}));

// `findFirst` re-reads the row the route just wrote, so a response assertion
// pins the read path rather than a hard-coded fixture.
function lastInsertedMessage() {
  const row = h.inserted.filter((r) => r.table === 'messages_v2').at(-1);
  if (!row) return { id: 'msg_1', content: { text: 'hi' } };
  // `table` is bookkeeping for the fake insert, not part of the stored row.
  return Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'table'));
}

vi.mock('@/src/db', () => ({
  db: {
    query: {
      messagesV2: { findFirst: () => Promise.resolve(lastInsertedMessage()) },
    },
    insert: (table: { name: string }) => ({
      values: (row: Record<string, unknown>) => {
        h.inserted.push({ table: table.name, ...row });
        return Promise.resolve();
      },
    }),
    update: () => ({
      set: () => ({
        where: (pred: unknown) => {
          h.updatedWhere.push(pred);
          return Promise.resolve();
        },
      }),
    }),
    select: h.selectChain,
  },
  conversationsV2: { name: 'conversations_v2', did: 'did' },
  messagesV2: { name: 'messages_v2', id: 'id', conversationDid: 'conversationDid', fromDid: 'fromDid' },
  messageReactionsV2: { name: 'message_reactions_v2', messageId: 'messageId' },
  identities: { name: 'identities', id: 'id', subtype: 'subtype' },
}));

vi.mock('@/src/lib/kernel/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/src/lib/kernel/utils')>()),
  generateId: () => 'msg_1',
}));

vi.mock('@/src/lib/kernel/cors', () => ({
  corsOptions: () => new Response(null, { status: 204 }),
  corsHeaders: () => ({}),
}));

vi.mock('@/src/lib/kernel/access', () => ({ checkAccess: h.checkAccess }));
vi.mock('@/src/lib/auth/dfos', () => ({ getChainByImajinDid: h.getChainByImajinDid }));
vi.mock('@imajin/dfos', () => ({ verifyChain: h.verifyChain }));
vi.mock('@/src/lib/vault/agent-key-delivery', () => ({ signCustodiedAgentMessage: h.signCustodiedAgentMessage }));
vi.mock('@/src/lib/chat/mentions', () => ({ processMentions: h.processMentions }));
vi.mock('@/src/lib/chat/notify-message', () => ({ notifyMessageRecipients: h.notifyMessageRecipients }));
vi.mock('@/src/lib/chat/dm-guard', () => ({
  resolveDmConversationTarget: h.resolveDmConversationTarget,
}));
vi.mock('@/src/lib/chat/dm-pod-membership', () => ({
  resolveDmSendRecipient: h.resolveDmSendRecipient,
}));
vi.mock('@/src/lib/chat/message-helpers', () => ({
  ensureConversation: h.ensureConversation,
  ensureDmMembers: h.ensureDmMembers,
  resolvePreviewText: (content: unknown) =>
    typeof content === 'object' && content !== null && 'text' in content
      ? String((content as { text: unknown }).text)
      : '',
  triggerLinkUnfurl: h.triggerLinkUnfurl,
}));

import { GET, POST } from '../route';

const ALICE = 'did:imajin:alice';
const BOB = 'did:imajin:bob';
const JIN = 'did:imajin:jin';
const CANONICAL = 'did:imajin:dm:1234567890abcdef';
const AGENT_KEY = authCrypto.generateKeypair();
const AGENT = didFromPublicKey(AGENT_KEY.publicKey);

function messageRequest(body: unknown) {
  return {
    request: { json: () => Promise.resolve(body) } as unknown as NextRequest,
    context: { params: Promise.resolve({ did: BOB }) },
  };
}

async function post(body: unknown) {
  const { request, context } = messageRequest(body);
  return POST(request, context);
}

beforeEach(() => {
  h.signCustodiedAgentMessage.mockReset().mockImplementation(
    async (_did: string, payload: string) => authCrypto.signSync(payload, AGENT_KEY.privateKey),
  );
  h.getChainByImajinDid.mockReset().mockResolvedValue(null);
  h.verifyChain.mockReset().mockResolvedValue({ isDeleted: false, authKeys: ['key'] });
  h.inserted.splice(0);
  h.updatedWhere.splice(0);
  h.rows.messages_v2 = [];
  h.rows.message_reactions_v2 = [];
  h.rows.identities = [{ id: ALICE, subtype: 'human' }];
  h.resolveDmConversationTarget.mockReset();
  h.resolveDmSendRecipient.mockReset().mockImplementation(
    async (_did, _sender, recipientDid) => ({ ok: true, recipientDid: recipientDid ?? null }),
  );
  h.checkAccess.mockReset();
  h.ensureConversation.mockReset();
  h.ensureDmMembers.mockReset();
  h.triggerLinkUnfurl.mockReset();
  h.requireAuth.mockReset();

  h.requireAuth.mockResolvedValue({ identity: { id: ALICE, tier: 'established', handle: 'alice' } });
  h.checkAccess.mockResolvedValue({ allowed: true });
  h.ensureConversation.mockResolvedValue(CANONICAL);
  h.ensureDmMembers.mockResolvedValue(undefined);
  h.publish.mockResolvedValue(undefined);
  h.resolveDmConversationTarget.mockResolvedValue({
    ok: true,
    conversationDid: CANONICAL,
    exists: false,
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function asAgent() {
  // Deliberately omit session subtype: stored effective identity is authoritative.
  h.requireAuth.mockResolvedValue({ identity: { id: AGENT, tier: 'preliminary' } });
  h.rows.identities = [{ id: AGENT, subtype: 'agent', publicKey: AGENT_KEY.publicKey }];
}

function expectAgentSignature(row: Record<string, unknown>) {
  const payload = canonicalize({
    conversationDid: row.conversationDid, content: row.content, fromDid: row.fromDid,
    createdAt: (row.createdAt as Date).toISOString(),
  });
  expect(authCrypto.verifySync(row.signature as string, payload, AGENT_KEY.publicKey)).toBe(true);
}

function clientProof(overrides: Record<string, unknown> = {}) {
  const signed = {
    conversationDid: CANONICAL, content: { type: 'text', text: 'agent reply' },
    fromDid: AGENT, createdAt: new Date().toISOString(), ...overrides,
  };
  return {
    content: signed.content, createdAt: signed.createdAt,
    signature: authCrypto.signSync(canonicalize(signed), AGENT_KEY.privateKey),
  };
}

describe('POST agent message integrity (#3773)', () => {
  it.each([false, true])('signs plugin-shaped self send (wake reply: %s) with the agent key', async wake => {
    asAgent();
    vi.stubEnv('AUTH_PRIVATE_KEY', authCrypto.generateKeypair().privateKey);
    const res = await post({
      content: { type: 'text', text: 'agent reply' }, contentType: 'text', recipientDid: BOB,
      ...(wake ? { replyToMessageId: 'incoming-message' } : {}),
    });
    expect(res.status).toBe(201);
    const row = h.inserted[0];
    expect(row).toMatchObject({ fromDid: AGENT, conversationDid: CANONICAL, composedBy: null,
      replyToMessageId: wake ? 'incoming-message' : null });
    expectAgentSignature(row);
    expect(h.getChainByImajinDid).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.message).toMatchObject({ signature: row.signature, senderSubtype: 'agent' });
  });

  it.each([false, true])('accepts a client-held agent key proof (wake reply: %s)', async wake => {
    asAgent();
    const proof = clientProof();
    const res = await post({ ...proof, recipientDid: BOB,
      ...(wake ? { replyToMessageId: 'incoming-message' } : {}) });
    expect(res.status).toBe(201);
    expect(h.inserted[0]).toMatchObject({ signature: proof.signature, createdAt: new Date(proof.createdAt) });
    expectAgentSignature(h.inserted[0]);
    expect(h.signCustodiedAgentMessage).not.toHaveBeenCalled();
  });

  it.each([undefined, 'did:imajin:organization'])('uses the effective sender rather than personal session (%s)', async actingAs => {
    asAgent();
    h.requireAuth.mockResolvedValue({
      identity: { id: ALICE, actingAs: actingAs ?? AGENT, tier: 'established', subtype: 'human' },
    });
    if (actingAs) h.rows.identities = [{ id: actingAs, subtype: null }];
    const res = await post({ content: { type: 'text', text: 'hello' } });
    expect(res.status).toBe(201);
    expect(h.inserted[0].fromDid).toBe(actingAs ?? AGENT);
    if (actingAs) expect(h.signCustodiedAgentMessage).not.toHaveBeenCalled();
    else expectAgentSignature(h.inserted[0]);
  });

  it.each([null, '', 'not-a-signature', 123])('refuses malformed client signature %# without custody fallback', async signature => {
    asAgent();
    const res = await post({ ...clientProof(), signature });
    expect(res.status).toBe(400);
    expect(h.signCustodiedAgentMessage).not.toHaveBeenCalled();
    expect(h.inserted).toEqual([]);
    expect(h.ensureConversation).not.toHaveBeenCalled();
  });

  it.each([undefined, null, 123, 'invalid', '2026-01-01', new Date(0).toISOString(),
    new Date(Date.now() + 600_000).toISOString(),
  ])('refuses missing, malformed or stale signed timestamp %#', async createdAt => {
    asAgent();
    const res = await post({ ...clientProof(), createdAt });
    expect(res.status).toBe(400);
    expect(h.signCustodiedAgentMessage).not.toHaveBeenCalled();
    expect(h.inserted).toEqual([]);
  });

  it('refuses a timestamp without a signature', async () => {
    asAgent();
    expect((await post({ content: { type: 'text' }, createdAt: new Date().toISOString() })).status).toBe(400);
    expect(h.inserted).toEqual([]);
  });

  it.each([
    { content: { type: 'text', text: 'tampered' } },
    { conversationDid: 'did:imajin:dm:other' },
    { fromDid: ALICE },
  ])('refuses proofs bound to different payload fields %#', async overrides => {
    asAgent();
    const res = await post({ ...clientProof(overrides), content: { type: 'text', text: 'agent reply' } });
    expect(res.status).toBe(403);
    expect(h.signCustodiedAgentMessage).not.toHaveBeenCalled();
    expect(h.inserted).toEqual([]);
  });

  it('refuses another key even when it is the platform key', async () => {
    asAgent();
    const key = authCrypto.generateKeypair().privateKey;
    vi.stubEnv('AUTH_PRIVATE_KEY', key);
    const proof = clientProof();
    proof.signature = authCrypto.signSync(canonicalize({
      conversationDid: CANONICAL, content: proof.content, fromDid: AGENT, createdAt: proof.createdAt,
    }), key);
    expect((await post(proof)).status).toBe(403);
    expect(h.inserted).toEqual([]);
  });

  it.each(['unavailable', 'invalid-result'])('refuses unsigned custody failure: %s', async failure => {
    asAgent();
    if (failure === 'unavailable') h.signCustodiedAgentMessage.mockRejectedValue(new Error('private diagnostic'));
    else h.signCustodiedAgentMessage.mockResolvedValue(null);
    const res = await post({ content: { type: 'text', text: 'no unsigned fallback' } });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'Agent message signing unavailable; supply an agent-signed payload',
    });
    expect(h.ensureConversation).not.toHaveBeenCalled();
    expect(h.ensureDmMembers).not.toHaveBeenCalled();
    expect(h.updatedWhere).toEqual([]);
    expect(h.inserted).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { suspendedAt: new Date() },
    { publicKey: 'invalid' },
    { publicKey: authCrypto.generateKeypair().publicKey },
  ])('refuses an unavailable or mismatched stored signing identity %#', async patch => {
    asAgent();
    Object.assign(h.rows.identities[0], patch);
    expect((await post({ content: { type: 'text' } })).status).toBe(403);
    expect(h.signCustodiedAgentMessage).not.toHaveBeenCalled();
    expect(h.inserted).toEqual([]);
  });

  it('does not trust a missing stored sender or a body subtype', async () => {
    asAgent();
    h.rows.identities = [];
    expect((await post({ content: { type: 'text' }, subtype: 'human' })).status).toBe(503);
    expect(h.inserted).toEqual([]);
  });

  it.each(['human', 'presence'])('preserves best-effort node chain signing for %s', async subtype => {
    const key = authCrypto.generateKeypair();
    vi.stubEnv('AUTH_PRIVATE_KEY', key.privateKey);
    h.rows.identities = [{ id: ALICE, subtype }];
    h.getChainByImajinDid.mockResolvedValue({ log: ['operation'] });
    const res = await post({ content: { type: 'text', text: 'original policy' }, signature: 'ignored', createdAt: 'ignored' });
    expect(res.status).toBe(201);
    const row = h.inserted[0];
    expect(authCrypto.verifySync(row.signature as string, canonicalize({
      conversationDid: CANONICAL, content: row.content, fromDid: ALICE,
      createdAt: (row.createdAt as Date).toISOString(),
    }), key.publicKey)).toBe(true);
    expect(h.signCustodiedAgentMessage).not.toHaveBeenCalled();
  });

  it.each(['no-platform-key', 'no-chain', 'deleted-chain', 'no-auth-keys', 'chain-error'])(
    'preserves unsigned human/presence delivery on %s', async failure => {
      vi.stubEnv('AUTH_PRIVATE_KEY', failure === 'no-platform-key' ? '' : authCrypto.generateKeypair().privateKey);
      if (failure !== 'no-chain') h.getChainByImajinDid.mockResolvedValue({ log: ['operation'] });
      if (failure === 'deleted-chain') h.verifyChain.mockResolvedValue({ isDeleted: true, authKeys: ['key'] });
      if (failure === 'no-auth-keys') h.verifyChain.mockResolvedValue({ isDeleted: false, authKeys: [] });
      if (failure === 'chain-error') h.verifyChain.mockRejectedValue(new Error('unavailable'));
      expect((await post({ content: { type: 'text' } })).status).toBe(201);
      expect(h.inserted[0].signature).toBeNull();
    },
  );
});

describe('POST /chat/api/d/:did/messages — auth and tier', () => {
  it('propagates the auth failure', async () => {
    h.requireAuth.mockResolvedValue({ error: 'Unauthorized', status: 401 });

    const res = await post({ content: { type: 'text', text: 'hi' } });

    expect(res.status).toBe(401);
    expect(h.resolveDmConversationTarget).not.toHaveBeenCalled();
  });

  it('refuses a soft DID before it can reach the guard', async () => {
    h.requireAuth.mockResolvedValue({ identity: { id: ALICE, tier: 'soft' } });

    const res = await post({ content: { type: 'text', text: 'hi' } });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({
      error: 'Please verify your account to send messages',
    });
    expect(h.resolveDmConversationTarget).not.toHaveBeenCalled();
  });
});

describe('POST /chat/api/d/:did/messages — DM guard (#1649, #855)', () => {
  it.each([undefined, 'did:imajin:org'])('uses the effective sender for bare-hash recovery (%s)', async (actingAs) => {
    h.requireAuth.mockResolvedValue({ identity: { id: ALICE, actingAs, tier: 'established', handle: 'alice' } });
    h.resolveDmSendRecipient.mockResolvedValue({ ok: true, recipientDid: BOB });
    h.rows.identities = [{ id: actingAs ?? ALICE, subtype: 'human', handle: actingAs ? 'organization' : 'alice' }];
    const { request } = messageRequest({ content: { type: 'text', text: 'hi' } });
    const res = await POST(request, { params: Promise.resolve({ did: CANONICAL }) });
    expect(res.status).toBe(201);
    expect(h.resolveDmSendRecipient).toHaveBeenCalledWith(CANONICAL, actingAs ?? ALICE, undefined);
    expect(h.ensureDmMembers).toHaveBeenCalledWith(CANONICAL, actingAs ?? ALICE, BOB);
    expect(h.notifyMessageRecipients).toHaveBeenCalledWith(expect.objectContaining({
      senderDid: actingAs ?? ALICE, senderName: actingAs ? 'organization' : 'alice',
    }));
  });

  it('refuses an unrecoverable hash before any membership or message persistence', async () => {
    h.resolveDmSendRecipient.mockResolvedValue({ ok: false, status: 400, error: 'recipientDid required' });
    const { request } = messageRequest({ content: { type: 'text', text: 'hi' } });
    const res = await POST(request, { params: Promise.resolve({ did: CANONICAL }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'recipientDid required' });
    expect(h.resolveDmConversationTarget).not.toHaveBeenCalled();
    expect(h.ensureConversation).not.toHaveBeenCalled();
    expect(h.ensureDmMembers).not.toHaveBeenCalled();
    expect(h.inserted).toEqual([]);
  });

  it('passes the raw URL param to the guard as a request, not a destination', async () => {
    await post({ content: { type: 'text', text: 'hi' }, recipientDid: BOB });

    expect(h.resolveDmConversationTarget).toHaveBeenCalledWith({
      conversationDid: BOB,
      senderDid: ALICE,
      memberDid: ALICE,
      recipientDid: BOB,
    });
  });

  it('returns the guard verdict verbatim when it refuses', async () => {
    h.resolveDmConversationTarget.mockResolvedValue({
      ok: false,
      status: 403,
      error: 'You must be connected to message this person',
    });

    const res = await post({ content: { type: 'text', text: 'hi' } });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({
      error: 'You must be connected to message this person',
    });
    // Nothing downstream of the gate may run.
    expect(h.checkAccess).not.toHaveBeenCalled();
    expect(h.ensureConversation).not.toHaveBeenCalled();
    expect(h.inserted).toHaveLength(0);
  });

  it('checks access against the resolved DID, not the requested one', async () => {
    h.checkAccess.mockResolvedValue({ allowed: false });

    const res = await post({ content: { type: 'text', text: 'hi' } });

    expect(h.checkAccess).toHaveBeenCalledWith(ALICE, CANONICAL);
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'Access denied' });
    expect(h.inserted).toHaveLength(0);
  });

  it('writes the message to the resolved DID and forwards the recipient downstream', async () => {
    const res = await post({ content: { type: 'text', text: 'hi' }, recipientDid: BOB });

    expect(res.status).toBe(201);
    expect(h.ensureConversation).toHaveBeenCalledWith(CANONICAL, ALICE, null, BOB);
    expect(h.ensureDmMembers).toHaveBeenCalledWith(CANONICAL, ALICE, BOB);
    expect(h.inserted).toContainEqual(
      expect.objectContaining({
        table: 'messages_v2',
        conversationDid: CANONICAL,
        fromDid: ALICE,
      }),
    );
    expect(h.publish).toHaveBeenCalledWith(
      'message.send',
      expect.objectContaining({ payload: { conversationDid: CANONICAL, messageId: 'msg_1' } }),
    );
  });

  it('defaults a missing recipientDid to null rather than undefined', async () => {
    await post({ content: { type: 'text', text: 'hi' } });

    expect(h.resolveDmConversationTarget).toHaveBeenCalledWith(
      expect.objectContaining({ recipientDid: null }),
    );
    expect(h.ensureConversation).toHaveBeenCalledWith(CANONICAL, ALICE, null, null);
  });
});

describe('POST /chat/api/d/:did/messages — content validation', () => {
  it.each([
    [undefined, 'content is required and must be an object'],
    ['plain string', 'content is required and must be an object'],
  ])('rejects content %s', async (content, error) => {
    const res = await post({ content });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error });
  });

  it('rejects an unknown contentType', async () => {
    const res = await post({ content: { type: 'text' }, contentType: 'hologram' });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'Invalid contentType: hologram' });
  });

  it('answers 500 when the body is not JSON', async () => {
    const res = await POST(
      { json: () => Promise.reject(new Error('bad json')) } as unknown as NextRequest,
      { params: Promise.resolve({ did: BOB }) },
    );

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'Failed to send message' });
  });
});

describe('POST /chat/api/d/:did/messages — composedBy attribution (#1673)', () => {
  it('records the acting agent as composer while the human keeps fromDid', async () => {
    // Jin (the agent) authenticates and presents X-Acting-For: Alice.
    h.requireAuth.mockResolvedValue({
      identity: { id: JIN, tier: 'established', handle: 'jin', actingFor: ALICE, actingForRole: 'agent' },
    });

    const res = await post({ content: { type: 'text', text: 'hi' }, recipientDid: BOB });

    expect(res.status).toBe(201);
    expect(h.inserted).toContainEqual(
      expect.objectContaining({ table: 'messages_v2', fromDid: ALICE, composedBy: JIN }),
    );
  });

  it('returns composedBy on the created message', async () => {
    h.requireAuth.mockResolvedValue({
      identity: { id: JIN, tier: 'established', handle: 'jin', actingFor: ALICE, actingForRole: 'agent' },
    });

    const res = await post({ content: { type: 'text', text: 'hi' } });

    const body = await res.json();
    expect(body.message).toMatchObject({ fromDid: ALICE, composedBy: JIN });
  });

  it('leaves composedBy null for a direct, undelegated message', async () => {
    const res = await post({ content: { type: 'text', text: 'hi' } });

    expect(res.status).toBe(201);
    expect(h.inserted).toContainEqual(
      expect.objectContaining({ table: 'messages_v2', fromDid: ALICE, composedBy: null }),
    );
    await expect(res.json()).resolves.toMatchObject({ message: { composedBy: null } });
  });

  it('leaves composedBy null for group acting-as — impersonation is not transcription', async () => {
    h.requireAuth.mockResolvedValue({
      identity: { id: ALICE, tier: 'established', handle: 'alice', actingAs: 'did:imajin:group:acme' },
    });

    await post({ content: { type: 'text', text: 'hi' } });

    expect(h.inserted).toContainEqual(
      expect.objectContaining({
        table: 'messages_v2',
        fromDid: 'did:imajin:group:acme',
        composedBy: null,
      }),
    );
  });
});

describe('GET /chat/api/d/:did/messages — composedBy attribution (#1673)', () => {
  function get() {
    return GET({ url: `https://node.test/chat/api/d/${CANONICAL}/messages` } as unknown as NextRequest, {
      params: Promise.resolve({ did: CANONICAL }),
    });
  }

  it('surfaces composedBy alongside fromDid in the list response', async () => {
    h.rows.messages_v2 = [
      { id: 'msg_1', conversationDid: CANONICAL, fromDid: ALICE, composedBy: JIN },
      { id: 'msg_2', conversationDid: CANONICAL, fromDid: ALICE, composedBy: null },
    ];

    const res = await get();

    expect(res.status).toBe(200);
    const body = await res.json();
    // Newest-last ordering reverses the rows the query returned.
    expect(body.messages).toEqual([
      expect.objectContaining({ id: 'msg_2', fromDid: ALICE, composedBy: null }),
      expect.objectContaining({ id: 'msg_1', fromDid: ALICE, composedBy: JIN }),
    ]);
  });
});
