import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mocks ───────────────────────────────────────────────────────────────────

const { mockDbSelect, mockDbInsert, mockDbInsertValues, mockSendEmail, mockRateLimit, mockGetClient } = vi.hoisted(() => {
  const mockDbInsertValuesInner = vi.fn(async (..._args: unknown[]) => undefined);
  return {
    mockDbSelect: vi.fn(),
    mockDbInsertValues: mockDbInsertValuesInner,
    mockDbInsert: vi.fn(() => ({ values: (...args: unknown[]) => mockDbInsertValuesInner(...args) })),
    mockSendEmail: vi.fn(async () => ({ success: true } as { success: boolean; error?: string; messageId?: string; audit?: string })),
    mockRateLimit: vi.fn(() => ({ limited: false, retryAfter: 0 })),
    mockGetClient: vi.fn(),
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('host-only email login destinations (#1069)', () => {
  it.each(['jin.imajin.ai', 'dev-jin.imajin.ai'])('keeps the magic link on %s even with a stale public auth URL', async (host) => {
    vi.stubEnv('APP_URL', `https://${host}`);
    vi.stubEnv('NEXT_PUBLIC_AUTH_URL', 'https://auth.imajin.ai');
    const response = await POST(makeReq({ email: 'fake@example.com' }));
    expect(response.status).toBe(200);
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      html: expect.stringContaining(`https://${host}/auth/api/onboard/verify?token=`),
    }));
  });
});

vi.mock('@imajin/logger', () => ({
  withLogger:
    (_service: string, handler: (req: unknown, ctx: { log: unknown; correlationId: string }) => unknown) =>
    (req: unknown) => handler(req, { log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() }, correlationId: 'cor_route_test' }),
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

vi.mock('@imajin/config', () => ({
  corsHeaders: () => ({}),
  rateLimit: mockRateLimit,
  getClientIP: () => '127.0.0.1',
}));

vi.mock('@/src/lib/mail/send', () => ({ sendKernelEmail: mockSendEmail }));

vi.mock('@imajin/db', () => ({
  getClient: mockGetClient,
}));

function selectChain(result: unknown) {
  const chain: Record<string, unknown> = {};
  const self = () => chain;
  chain.from = vi.fn(self);
  chain.where = vi.fn(self);
  chain.limit = vi.fn(async () => result);
  chain.then = (resolve: (v: unknown) => void) => resolve(result);
  return chain;
}

vi.mock('@/src/db', () => ({
  db: {
    select: (...args: unknown[]) => mockDbSelect(...args),
    insert: (...args: unknown[]) => mockDbInsert(...args),
  },
  onboardTokens: {},
  credentials: { did: 'credentials.did', type: 'credentials.type', value: 'credentials.value' },
  identities: { id: 'identities.id' },
  invites: { code: 'invites.code', scopeDid: 'invites.scope_did' },
}));

// ─── Subject ─────────────────────────────────────────────────────────────────

import { POST } from '../route';

// ─── Fixtures ────────────────────────────────────────────────────────────────

function makeReq(body: Record<string, unknown>) {
  return {
    url: 'http://localhost:3000/auth/api/onboard',
    headers: new Headers(),
    json: async () => body,
  } as unknown as Parameters<typeof POST>[0];
}

beforeEach(() => {
  vi.stubEnv('APP_URL', 'https://jin.imajin.ai');
  vi.clearAllMocks();
  mockRateLimit.mockReturnValue({ limited: false, retryAfter: 0 });
  mockDbInsertValues.mockResolvedValue(undefined);
});

describe('POST /api/onboard — invite context threading (#1834 Phase 2)', () => {
  const SCOPE_DID = 'did:imajin:scope-org';
  it.each([
    [undefined, undefined, 900, '15 minutes'],
    ['invite-test', SCOPE_DID, 86400, '24 hours'],
    ['invite-personal', null, 86400, '24 hours'],
  ])('uses source lifetime for invite %s and scope %s', async (inviteCode, scopeDid, seconds, label) => {
    if (inviteCode) mockDbSelect.mockReturnValueOnce(selectChain([{ code: inviteCode, scopeDid }]));
    const start = Date.now();
    const res = await POST(makeReq({ email: 'ttl@example.com', inviteCode }));
    expect((await res.json()).expiresInSeconds).toBe(seconds);
    const row = mockDbInsertValues.mock.calls[0][0] as { expiresAt: Date };
    expect(row.expiresAt.getTime() - start).toBeGreaterThanOrEqual(Number(seconds) * 1000);
    expect(row.expiresAt.getTime() - start).toBeLessThan(Number(seconds) * 1000 + 1000);
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ html: expect.stringContaining(String(label)) }));
  });
  it('preserves named, contextual polling delivery without returning the verification token', async () => {
    const res = await POST(makeReq({
      email: ' Buyer@example.com ', name: ' Buyer ', context: 'access tickets',
      wantPolling: true, redirectUrl: 'https://events.example/tickets',
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true, expiresInSeconds: 900, pollHandle: expect.any(String) });
    expect(mockDbInsertValues).toHaveBeenCalledWith(expect.objectContaining({
      email: 'buyer@example.com', name: 'Buyer', context: 'access tickets',
      redirectUrl: 'https://events.example/tickets', pollHandle: expect.any(String),
    }));
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
      purpose: 'signin', sensitive: true, appDid: undefined, ownerDid: undefined,
      to: 'buyer@example.com', subject: 'Verify your email to access tickets — Imajin',
      html: expect.stringContaining('Hi Buyer,'),
    }));
  });

  it('stores no scopeDid/inviteCode when neither is supplied (backward compatible)', async () => {
    const res = await POST(makeReq({ email: 'plain@example.com' }));

    expect(res.status).toBe(200);
    expect(mockDbInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ scopeDid: null, inviteCode: null }),
    );
  });

  it('threads an explicit scopeDid through unchanged when there is no inviteCode', async () => {
    const res = await POST(makeReq({ email: 'plain@example.com', scopeDid: SCOPE_DID }));

    expect(res.status).toBe(200);
    expect(mockDbInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ scopeDid: SCOPE_DID, inviteCode: null }),
    );
  });

  it('re-resolves scopeDid from the invite row by code, overriding any client-supplied scopeDid', async () => {
    mockDbSelect.mockImplementationOnce(() => selectChain([{ code: 'abc123', scopeDid: SCOPE_DID }]));

    const res = await POST(makeReq({
      email: 'invited@example.com',
      scopeDid: 'did:imajin:client-supplied-should-be-ignored',
      inviteCode: 'abc123',
    }));

    expect(res.status).toBe(200);
    expect(mockDbInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ scopeDid: SCOPE_DID, inviteCode: 'abc123' }),
    );
  });

  it('ignores an unknown invite code rather than blocking onboarding', async () => {
    mockDbSelect.mockImplementationOnce(() => selectChain([])); // invite lookup misses

    const res = await POST(makeReq({ email: 'invited@example.com', inviteCode: 'does-not-exist' }));

    expect(res.status).toBe(200);
    expect(mockDbInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ scopeDid: null, inviteCode: null }),
    );
  });
});

