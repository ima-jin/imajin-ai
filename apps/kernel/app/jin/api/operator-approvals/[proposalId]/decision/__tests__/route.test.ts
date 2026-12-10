/**
 * Tests for POST /jin/api/operator-approvals/:proposalId/decision (#2059,
 * generalized decision vocabulary #2152).
 *
 * Covers the full acceptance list: operator approve/reject, non-operator
 * and agent (`X-Acting-For`) rejection, unknown-proposal 404, and bad-body
 * 400. `isOperatorIdentity` runs for real here (only `getOperatorDid` is
 * mocked) so these tests exercise the actual load-bearing auth check, not
 * a stand-in.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('@/src/lib/notify/reach-approval-authority', () => ({ reachActAsPrincipal: vi.fn().mockResolvedValue(null) }));
import {
  OPERATOR_DID,
  OTHER_HUMAN_DID,
  GROUP_DID,
  PROPOSAL_ID,
  operatorIdentity,
  otherHumanIdentity,
  agentActingForOperatorIdentity,
  operatorActingAsGroupIdentity,
  pendingApprovalCard,
} from '@/src/lib/notify/__tests__/operator-approvals-test-helpers';

// ─── Mocks ───────────────────────────────────────────────────────────────────

const { mockRequireAuth, mockGetOperatorDid, mockDecide, mockExecuteVaultApproval, mockExecuteAccessApproval, mockExecuteGithubApproval, mockExecuteAppsServiceScopesApproval, mockExecuteAppSecretsApproval, mockExecuteAppsFeaturedApproval } = vi.hoisted(() => ({
  mockRequireAuth: vi.fn(),
  mockGetOperatorDid: vi.fn(),
  mockDecide: vi.fn(),
  mockExecuteVaultApproval: vi.fn(),
  mockExecuteAccessApproval: vi.fn(),
  mockExecuteGithubApproval: vi.fn(),
  mockExecuteAppsServiceScopesApproval: vi.fn(),
  mockExecuteAppSecretsApproval: vi.fn(),
  mockExecuteAppsFeaturedApproval: vi.fn(),
}));

// #2359: `act-as-guard.ts` calls the real `isUnderActAs`/`resolveActingDid`,
// so the narrow mock keeps the actual implementations rather than standing
// them in — the guard under test must not be able to pass against a
// re-implementation of the very precedence rule it depends on.
vi.mock('@imajin/auth', async () => {
  const actual = await vi.importActual<typeof import('@imajin/auth')>('@imajin/auth');
  return { ...actual, requireAuth: mockRequireAuth };
});

describe('app-secret explicit dispatch', () => {
  it.each(['sync', 'generate', 'set', 'rotate', 'revoke'])('dispatches apps:secrets-%s only after approval', async (action) => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({ status: 'approved', source: 'apps', kind: `apps:secrets-${action}` }) });
    const response = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(mockExecuteAppSecretsApproval).toHaveBeenCalledTimes(1);
    expect(mockExecuteVaultApproval).not.toHaveBeenCalled();
    expect(mockExecuteAppsServiceScopesApproval).not.toHaveBeenCalled();
    const body = await response.json();
    expect(body.data.names).toEqual(['SESSION_SECRET']);
    expect(body.data.value).toBeUndefined();
  });
  it('never dispatches a rejected secret proposal', async () => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({ status: 'denied', source: 'apps', kind: 'apps:secrets-rotate' }) });
    await POST(makeReq({ decision: 'reject' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(mockExecuteAppSecretsApproval).not.toHaveBeenCalled();
  });
  it('refuses unknown app kinds rather than falling through to provisioning', async () => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({ status: 'approved', source: 'apps', kind: 'apps:unknown' }) });
    const body = await (await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID))).json();
    expect(body.executionError).toContain('Unrecognized apps proposal kind');
    expect(mockExecuteAppSecretsApproval).not.toHaveBeenCalled();
  });
});

vi.mock('@/src/lib/vault/approvals-execution', () => ({
  executeVaultApproval: mockExecuteVaultApproval,
}));

const mockExecuteCloudflareApproval = vi.hoisted(() => vi.fn());
vi.mock('@/src/lib/cloudflare/approvals', () => ({
  executeCloudflareApproval: mockExecuteCloudflareApproval,
}));

describe('Cloudflare approval execution bridge', () => {
  it('dispatches an approved plan and never reveals credential or execution data', async () => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({
      source: 'cloudflare', kind: 'cloudflare:bulk-proxy', status: 'approved',
    }) });
    mockExecuteCloudflareApproval.mockResolvedValueOnce({ ok: true });
    const response = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(mockExecuteCloudflareApproval).toHaveBeenCalledTimes(1);
    expect((await response.json()).data).toBeUndefined();
  });
  it.each(['reject', 'withdrawn'])('never executes a %s decision', async decision => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({
      source: 'cloudflare', kind: 'cloudflare:bulk-proxy',
    }) });
    await POST(makeReq({ decision }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(mockExecuteCloudflareApproval).not.toHaveBeenCalled();
  });
  it('reports a sanitized execution refusal without changing the recorded decision', async () => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({
      source: 'cloudflare', kind: 'cloudflare:cache-set', status: 'approved',
    }) });
    mockExecuteCloudflareApproval.mockResolvedValueOnce({ ok: false, error: 'Plan unavailable' });
    const response = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(await response.json()).toMatchObject({ executionError: 'Plan unavailable', approval: { status: 'approved' } });
  });
});

vi.mock('@/src/lib/access/approvals-execution', () => ({
  executeAccessApproval: mockExecuteAccessApproval,
}));

vi.mock('@/src/lib/apps/service-scopes', () => ({
  executeAppsServiceScopesApproval: mockExecuteAppsServiceScopesApproval,
}));
vi.mock('@/src/lib/apps/featured', () => ({
  executeAppsFeaturedApproval: mockExecuteAppsFeaturedApproval,
}));
vi.mock('@/src/lib/apps/secrets-operator', () => ({
  executeAppSecretsApproval: mockExecuteAppSecretsApproval,
}));
const mockExecuteAppReinstateApproval = vi.hoisted(() => vi.fn());
vi.mock('@/src/lib/apps/reinstate', () => ({
  executeAppReinstateApproval: mockExecuteAppReinstateApproval,
}));

describe('apps:reinstate execution bridge', () => {
  it.each(['approve', 'reject', 'withdrawn'])('executes only the approve decision, not %s alternatives', async decision => {
    mockExecuteAppReinstateApproval.mockResolvedValueOnce({ ok: true, data: { appDid: 'did:imajin:app', attestationId: 'att_restore' } });
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({
      status: decision === 'approve' ? 'approved' : 'denied', source: 'apps', kind: 'apps:reinstate',
    }) });
    const response = await POST(makeReq({ decision }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(mockExecuteAppReinstateApproval).toHaveBeenCalledTimes(decision === 'approve' ? 1 : 0);
    expect(mockExecuteAppSecretsApproval).not.toHaveBeenCalled();
    if (decision === 'approve') expect(await response.json()).toMatchObject({ data: { attestationId: 'att_restore' } });
  });
});

vi.mock('@/src/lib/github/approvals-execution', () => ({
  executeGithubApproval: mockExecuteGithubApproval,
  GITHUB_SOURCE: 'github',
}));

vi.mock('@/src/lib/kernel/cors', () => ({
  corsHeaders: () => new Headers(),
  corsOptions: () => new Response(null, { status: 204 }),
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

// operator-approvals.ts imports node-identity.ts, which calls getClient() at
// module scope (requires DATABASE_URL). Stub it so importOriginal() below can
// load the real (pure) validator/isOperatorIdentity code without a DB.
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeSelfInfo: vi.fn() }));

// operator-countersign.ts (imported directly by the route for the real,
// pure parseOperatorSignature) imports `db`/`identities` from `@/src/db` at
// module scope, and `@/src/db`'s own index.ts calls `createDb()` — requires
// DATABASE_URL — at ITS module scope. Nothing in this route test ever
// calls verifyOperatorCountersignature (that's the service's job, fully
// mocked below), so a bare stub is enough to satisfy the import graph.
vi.mock('@/src/db', () => ({ db: {}, identities: {} }));

vi.mock('@/src/lib/notify/operator-approvals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/lib/notify/operator-approvals')>();
  return { ...actual, getOperatorDid: mockGetOperatorDid };
});

vi.mock('@/src/lib/notify/operator-approvals-service', () => ({
  decideOperatorApproval: mockDecide,
}));

// ─── Subject ──────────────────────────────────────────────────

import { POST, OPTIONS } from '../route';

function makeReq(body: unknown): Request {
  return new Request(`https://test.imajin.ai/jin/api/operator-approvals/${PROPOSAL_ID}/decision`, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function paramsFor(id: string) {
  return { params: Promise.resolve({ proposalId: id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetOperatorDid.mockResolvedValue(OPERATOR_DID);
  mockRequireAuth.mockResolvedValue({ identity: operatorIdentity() });
  mockDecide.mockResolvedValue({ ok: true, card: pendingApprovalCard({ status: 'approved' }) });
  mockExecuteVaultApproval.mockResolvedValue({ ok: true });
  mockExecuteAccessApproval.mockResolvedValue({ ok: true, data: { bearer: 'plaintext-bearer', bearerId: 'dgb_1', expiresAt: '2026-04-01T00:00:00.000Z', hardCapAt: '2026-04-15T00:00:00.000Z' } });
  mockExecuteGithubApproval.mockResolvedValue({ ok: true });
  mockExecuteAppsServiceScopesApproval.mockResolvedValue({ ok: true, data: { appDid: 'did:imajin:app', action: 'grant', approvedServiceScopes: ['identity:write'] } });
  mockExecuteAppSecretsApproval.mockResolvedValue({ ok: true, data: { appDid: 'did:imajin:fake-app', action: 'sync', names: ['SESSION_SECRET'] } });
  mockExecuteAppsFeaturedApproval.mockResolvedValue({ ok: true, data: { appDid: 'did:imajin:app', featured: true } });
});

describe('apps:featured execution bridge', () => {
  it.each(['reject', 'withdrawn'])('never executes for %s decisions', async (decision) => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({ source: 'apps', kind: 'apps:featured' }) });
    await POST(makeReq({ decision }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(mockExecuteAppsFeaturedApproval).not.toHaveBeenCalled();
  });
  it('dispatches only approved featured proposals and returns metadata, not provisioning', async () => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({ status: 'approved', source: 'apps', kind: 'apps:featured' }) });
    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(mockExecuteAppsFeaturedApproval).toHaveBeenCalledTimes(1);
    expect(mockExecuteAppsServiceScopesApproval).not.toHaveBeenCalled();
    expect(await res.json()).toMatchObject({ data: { appDid: 'did:imajin:app', featured: true } });
  });
  it('surfaces a missing countersignature as executionError with no data', async () => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({ status: 'approved', source: 'apps', kind: 'apps:featured' }) });
    mockExecuteAppsFeaturedApproval.mockResolvedValueOnce({ ok: false, error: 'Countersignature required' });
    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    const body = await res.json();
    expect(body.executionError).toBe('Countersignature required');
    expect(body.data).toBeUndefined();
  });
  it('does not execute when the approval service rejects the caller or signature', async () => {
    mockDecide.mockResolvedValueOnce({ ok: false, error: 'Invalid countersignature', status: 400 });
    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(res.status).toBe(400);
    expect(mockExecuteAppsFeaturedApproval).not.toHaveBeenCalled();
  });
});

describe('OPTIONS /jin/api/operator-approvals/:proposalId/decision', () => {
  it('delegates to the shared CORS preflight handler', async () => {
    const res = await OPTIONS(makeReq({}) as Parameters<typeof OPTIONS>[0]);
    expect(res.status).toBe(204);
  });
});

describe('POST /jin/api/operator-approvals/:proposalId/decision (#2059)', () => {
  it('passes the complete command wish unchanged to the existing decision service', async () => {
    const sessionCommand = { type: 'session.approve', commandId: 'command', payload: { loopId: 'loop', approvalId: 'native', kind: 'exec' }, countersignature: { sig: 'wish' } };
    const response = await POST(makeReq({ decision: 'approve', sessionCommand }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(response.status).toBe(200);
    expect(mockDecide).toHaveBeenCalledWith(expect.objectContaining({ operatorDid: OPERATOR_DID, sessionCommand }));
  });
  it('returns 401 when unauthenticated', async () => {
    mockRequireAuth.mockResolvedValueOnce({ error: 'Unauthorized', status: 401 });
    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(res.status).toBe(401);
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it('approves and returns the signed card, calling the service as the operator DID', async () => {
    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

    expect(mockDecide).toHaveBeenCalledWith(expect.objectContaining({
      proposalId: PROPOSAL_ID,
      operatorDid: OPERATOR_DID,
      decision: 'approve',
      mode: undefined,
      reason: undefined,
    }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { approval: { status: string } };
    expect(body.approval.status).toBe('approved');
  });

  it('rejects and forwards the reject decision with an optional reason', async () => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({ status: 'denied' }) });

    const res = await POST(
      makeReq({ decision: 'reject', reason: 'not tonight' }) as Parameters<typeof POST>[0],
      paramsFor(PROPOSAL_ID),
    );

    expect(mockDecide).toHaveBeenCalledWith(expect.objectContaining({
      proposalId: PROPOSAL_ID,
      operatorDid: OPERATOR_DID,
      decision: 'reject',
      mode: undefined,
      reason: 'not tonight',
    }));
    const body = (await res.json()) as { approval: { status: string } };
    expect(body.approval.status).toBe('denied');
  });

  it('forwards an optional opaque mode alongside the decision (#2152)', async () => {
    const res = await POST(
      makeReq({ decision: 'approve', mode: 'allow-once' }) as Parameters<typeof POST>[0],
      paramsFor(PROPOSAL_ID),
    );

    expect(mockDecide).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'approve', mode: 'allow-once' }),
    );
    expect(res.status).toBe(200);
  });

  it('rejects a mode longer than 128 chars', async () => {
    const res = await POST(
      makeReq({ decision: 'approve', mode: 'x'.repeat(129) }) as Parameters<typeof POST>[0],
      paramsFor(PROPOSAL_ID),
    );

    expect(res.status).toBe(400);
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it('forwards a withdrawn decision', async () => {
    mockDecide.mockResolvedValueOnce({ ok: true, card: pendingApprovalCard({ status: 'withdrawn' }) });

    const res = await POST(makeReq({ decision: 'withdrawn' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

    expect(mockDecide).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'withdrawn' }),
    );
    expect(res.status).toBe(200);
  });

  it('decides as the REAL session DID and forwards the service 403 when the proposal is not addressed to them (#2723)', async () => {
    mockRequireAuth.mockResolvedValueOnce({ identity: otherHumanIdentity() });
    mockDecide.mockResolvedValueOnce({ ok: false, error: 'This proposal is not addressed to you', status: 403 });

    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

    expect(res.status).toBe(403);
    expect(mockDecide).toHaveBeenCalledWith(expect.objectContaining({ operatorDid: OTHER_HUMAN_DID }));
    expect(mockExecuteGithubApproval).not.toHaveBeenCalled();
  });

  it("rejects @jin acting for the operator via X-Acting-For with 403 (#2059 acceptance (d), the load-bearing rule)", async () => {
    mockRequireAuth.mockResolvedValueOnce({ identity: agentActingForOperatorIdentity() });

    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

    expect(res.status).toBe(403);
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it('never consults the node operator DID — decide is addressee-based, so a connector owner needs no operator configured (#2723)', async () => {
    mockGetOperatorDid.mockResolvedValue(null);
    mockRequireAuth.mockResolvedValueOnce({ identity: otherHumanIdentity() });

    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

    expect(res.status).toBe(200);
    expect(mockDecide).toHaveBeenCalledWith(expect.objectContaining({ operatorDid: OTHER_HUMAN_DID }));
    expect(mockGetOperatorDid).not.toHaveBeenCalled();
  });

  // #2359: the confirm rail is self-only. `isOperatorIdentity` alone only
  // ever excluded `actingFor`, so the operator's OWN session carrying the
  // IdentitySwitcher's `x-acting-as` cookie still satisfied it and
  // countersigned writes while wearing somebody else's identity.
  describe('act-as must not reach the confirm rail (#2359)', () => {
    it('refuses an approve from an operator session under act-as with 403 act_as_not_permitted', async () => {
      mockRequireAuth.mockResolvedValueOnce({ identity: operatorActingAsGroupIdentity() });

      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(res.status).toBe(403);
      const body = (await res.json()) as { code: string; sessionDid: string; actingDid: string };
      expect(body.code).toBe('act_as_not_permitted');
      expect(body.sessionDid).toBe(OPERATOR_DID);
      expect(body.actingDid).toBe(GROUP_DID);
      expect(mockDecide).not.toHaveBeenCalled();
    });

    it('refuses a deny (reject) from an operator session under act-as with the same 403', async () => {
      mockRequireAuth.mockResolvedValueOnce({ identity: operatorActingAsGroupIdentity() });

      const res = await POST(makeReq({ decision: 'reject' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(res.status).toBe(403);
      const body = (await res.json()) as { code: string };
      expect(body.code).toBe('act_as_not_permitted');
      expect(mockDecide).not.toHaveBeenCalled();
    });

    it('refuses a withdraw from an operator session under act-as', async () => {
      mockRequireAuth.mockResolvedValueOnce({ identity: operatorActingAsGroupIdentity() });

      const res = await POST(makeReq({ decision: 'withdrawn' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(res.status).toBe(403);
      expect(mockDecide).not.toHaveBeenCalled();
    });

    it('refuses before the operator DID is even resolved — the refusal leaks nothing about the proposal', async () => {
      mockRequireAuth.mockResolvedValueOnce({ identity: operatorActingAsGroupIdentity() });

      await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockGetOperatorDid).not.toHaveBeenCalled();
    });

    it('still lets the operator’s own un-borrowed session approve (the guard is act-as-shaped, not a blanket lock)', async () => {
      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(res.status).toBe(200);
      expect(mockDecide).toHaveBeenCalledWith(expect.objectContaining({ operatorDid: OPERATOR_DID }));
    });
  });

  it('returns 400 for a malformed JSON body', async () => {
    const res = await POST(makeReq('not json') as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(res.status).toBe(400);
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it("returns 400 when decision is not one of 'approve' | 'reject' | 'withdrawn'", async () => {
    const res = await POST(makeReq({ decision: 'maybe' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(res.status).toBe(400);
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it("returns 400 for the retired legacy 'deny' decision value (#2152 widened the vocabulary to 'reject')", async () => {
    const res = await POST(makeReq({ decision: 'deny' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(res.status).toBe(400);
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it('propagates a 404 for an unknown proposal', async () => {
    mockDecide.mockResolvedValueOnce({ ok: false, error: 'Proposal not found', status: 404 });
    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(res.status).toBe(404);
  });

  it("propagates a 409 when withdraw is attempted outside pending-apply (#2059 acceptance (f))", async () => {
    mockDecide.mockResolvedValueOnce({
      ok: false,
      error: 'Proposal is not awaiting this decision (status: applied)',
      status: 409,
    });
    const res = await POST(makeReq({ decision: 'withdrawn' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));
    expect(res.status).toBe(409);
  });

  it('returns 500 without leaking the failure detail when decideOperatorApproval throws', async () => {
    mockDecide.mockRejectedValueOnce(new Error('db unavailable'));

    const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('Failed to record decision');
    expect(body.error).not.toContain('db unavailable');
  });

  // #2082: the route shape-validates operatorSignature/decidedAt and passes
  // them through unchanged — cryptographic verification is the service's job.
  describe('operatorSignature (#2082)', () => {
    const VALID_SIG = { keyId: 'a'.repeat(64), alg: 'ed25519', sig: 'b'.repeat(128) };
    const DECIDED_AT = '2026-09-10T18:00:00.000Z';

    it('passes a well-shaped operatorSignature + decidedAt through to the service', async () => {
      const res = await POST(
        makeReq({ decision: 'approve', operatorSignature: VALID_SIG, decidedAt: DECIDED_AT }) as Parameters<typeof POST>[0],
        paramsFor(PROPOSAL_ID),
      );

      expect(mockDecide).toHaveBeenCalledWith(
        expect.objectContaining({ operatorSignature: VALID_SIG, decidedAt: DECIDED_AT }),
      );
      expect(res.status).toBe(200);
    });

    it('rejects (400) a malformed operatorSignature without calling the service', async () => {
      const res = await POST(
        makeReq({ decision: 'approve', operatorSignature: { keyId: 'too-short', alg: 'ed25519', sig: 'b'.repeat(128) } }) as Parameters<typeof POST>[0],
        paramsFor(PROPOSAL_ID),
      );

      expect(res.status).toBe(400);
      expect(mockDecide).not.toHaveBeenCalled();
    });

    it('rejects (400) an operatorSignature with no decidedAt without calling the service', async () => {
      const res = await POST(
        makeReq({ decision: 'approve', operatorSignature: VALID_SIG }) as Parameters<typeof POST>[0],
        paramsFor(PROPOSAL_ID),
      );

      expect(res.status).toBe(400);
      expect(mockDecide).not.toHaveBeenCalled();
    });

    it('omits operatorSignature/decidedAt from the service call when neither is supplied (unchanged pre-#2082 shape)', async () => {
      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockDecide).toHaveBeenCalledWith({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        mode: undefined,
        reason: undefined,
        operatorSignature: undefined,
        decidedAt: undefined,
        identity: operatorIdentity(),
        replyMessage: undefined,
        sessionCommand: undefined,
      });
      expect(res.status).toBe(200);
    });

    it('propagates a 400 from the service when it rejects the countersignature (e.g. required-but-missing, or invalid)', async () => {
      mockDecide.mockResolvedValueOnce({ ok: false, error: 'Operator countersignature is required on this node', status: 400 });

      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('Operator countersignature is required on this node');
    });
  });

  // #2247: approving a vault:* proposal is the signing event for the actual
  // vault mutation, executed right after the decision is recorded.
  describe('vault proposal execution bridge (#2247)', () => {
    it('calls executeVaultApproval when a vault-sourced proposal is approved', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'approved', source: 'vault', kind: 'vault:mint' }),
      });

      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockExecuteVaultApproval).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { executionError?: string };
      expect(body.executionError).toBeUndefined();
    });

    it('does not execute for a reject decision on a vault-sourced proposal', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'denied', source: 'vault', kind: 'vault:mint' }),
      });

      const res = await POST(makeReq({ decision: 'reject' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockExecuteVaultApproval).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
    });

    it('does not execute for an approved proposal from a non-vault source', async () => {
      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockExecuteVaultApproval).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
    });

    it('surfaces an execution failure as executionError without failing the request or un-recording the decision', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'approved', source: 'vault', kind: 'vault:mint' }),
      });
      mockExecuteVaultApproval.mockResolvedValueOnce({ ok: false, error: 'vault:mint proposal is missing purpose/requesterDid' });

      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(res.status).toBe(200);
      const body = (await res.json()) as { approval: { status: string }; executionError?: string };
      expect(body.approval.status).toBe('approved');
      expect(body.executionError).toBe('vault:mint proposal is missing purpose/requesterDid');
    });
  });

  // #2252: approving an access:* proposal (a delegate-grant bearer knock)
  // is the signing event for the bearer mint, executed right after the
  // decision is recorded — mirrors the vault bridge above, but ALSO returns
  // the freshly minted bearer plaintext exactly once via `data`.
  describe('access proposal execution bridge (#2252)', () => {
    it('calls executeAccessApproval when an access-sourced proposal is approved and returns data.bearer', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'approved', source: 'access', kind: 'access:bearer-grant' }),
      });

      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockExecuteAccessApproval).toHaveBeenCalledTimes(1);
      expect(mockExecuteVaultApproval).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data?: { bearer: string }; executionError?: string };
      expect(body.data?.bearer).toBe('plaintext-bearer');
      expect(body.executionError).toBeUndefined();
    });

    it('does not execute for a reject decision on an access-sourced proposal', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'denied', source: 'access', kind: 'access:bearer-grant' }),
      });

      const res = await POST(makeReq({ decision: 'reject' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockExecuteAccessApproval).not.toHaveBeenCalled();
      const body = (await res.json()) as { data?: unknown };
      expect(body.data).toBeUndefined();
      expect(res.status).toBe(200);
    });

    it('surfaces an access execution failure as executionError, with no data, without failing the request', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'approved', source: 'access', kind: 'access:bearer-grant' }),
      });
      mockExecuteAccessApproval.mockResolvedValueOnce({ ok: false, error: 'Delegate-grant knock has expired' });

      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(res.status).toBe(200);
      const body = (await res.json()) as { executionError?: string; data?: unknown };
      expect(body.executionError).toBe('Delegate-grant knock has expired');
      expect(body.data).toBeUndefined();
    });
  });

  // #2711: apps:service-scopes rides the same rail as apps:provision but runs its own executor.
  describe('apps:service-scopes execution bridge (#2711)', () => {
    const serviceScopesCard = (status: string) =>
      pendingApprovalCard({ status, source: 'apps', kind: 'apps:service-scopes' });

    it('calls executeAppsServiceScopesApproval when the proposal is approved and returns its data', async () => {
      mockDecide.mockResolvedValueOnce({ ok: true, card: serviceScopesCard('approved') });

      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockExecuteAppsServiceScopesApproval).toHaveBeenCalledTimes(1);
      const body = (await res.json()) as { data?: { approvedServiceScopes: string[] }; executionError?: string };
      expect(body.data?.approvedServiceScopes).toEqual(['identity:write']);
      expect(body.executionError).toBeUndefined();
    });

    it('does not execute for a reject decision', async () => {
      mockDecide.mockResolvedValueOnce({ ok: true, card: serviceScopesCard('denied') });

      const res = await POST(makeReq({ decision: 'reject' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockExecuteAppsServiceScopesApproval).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
    });

    it('surfaces an execution failure (e.g. no countersignature) as executionError', async () => {
      mockDecide.mockResolvedValueOnce({ ok: true, card: serviceScopesCard('approved') });
      mockExecuteAppsServiceScopesApproval.mockResolvedValueOnce({ ok: false, error: 'apps:service-scopes requires a countersigned operator decision' });

      const res = await POST(makeReq({ decision: 'approve' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(res.status).toBe(200);
      const body = (await res.json()) as { executionError?: string; data?: unknown };
      expect(body.executionError).toBe('apps:service-scopes requires a countersigned operator decision');
      expect(body.data).toBeUndefined();
    });
  });

  // #2293: github's ledger must stay in sync on EVERY decision (unlike
  // vault/access, which are only ever consulted on 'approve').
  describe('github proposal execution bridge (#2293)', () => {
    it('calls executeGithubApproval with the mode on an approve decision', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'approved', source: 'github', kind: 'github:append' }),
      });

      const res = await POST(
        makeReq({ decision: 'approve', mode: '5m' }) as Parameters<typeof POST>[0],
        paramsFor(PROPOSAL_ID),
      );

      expect(mockExecuteGithubApproval).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'github', kind: 'github:append' }),
        'approve',
        '5m',
      );
      expect(mockExecuteVaultApproval).not.toHaveBeenCalled();
      expect(res.status).toBe(200);
    });

    it('calls executeGithubApproval on a reject decision (unlike vault/access)', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'denied', source: 'github', kind: 'github:append' }),
      });

      const res = await POST(makeReq({ decision: 'reject' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockExecuteGithubApproval).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'github' }),
        'reject',
        undefined,
      );
      expect(res.status).toBe(200);
    });

    it('calls executeGithubApproval on a withdrawn decision', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'withdrawn', source: 'github', kind: 'github:mutate' }),
      });

      const res = await POST(makeReq({ decision: 'withdrawn' }) as Parameters<typeof POST>[0], paramsFor(PROPOSAL_ID));

      expect(mockExecuteGithubApproval).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'github', kind: 'github:mutate' }),
        'withdrawn',
        undefined,
      );
      expect(res.status).toBe(200);
    });

    it('surfaces a github ledger-sync failure as executionError without failing the request', async () => {
      mockDecide.mockResolvedValueOnce({
        ok: true,
        card: pendingApprovalCard({ status: 'approved', source: 'github', kind: 'github:append' }),
      });
      mockExecuteGithubApproval.mockResolvedValueOnce({ ok: false, error: "mode must be one of 'single', '5m', '24h'" });

      const res = await POST(
        makeReq({ decision: 'approve', mode: 'forever' }) as Parameters<typeof POST>[0],
        paramsFor(PROPOSAL_ID),
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as { executionError?: string };
      expect(body.executionError).toBe("mode must be one of 'single', '5m', '24h'");
    });
  });
});