describe('POST /api/onboard — post-delivery audit safety', () => {
  it.each([null, 42, '', 'invalid'])('rejects invalid email %s before persistence or delivery', async email => {
    const res = await POST(makeReq({ email }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Valid email required', code: 'ONBOARD_INVALID_EMAIL', correlationId: 'cor_route_test',
    });
    expect(mockDbInsertValues).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it.each([1, 2])('rejects rate limit boundary %s before persistence or delivery', async call => {
    if (call === 2) mockRateLimit.mockReturnValueOnce({ limited: false, retryAfter: 0 });
    mockRateLimit.mockReturnValueOnce({ limited: true, retryAfter: 60 });
    const res = await POST(makeReq({ email: 'rate@example.test' }));
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: 'ONBOARD_RATE_LIMITED', correlationId: 'cor_route_test' });
    expect(mockDbInsertValues).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('returns check-your-email success with a pending marker without leaking token or provider ID', async () => {
    mockSendEmail.mockResolvedValueOnce({
      success: true, audit: 'pending', messageId: 'provider-private-fixture',
    });
    const res = await POST(makeReq({ email: 'plain@example.com', wantPolling: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      sent: true, audit: 'pending', expiresInSeconds: 900, pollHandle: expect.any(String),
    });
    expect(mockSendEmail).toHaveBeenCalledOnce();
  });
  it('keeps ordinary provider failures generic without asserting post-delivery state', async () => {
    mockSendEmail.mockResolvedValueOnce({ success: false, error: 'provider-private-fixture' });
    const res = await POST(makeReq({ email: 'plain@example.com' }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Failed to send verification email', code: 'ONBOARD_EMAIL_DELIVERY_FAILED', correlationId: 'cor_route_test' });
  });
});

describe('POST /api/onboard — login mode security (#1871)', () => {
  const SOFT_DID = 'did:imajin:soft-user';
  const HARD_DID = 'did:imajin:hard-user';

  it('sends magic link for an existing soft-DID credential', async () => {
    mockDbSelect.mockImplementationOnce(() => selectChain([{ did: SOFT_DID }]));
    mockDbSelect.mockImplementationOnce(() => selectChain([{ tier: 'soft' }]));

    const res = await POST(makeReq({ email: 'soft@example.com', mode: 'login' }));

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.sent).toBe(true);
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'signin' }));
  });

  it('rejects hard DIDs before writing any onboard token', async () => {
    mockDbSelect.mockImplementationOnce(() => selectChain([{ did: HARD_DID }]));
    mockDbSelect.mockImplementationOnce(() => selectChain([{ tier: 'preliminary' }]));

    const res = await POST(makeReq({ email: 'hard@example.com', mode: 'login' }));

    expect(res.status).toBe(403);
    // No token should have been inserted — the hardDid check blocks before that.
    expect(mockDbInsertValues).not.toHaveBeenCalled();
  });

  it('profile fallback is read-only and does not insert a credential (#1871)', async () => {
    // No credential hit …
    mockDbSelect.mockImplementationOnce(() => selectChain([]));
    // … but profile.profiles has a row — return it via the raw-sql mock.
    mockGetClient.mockReturnValueOnce(() => Promise.resolve([{ did: SOFT_DID }]));
    // Identity tier lookup
    mockDbSelect.mockImplementationOnce(() => selectChain([{ tier: 'soft' }]));

    const res = await POST(makeReq({ email: 'profile-only@example.com', mode: 'login' }));

    expect(res.status).toBe(200);
    // The credential table must never have been written to in login resolution.
    const credentialInserts = mockDbInsertValues.mock.calls.filter(
      (call) => call[0]?.type === 'email',
    );
    expect(credentialInserts).toHaveLength(0);
  });

  it('enumerate-protects unknown emails in login mode (no inserts, still 200)', async () => {
    mockDbSelect.mockImplementationOnce(() => selectChain([]));
    mockGetClient.mockReturnValueOnce(() => Promise.resolve([]));

    const res = await POST(makeReq({ email: 'unknown@example.com', mode: 'login' }));

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.sent).toBe(true);
    // No onboard token should have been written for an unknown email.
    expect(mockDbInsertValues).not.toHaveBeenCalled();
  });
});
