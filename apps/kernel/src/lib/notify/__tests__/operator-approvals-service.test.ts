/**
 * Tests for the operator-approvals lifecycle service (#2059): the proposal
 * state machine (pending -> approved|denied; approved -> withdrawn|applied),
 * the signed decision attestation, and the `operator.approval.decided`
 * bus publish.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ZodError } from 'zod';
import {
  AGENT_DID,
  CONNECTOR_OWNER_DID,
  OPERATOR_DID,
  PROPOSAL_ID,
  githubProposalDetail,
  pendingApprovalCard,
} from './operator-approvals-test-helpers';

// ─── Mocks ───────────────────────────────────────────────────────────────────

const {
  mockSelectLimit,
  mockInsertValues,
  mockUpdateWhere,
  mockPublish,
  mockSignSync,
  mockVerifyOperatorCountersignature,
  mockIsOperatorCountersignRequired,
  mockEffectiveContentHash,
  mockPushWebNotificationToOperator,
} = vi.hoisted(() => ({
  mockSelectLimit: vi.fn(),
  mockInsertValues: vi.fn().mockResolvedValue(undefined),
  mockUpdateWhere: vi.fn().mockResolvedValue(undefined),
  mockPublish: vi.fn().mockResolvedValue(undefined),
  mockSignSync: vi.fn(() => 'sig_fake'),
  mockVerifyOperatorCountersignature: vi.fn(),
  // #2082: default OFF, same as production default — individual tests flip
  // this on to exercise the "kernel-forged decision" rejection path.
  mockIsOperatorCountersignRequired: vi.fn(() => false),
  // #2294: delegates to the REAL effectiveContentHash by default (wired up
  // in the `../operator-approvals` mock factory below, once the real module
  // is available) — only the "fail-closed" test overrides this to throw.
  mockEffectiveContentHash: vi.fn(),
  // #2291: the web-push fan-out module has its own dedicated test suite
  // (web-push.test.ts) — here it's just a spy confirming
  // recordApprovalRequested invokes it (and with what), never the real
  // vault/web-push machinery.
  mockPushWebNotificationToOperator: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../operator-approval-session-outcome', () => ({ readApprovalSessionOutcome: native.outcome }));
import { SessionCommandError } from '../../jin/session-commands';

vi.mock('@/src/db', () => ({
  db: {
    select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: mockSelectLimit }) }) })),
    insert: vi.fn(() => ({ values: mockInsertValues })),
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: (...args: unknown[]) => {
      const result = mockUpdateWhere(...args);
      return Object.assign(result, { returning: async () => { await result; return native.returning(); } });
    } })) })),
    transaction: (...args: unknown[]) => native.transaction(...args),
  },
  operatorApprovals: {
    proposalId: 'proposal_id',
    operatorDid: 'operator_did',
    detail: 'detail',
    source: 'source',
    status: 'status',
    createdAt: 'created_at',
  },
}));

vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (...args: unknown[]) => ({ eq: args }),
  desc: (...args: unknown[]) => ({ desc: args }),
  or: (...args: unknown[]) => ({ or: args }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ sql: [...strings], values }),
  inArray: (...args: unknown[]) => ({ inArray: args }),
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

// Real `canonicalize` (not a trivial JSON.stringify stand-in) so the hash
// this test file's `pendingApprovalCard` fixture computes and the hash
// `effectiveContentHash`/`computeApprovalContentHash` (loaded for real via
// the `../operator-approvals` importOriginal mock below) compute can never
// silently diverge.
vi.mock('@imajin/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@imajin/auth')>();
  return {
    canonicalize: actual.canonicalize,
    crypto: { signSync: mockSignSync },
    SIGNED_MESSAGE_MAX_AGE: 5 * 60 * 1000,
    FUTURE_TOLERANCE: 30 * 1000,
  };
});
const bridgeVerifier = vi.hoisted(() => vi.fn());
vi.mock('../operator-approval-bridge', () => ({ verifyApprovalBridge: bridgeVerifier }));

describe('verified native approvals: one command execution rail', () => {
  const binding = { loopId: 'loop_native', principalDid: OPERATOR_DID, agentDid: AGENT_DID, approvalId: 'oc_approval_1' };
  const frame = {
    type: 'session.approve', commandId: 'command_native', principal: OPERATOR_DID, to: AGENT_DID,
    issuer: 'did:imajin:kernel', issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    payload: { loopId: binding.loopId, approvalId: binding.approvalId, kind: 'exec' },
    signature: { keyId: 'kernel', alg: 'ed25519', sig: 'grant' },
    countersignature: { keyId: 'principal', alg: 'ed25519', sig: 'wish' },
  };
  const params = { proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' as const, sessionCommand: frame };

  beforeEach(() => {
    native.binding.mockResolvedValue(binding);
    native.verify.mockResolvedValue(frame);
    mockSelectLimit.mockResolvedValue([execCommandRow()]);
  });
  it.each([true, false])('projects bridge verification %j without leaking native addressing', async verified => {
    const { db } = await import('@/src/db');
    const bridge = { degraded: true, reason: 'grant expired', fix: '/auth/agents' };
    const nativeRow = execCommandRow({ detail: execCommandDetail({ bridge, sourceRevision: 'revision-1' }) });
    bridgeVerifier.mockResolvedValueOnce(verified);
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ orderBy: vi.fn().mockResolvedValue([nativeRow]) }) }),
    } as unknown as ReturnType<typeof db.select>);
    const [card] = await listApprovalsForOperator(OPERATOR_DID);
    expect(card.bridgeVerified).toBe(verified);
    expect(card.detail).toMatchObject({ bridge, sourceRevision: 'revision-1' });
    expect(card.detail).not.toHaveProperty('sessionKey');
    expect(bridgeVerifier).toHaveBeenCalledWith(nativeRow);
  });
  it('retains signed expiry references on expired native history cards', async () => {
    const { db } = await import('@/src/db');
    const expiry = { attestationId: 'att-expiry', reason: 'not applied before approval deadline', previousStatus: 'approved' };
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ orderBy: vi.fn().mockResolvedValue([execCommandRow({ status: 'expired', outcome: { approvalExpiry: expiry } })]) }) }),
    } as unknown as ReturnType<typeof db.select>);
    const [card] = await listApprovalsForOperator(OPERATOR_DID);
    expect(card.actionable).toBe(false);
    expect(card.outcome).toEqual({ approvalExpiry: expiry });
  });
  it.each([null, { commandId: frame.commandId, outcome: 'completed', at: frame.issuedAt }])('projects native receipts without legacy applied claims after binding revocation: %j', async (sessionOutcome) => {
    const { db } = await import('@/src/db');
    native.binding.mockResolvedValue(null);
    native.hasBinding.mockResolvedValue(true);
    native.outcome.mockResolvedValue(sessionOutcome);
    const nativeRow = execCommandRow({
      status: 'applied', appliedAt: new Date(), outcome: { exitCode: 0, durationMs: 1, outputHash: 'old' },
      decision: { payload: { decision: 'approve' }, sessionCommand: frame },
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ orderBy: vi.fn().mockResolvedValue([nativeRow]) }) }),
    } as unknown as ReturnType<typeof db.select>);
    const [card] = await listApprovalsForOperator(OPERATOR_DID);
    expect(card.outcome).toBeNull();
    expect(card.appliedAt).toBeNull();
    expect(card.sessionOutcome).toEqual(sessionOutcome ?? undefined);
    expect(native.outcome).toHaveBeenCalledWith(OPERATOR_DID, binding.approvalId, 'approve', frame);
  });
  it('rejects a missing wish after binding authority is revoked rather than falling back to legacy', async () => {
    native.binding.mockResolvedValue(null);
    native.hasBinding.mockResolvedValue(true);
    expect(await decideOperatorApproval({ ...params, sessionCommand: undefined })).toMatchObject({ ok: false, status: 409 });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(native.transaction).not.toHaveBeenCalled();
  });

  it.each([binding, null])('enriches native cards only from verified binding: %j', async (verified) => {
    const { db } = await import('@/src/db');
    native.binding.mockResolvedValue(verified);
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ orderBy: vi.fn().mockResolvedValue([execCommandRow()]) }) }),
    } as unknown as ReturnType<typeof db.select>);
    const [card] = await listApprovalsForOperator(OPERATOR_DID);
    expect(card.sessionBinding).toEqual(verified ?? undefined);
    expect(Object.keys(card.detail ?? {})).not.toContain('sessionKey');
    expect(native.binding).toHaveBeenCalledWith(OPERATOR_DID, binding.approvalId);
  });

  it.each(['approve', 'reject'] as const)('commits %s and durable command before delivery, never legacy fan-out', async (decision) => {
    const command = { ...frame, type: decision === 'approve' ? 'session.approve' : 'session.deny' };
    native.verify.mockResolvedValue(command);
    const result = await decideOperatorApproval({ ...params, decision, sessionCommand: command });
    expect(result.ok).toBe(true);
    expect(native.verify).toHaveBeenCalledWith(binding.loopId, OPERATOR_DID, command, { approvalId: binding.approvalId });
    expect(native.insert).toHaveBeenCalledWith(expect.anything(), binding.loopId, command);
    expect(native.deliver).toHaveBeenCalledWith(binding.loopId, command);
    expect(native.insert.mock.invocationCallOrder[0]).toBeLessThan(native.deliver.mock.invocationCallOrder[0]);
    expect(mockPublish).not.toHaveBeenCalled();
    if (result.ok) expect(result.card.sessionBinding).toEqual(binding);
  });

  it('requires a full wish even while the legacy countersignature flag is off', async () => {
    const result = await decideOperatorApproval({ ...params, sessionCommand: undefined });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(native.transaction).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('does not allow withdrawing a submitted native command', async () => {
    mockSelectLimit.mockResolvedValue([execCommandRow({ status: 'approved' })]);
    expect(await decideOperatorApproval({ ...params, decision: 'withdrawn' })).toMatchObject({ ok: false, status: 400 });
  });

  it.each([
    { type: 'session.deny' }, { to: 'did:imajin:foreign' }, { principal: 'did:imajin:foreign' },
    { payload: { ...frame.payload, approvalId: 'foreign' } },
    { payload: { ...frame.payload, loopId: 'foreign' } },
    { payload: { ...frame.payload, kind: 'plugin' } },
  ])('rejects a cryptographically valid but mismatched command %j', async (change) => {
    native.verify.mockResolvedValue({ ...frame, ...change });
    expect(await decideOperatorApproval(params)).toMatchObject({ ok: false, status: 400 });
    expect(native.transaction).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it.each(['invalid kernel grant', 'missing principal wish', 'rotated principal key'])('refuses %s before state mutation', async (reason) => {
    native.verify.mockRejectedValueOnce(new SessionCommandError(reason, 400));
    expect(await decideOperatorApproval(params)).toMatchObject({ ok: false, status: 400 });
    expect(native.transaction).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('propagates unexpected verifier failures without selecting legacy', async () => {
    native.verify.mockRejectedValueOnce(new Error('unavailable'));
    await expect(decideOperatorApproval(params)).rejects.toThrow('unavailable');
    expect(mockPublish).not.toHaveBeenCalled();
  });
  it('refuses malformed full wishes with a client error and no fallback', async () => {
    native.verify.mockRejectedValueOnce(new ZodError([]));
    expect(await decideOperatorApproval(params)).toMatchObject({ ok: false, status: 400 });
    expect(native.transaction).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('never downgrades stale or ambiguous stored bindings to legacy', async () => {
    native.binding.mockRejectedValueOnce(new Error('binding unavailable'));
    await expect(decideOperatorApproval({ ...params, sessionCommand: undefined })).rejects.toThrow('binding unavailable');
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('uses UPDATE RETURNING to allow only the winning concurrent tap to insert and deliver', async () => {
    native.returning.mockResolvedValueOnce([{ proposalId: PROPOSAL_ID }]).mockResolvedValueOnce([]);
    const results = await Promise.all([decideOperatorApproval(params), decideOperatorApproval(params)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ status: 409 });
    expect(native.insert).toHaveBeenCalledOnce();
    expect(native.deliver).toHaveBeenCalledOnce();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('rolls back a decision when durable command insertion reports a replay', async () => {
    native.insert.mockResolvedValueOnce(false);
    await expect(decideOperatorApproval(params)).rejects.toThrow('already recorded');
    expect(native.deliver).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('rejects commands on unbound legacy cards rather than inferring a target', async () => {
    native.binding.mockResolvedValue(null);
    expect(await decideOperatorApproval(params)).toMatchObject({ ok: false, status: 400 });
  });

  it('does not interpret native-looking detail or signer DID on unrelated sources', async () => {
    mockSelectLimit.mockResolvedValue([row({ detail: { approvalId: binding.approvalId }, signerDid: AGENT_DID })]);
    expect(await decideOperatorApproval(params)).toMatchObject({ ok: false, status: 400 });
    expect(native.binding).not.toHaveBeenCalled();
  });

  it('rejects legacy applied and outcome callbacks for a bound command', async () => {
    native.hasBinding.mockResolvedValue(true);
    mockSelectLimit.mockResolvedValue([execCommandRow({ status: 'approved' })]);
    expect(await markApplied(PROPOSAL_ID)).toEqual({ ok: false });
    expect(await attachApprovalOutcome(PROPOSAL_ID, { exitCode: 0, durationMs: 1, outputHash: 'hash' })).toMatchObject({ ok: false });
    expect(mockUpdateWhere).not.toHaveBeenCalled();
  });
});

vi.mock('@imajin/bus', () => ({ publish: mockPublish }));

vi.mock('@/src/lib/vault/sealing', () => ({
  getNodeSigningIdentity: () => ({ privateKeyHex: 'a'.repeat(64), senderPubkey: 'b'.repeat(64) }),
}));

vi.mock('nanoid', () => ({ nanoid: () => 'fixedid1234' }));

// operator-approvals.ts imports node-identity.ts, which calls getClient() at
// module scope (requires DATABASE_URL) — stub it so importOriginal() below
// can load the real (pure) effectiveContentHash/computeApprovalContentHash
// without a DB, exactly like the route tests already do.
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeSelfInfo: vi.fn() }));

vi.mock('../operator-countersign', () => ({ verifyOperatorCountersignature: mockVerifyOperatorCountersignature }));

vi.mock('../web-push', () => ({ pushWebNotificationToOperator: mockPushWebNotificationToOperator }));
const { mockDiscardStaging } = vi.hoisted(() => ({ mockDiscardStaging: vi.fn() }));
vi.mock('@/src/lib/apps/secret-staging', () => ({ discardAppSecretForProposal: mockDiscardStaging }));

vi.mock('../operator-approvals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../operator-approvals')>();
  mockEffectiveContentHash.mockImplementation(actual.effectiveContentHash);
  return {
    ...actual,
    isOperatorCountersignRequired: mockIsOperatorCountersignRequired,
    effectiveContentHash: mockEffectiveContentHash,
  };
});

// ─── Subject ─────────────────────────────────────────────────────────────────

import {
  recordApprovalRequested,
  decideOperatorApproval,
  markApplied,
  attachApprovalOutcome,
  listApprovalsForOperator,
} from '../operator-approvals-service';
import { EXEC_COMMAND_KIND, EXEC_COMMAND_SOURCE } from '../exec-command-approvals';
import { computeApprovalContentHash, validateApprovalRequestedPayload } from '../operator-approvals';
const native = vi.hoisted(() => ({
  binding: vi.fn().mockResolvedValue(null),
  hasBinding: vi.fn().mockResolvedValue(false),
  verify: vi.fn(),
  insert: vi.fn().mockResolvedValue(true),
  deliver: vi.fn().mockResolvedValue({ delivered: true }),
  returning: vi.fn(),
  transaction: vi.fn(),
  outcome: vi.fn().mockResolvedValue(null),
}));
vi.mock('../../jin/session-commands', () => ({
  getSessionBinding: native.binding,
  hasSessionBinding: native.hasBinding,
  verifySessionCommand: native.verify,
  insertSessionCommand: native.insert,
  deliverSessionCommand: native.deliver,
  SessionCommandError: class extends Error {
    status = 400;
  },
}));

function execCommandDetail(overrides: Record<string, unknown> = {}) {
  return {
    command: 'systemctl restart openclaw-gateway',
    host: 'gateway-01',
    cwd: '/opt/openclaw',
    agentId: 'agent_123',
    sessionKey: 'session_abc',
    requestedBy: 'did:imajin:jin-agent',
    approvalId: 'oc_approval_1',
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

function execCommandRow(overrides: Record<string, unknown> = {}) {
  return row({
    source: EXEC_COMMAND_SOURCE,
    kind: EXEC_COMMAND_KIND,
    detail: execCommandDetail(),
    ...overrides,
  });
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    proposalId: PROPOSAL_ID,
    operatorDid: OPERATOR_DID,
    source: 'system-agent',
    kind: 'system-agent:restart',
    summary: 'Restart the gateway to load the updated plugin.',
    keysTouched: [],
    detail: null,
    contentHash: null,
    notificationId: 'ntf_1',
    // #2337: null by default (no requesting-agent DID captured, e.g. a
    // legacy row) so every pre-existing test here keeps exercising
    // operator-only delivery unchanged — tests that care about the
    // dual-recipient behavior override this explicitly.
    signerDid: null,
    status: 'pending',
    decision: null,
    appliedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

/** A github connector proposal row — by default still stored under the node operator (the pre-#2723 misroute). */
function connectorRow(overrides: Record<string, unknown> = {}) {
  return row({ source: 'github', kind: 'github:mutate', detail: githubProposalDetail(CONNECTOR_OWNER_DID), ...overrides });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSelectLimit.mockResolvedValue([]);
  mockInsertValues.mockResolvedValue(undefined);
  mockUpdateWhere.mockResolvedValue(undefined);
  mockPublish.mockResolvedValue(undefined);
  native.binding.mockResolvedValue(null);
  native.outcome.mockResolvedValue(null);
  native.hasBinding.mockResolvedValue(false);
  native.insert.mockResolvedValue(true);
  native.returning.mockResolvedValue([{ proposalId: PROPOSAL_ID }]);
  native.transaction.mockImplementation(async (callback) => callback({
    update: () => ({ set: () => ({ where: () => ({ returning: native.returning }) }) }),
  }));
});

describe('app-secret terminal cleanup', () => {
  it('does not publish a cryptographically valid late approval when retirement wins the compare-and-set', async () => {
    mockSelectLimit.mockResolvedValueOnce([row()]);
    mockVerifyOperatorCountersignature.mockResolvedValueOnce({ ok: true });
    native.returning.mockResolvedValueOnce([]);
    expect(await decideOperatorApproval({
      proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve',
      decidedAt: new Date().toISOString(),
      operatorSignature: { keyId: 'a'.repeat(64), alg: 'ed25519', sig: 'b'.repeat(128) },
    })).toMatchObject({ ok: false, status: 409 });
    expect(mockVerifyOperatorCountersignature).toHaveBeenCalledOnce();
    expect(mockPublish).not.toHaveBeenCalled();
  });
  const appRow = (status: string) => row({
    source: 'apps', kind: 'apps:secrets-set', status,
    detail: { appDid: 'did:imajin:fake-app', name: 'DATABASE_URL', stagingRef: 'fake-ref' },
  });
  it('discards staged input after rejection is persisted', async () => {
    const denied = appRow('denied');
    mockSelectLimit.mockResolvedValueOnce([appRow('pending')]).mockResolvedValueOnce([denied]);
    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'reject' });
    expect(result.ok).toBe(true);
    expect(mockDiscardStaging).toHaveBeenCalledOnce();
    expect(mockDiscardStaging).toHaveBeenCalledWith(denied);
  });

  it.each(['denied', 'expired', 'withdrawn'])('retries cleanup of a proposal already %s', async (status) => {
    const terminal = appRow(status);
    mockSelectLimit.mockResolvedValueOnce([terminal]);
    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'reject' });
    expect(result.ok).toBe(false);
    expect(mockDiscardStaging).toHaveBeenCalledOnce();
    expect(mockDiscardStaging).toHaveBeenCalledWith(terminal);
  });

  it('preserves input if a concurrent approval won over the reject', async () => {
    mockSelectLimit.mockResolvedValueOnce([appRow('pending')]).mockResolvedValueOnce([appRow('approved')]);
    await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'reject' });
    expect(mockDiscardStaging).not.toHaveBeenCalled();
  });

  it('does not change the approve path', async () => {
    mockSelectLimit.mockResolvedValueOnce([appRow('pending')]).mockResolvedValueOnce([appRow('approved')]);
    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });
    expect(result.ok).toBe(true);
    expect(mockDiscardStaging).not.toHaveBeenCalled();
  });
});

describe('recordApprovalRequested', () => {
  it('stores only public exec detail even when called directly, preserving the original hash', async () => {
    mockSelectLimit.mockResolvedValueOnce([]);
    const detail = { command: 'pwd', approvalId: 'native-approval' };
    await recordApprovalRequested({
      proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID,
      source: EXEC_COMMAND_SOURCE, kind: EXEC_COMMAND_KIND,
      summary: 'Print working directory', keysTouched: [],
      detail: { ...detail, sessionKey: 'harness-only' }, contentHash: 'a'.repeat(64),
      notificationId: null, signerDid: AGENT_DID,
    });
    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({
      detail, contentHash: 'a'.repeat(64),
    }));
    expect(JSON.stringify(mockInsertValues.mock.calls)).not.toContain('sessionKey');
  });
  it.each([AGENT_DID, null])('projects only the recorded DecisionCard requesting agent: %s', async signerDid => {
    const { db } = await import('@/src/db');
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ orderBy: vi.fn().mockResolvedValue([
        row({ source: 'decision', kind: 'decision:card', signerDid }),
      ]) }) }),
    } as unknown as ReturnType<typeof db.select>);
    const [card] = await listApprovalsForOperator(OPERATOR_DID);
    expect(card.signerDid).toBe(signerDid);
  });
  it('inserts a new pending row', async () => {
    mockSelectLimit.mockResolvedValueOnce([]); // no existing row

    await recordApprovalRequested({
      proposalId: PROPOSAL_ID,
      operatorDid: OPERATOR_DID,
      source: 'system-agent',
      kind: 'system-agent:restart',
      summary: 'Restart the gateway.',
      keysTouched: ['gateway.version'],
      detail: null,
      contentHash: null,
      notificationId: 'ntf_1',
      signerDid: null,
    });

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        source: 'system-agent',
        kind: 'system-agent:restart',
        status: 'pending',
      }),
    );
  });

  it('fans out a web-push notification to the operator, fire-and-forget, with a deep link back to this proposal (#2291)', async () => {
    mockSelectLimit.mockResolvedValueOnce([]); // no existing row

    await recordApprovalRequested({
      proposalId: PROPOSAL_ID,
      operatorDid: OPERATOR_DID,
      source: 'system-agent',
      kind: 'system-agent:restart',
      summary: 'Restart the gateway.',
      keysTouched: [],
      detail: null,
      contentHash: null,
      notificationId: 'ntf_1',
      signerDid: null,
    });

    expect(mockPushWebNotificationToOperator).toHaveBeenCalledWith(
      OPERATOR_DID,
      expect.objectContaining({
        title: expect.stringContaining('system-agent:restart'),
        body: 'Restart the gateway.',
        url: expect.stringContaining(`proposalId=${PROPOSAL_ID}`),
      }),
    );
  });

  it('does not fan out a web-push notification when the row already exists (retry-safe)', async () => {
    mockSelectLimit.mockResolvedValueOnce([{ status: 'approved' }]);

    await recordApprovalRequested({
      proposalId: PROPOSAL_ID,
      operatorDid: OPERATOR_DID,
      source: 'system-agent',
      kind: 'system-agent:restart',
      summary: 'Restart the gateway.',
      keysTouched: [],
      detail: null,
      contentHash: null,
      notificationId: 'ntf_1',
      signerDid: null,
    });

    expect(mockPushWebNotificationToOperator).not.toHaveBeenCalled();
  });

  it('records the requesting agent\'s signerDid when the source adapter supplied one (#2337)', async () => {
    mockSelectLimit.mockResolvedValueOnce([]);

    await recordApprovalRequested({
      proposalId: PROPOSAL_ID,
      operatorDid: OPERATOR_DID,
      source: 'system-agent',
      kind: 'system-agent:restart',
      summary: 'Restart the gateway.',
      keysTouched: [],
      detail: null,
      contentHash: null,
      notificationId: 'ntf_1',
      signerDid: AGENT_DID,
    });

    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ signerDid: AGENT_DID }));
  });

  it('inserts a new pending row with a source-specific detail and contentHash (#2152)', async () => {
    mockSelectLimit.mockResolvedValueOnce([]);
    const detail = { skillName: 'weather-lookup', kind: 'update', scan: 'clean' };

    await recordApprovalRequested({
      proposalId: 'opap_sw_1',
      operatorDid: OPERATOR_DID,
      source: 'skill-workshop',
      kind: 'skill-workshop:update',
      summary: 'Update the weather-lookup skill.',
      keysTouched: [],
      detail,
      contentHash: 'a'.repeat(64),
      notificationId: 'ntf_2',
      signerDid: null,
    });

    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'skill-workshop', kind: 'skill-workshop:update', detail, contentHash: 'a'.repeat(64) }),
    );
  });

  it('skips insert when a row already exists (retry-safe)', async () => {
    mockSelectLimit.mockResolvedValueOnce([{ status: 'approved' }]);

    await recordApprovalRequested({
      proposalId: PROPOSAL_ID,
      operatorDid: OPERATOR_DID,
      source: 'system-agent',
      kind: 'system-agent:restart',
      summary: 'Restart the gateway.',
      keysTouched: [],
      detail: null,
      contentHash: null,
      notificationId: 'ntf_1',
      signerDid: null,
    });

    expect(mockInsertValues).not.toHaveBeenCalled();
  });
});

describe('recordApprovalRequested addressing (#2723)', () => {
  it.each([
    // [label, source, kind, detail, expected addressee]
    ['a github connector proposal goes to its owner', 'github', 'github:mutate', githubProposalDetail(CONNECTOR_OWNER_DID), CONNECTOR_OWNER_DID],
    ['another connector write tier goes to its owner', 'google', 'google:write', { ownerDid: CONNECTOR_OWNER_DID }, CONNECTOR_OWNER_DID],
    ['the operator\u2019s own connector proposal stays theirs', 'github', 'github:append', githubProposalDetail(OPERATOR_DID), OPERATOR_DID],
    ['a gateway restart stays with the operator', 'system-agent', 'system-agent:restart', null, OPERATOR_DID],
    ['apps:provision stays with the operator even though it names a proposer', 'apps', 'apps:provision', { ownerDid: CONNECTOR_OWNER_DID }, OPERATOR_DID],
    ['a connector-shaped kind with no owner DID stays with the operator', 'github', 'github:mutate', { tool: 'x' }, OPERATOR_DID],
  ])('%s', async (_label, source, kind, detail, expectedAddressee) => {
    await recordApprovalRequested({
      proposalId: PROPOSAL_ID,
      operatorDid: OPERATOR_DID,
      source,
      kind,
      summary: 'a proposal',
      keysTouched: [],
      detail,
      contentHash: null,
      notificationId: null,
      signerDid: null,
    });

    expect(mockInsertValues).toHaveBeenCalledWith(expect.objectContaining({ operatorDid: expectedAddressee }));
    expect(mockPushWebNotificationToOperator).toHaveBeenCalledWith(expectedAddressee, expect.any(Object));
    expect(mockPushWebNotificationToOperator).toHaveBeenCalledTimes(1);
  });
});

describe('decideOperatorApproval', () => {
  it('approves a pending proposal, signs a decision, and publishes operator.approval.decided with source + kind carried through', async () => {
    mockSelectLimit
      .mockResolvedValueOnce([row({ status: 'pending' })]) // loadApproval before decide
      .mockResolvedValueOnce([row({ status: 'approved' })]); // loadApproval after update

    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok result');
    expect(result.card.status).toBe('approved');
    expect(mockSignSync).toHaveBeenCalledOnce();
    expect(mockPublish).toHaveBeenCalledWith(
      'operator.approval.decided',
      expect.objectContaining({
        issuer: OPERATOR_DID,
        subject: OPERATOR_DID,
        payload: expect.objectContaining({
          proposalId: PROPOSAL_ID,
          source: 'system-agent',
          kind: 'system-agent:restart',
          decision: 'approve',
          decidedBy: OPERATOR_DID,
        }),
      }),
    );
  });

  it('includes the chosen mode on the decided payload when the caller supplies one the kind offers (#2152, #2693)', async () => {
    mockSelectLimit
      .mockResolvedValueOnce([execCommandRow({ status: 'pending' })])
      .mockResolvedValueOnce([execCommandRow({ status: 'approved' })]);

    await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve', mode: 'allow-once' });

    expect(mockPublish).toHaveBeenCalledWith(
      'operator.approval.decided',
      expect.objectContaining({ payload: expect.objectContaining({ mode: 'allow-once' }) }),
    );
  });

  it.each([
    { decision: 'reject' as const, fromStatus: 'pending' as const, toStatus: 'denied' as const },
    { decision: 'withdrawn' as const, fromStatus: 'approved' as const, toStatus: 'withdrawn' as const },
  ])('transitions $fromStatus -> $toStatus for decision=$decision', async ({ decision, fromStatus, toStatus }) => {
    mockSelectLimit
      .mockResolvedValueOnce([row({ status: fromStatus })])
      .mockResolvedValueOnce([row({ status: toStatus })]);

    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok result');
    expect(result.card.status).toBe(toStatus);
  });

  it('rejects (403) deciding a proposal addressed to a different DID, before anything is signed (#2723)', async () => {
    mockSelectLimit.mockResolvedValueOnce([row({ operatorDid: 'did:imajin:someone-else' })]);

    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

    expect(result).toEqual({ ok: false, error: 'This proposal is not addressed to you', status: 403 });
    expect(mockSignSync).not.toHaveBeenCalled();
  });

  it.each([
    // [label, stored operator_did, deciding DID, expected status]
    ['the operator on a legacy connector row still stored under the operator', OPERATOR_DID, OPERATOR_DID, 403],
    ['the operator on a connector row already addressed to its owner', CONNECTOR_OWNER_DID, OPERATOR_DID, 403],
    ['the owner on a legacy connector row still stored under the operator', OPERATOR_DID, CONNECTOR_OWNER_DID, 200],
    ['the owner on a connector row addressed to them', CONNECTOR_OWNER_DID, CONNECTOR_OWNER_DID, 200],
  ])('connector proposals are owner-only: %s (#2723)', async (_label, storedDid, deciderDid, expectedStatus) => {
    mockSelectLimit.mockResolvedValue([connectorRow({ operatorDid: storedDid })]);

    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: deciderDid, decision: 'approve' });

    expect(result.ok).toBe(expectedStatus === 200);
    if (!result.ok) expect(result.status).toBe(expectedStatus);
  });

  it('returns 404 for an unknown proposal', async () => {
    mockSelectLimit.mockResolvedValueOnce([]);

    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

    expect(result).toEqual({ ok: false, error: 'Proposal not found', status: 404 });
  });

  it.each([
    { label: 'approving an already-decided proposal', currentStatus: 'denied' as const, decision: 'approve' as const },
    { label: 'withdrawing a proposal that was never approved (still pending)', currentStatus: 'pending' as const, decision: 'withdrawn' as const },
    // #2059 acceptance (f): withdrawal is only legal while pending-apply.
    { label: 'withdrawing a proposal that has already been applied', currentStatus: 'applied' as const, decision: 'withdrawn' as const },
  ])('rejects (409) $label', async ({ currentStatus, decision }) => {
    mockSelectLimit.mockResolvedValueOnce([row({ status: currentStatus })]);

    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure result');
    expect(result.status).toBe(409);
    expect(mockSignSync).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('still records the decision when the publish fails (non-fatal)', async () => {
    mockPublish.mockRejectedValueOnce(new Error('bus unavailable'));
    mockSelectLimit
      .mockResolvedValueOnce([row({ status: 'pending' })])
      .mockResolvedValueOnce([row({ status: 'approved' })]);

    const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

    expect(result.ok).toBe(true);
  });

  // #2337: `operator.approval.decided` was only ever addressed to the
  // operator, so the agent that raised the proposal (`row.signerDid`)
  // never received the decision. These pin the fix: the SAME signed
  // payload — contentHash and operatorSignature included, byte-for-byte —
  // is published once per distinct recipient.
  describe('delivery to both the requesting agent and the operator (#2337)', () => {
    it('publishes operator.approval.decided to both the requesting agent DID and the operator DID', async () => {
      mockSelectLimit
        .mockResolvedValueOnce([row({ status: 'pending', signerDid: AGENT_DID })])
        .mockResolvedValueOnce([row({ status: 'approved', signerDid: AGENT_DID })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(true);
      expect(mockPublish).toHaveBeenCalledTimes(2);
      const subjects = mockPublish.mock.calls.map((call) => (call[1] as { subject: string }).subject).sort();
      expect(subjects).toEqual([AGENT_DID, OPERATOR_DID].sort());
      // Both publishes must carry the exact same signed payload — #2337
      // must never fork the wire shape to address a second recipient.
      const payloads = mockPublish.mock.calls.map((call) => (call[1] as { payload: unknown }).payload);
      expect(payloads[0]).toEqual(payloads[1]);
      expect(mockPublish).toHaveBeenCalledWith(
        'operator.approval.decided',
        expect.objectContaining({ issuer: OPERATOR_DID, subject: AGENT_DID, scope: 'operator' }),
      );
    });

    it('preserves contentHash and operatorSignature identically across both publishes', async () => {
      const OPERATOR_SIG = { keyId: 'a'.repeat(64), alg: 'ed25519' as const, sig: 'b'.repeat(128) };
      const decidedAt = new Date().toISOString();
      mockVerifyOperatorCountersignature.mockResolvedValueOnce({ ok: true });
      mockSelectLimit
        .mockResolvedValueOnce([row({ status: 'pending', signerDid: AGENT_DID })])
        .mockResolvedValueOnce([row({ status: 'approved', signerDid: AGENT_DID })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        operatorSignature: OPERATOR_SIG,
        decidedAt,
      });

      expect(result.ok).toBe(true);
      expect(mockPublish).toHaveBeenCalledTimes(2);
      for (const call of mockPublish.mock.calls) {
        expect(call[1]).toEqual(
          expect.objectContaining({
            payload: expect.objectContaining({ operatorSignature: OPERATOR_SIG, decidedAt }),
          }),
        );
      }
    });

    it('publishes only once when signerDid equals the operator DID (no duplicate delivery)', async () => {
      mockSelectLimit
        .mockResolvedValueOnce([row({ status: 'pending', signerDid: OPERATOR_DID })])
        .mockResolvedValueOnce([row({ status: 'approved', signerDid: OPERATOR_DID })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(true);
      expect(mockPublish).toHaveBeenCalledOnce();
    });

    it('publishes only to the operator when no signerDid was captured (legacy row)', async () => {
      mockSelectLimit
        .mockResolvedValueOnce([row({ status: 'pending', signerDid: null })])
        .mockResolvedValueOnce([row({ status: 'approved', signerDid: null })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(true);
      expect(mockPublish).toHaveBeenCalledOnce();
      expect(mockPublish).toHaveBeenCalledWith(
        'operator.approval.decided',
        expect.objectContaining({ subject: OPERATOR_DID }),
      );
    });

    it("one recipient's publish failure never suppresses the other's, nor fails the decision (non-fatal per-recipient)", async () => {
      mockPublish.mockRejectedValueOnce(new Error('bus unavailable for first recipient'));
      mockSelectLimit
        .mockResolvedValueOnce([row({ status: 'pending', signerDid: AGENT_DID })])
        .mockResolvedValueOnce([row({ status: 'approved', signerDid: AGENT_DID })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(true);
      // Both recipients were attempted even though the first rejected.
      expect(mockPublish).toHaveBeenCalledTimes(2);
    });
  });

  // #2221: the allow-once/deny-only gate and expiry refusal are exec.command
  // only — every other kind's decisions are unaffected by this block.
  describe('exec.command gate (#2221)', () => {
    it('approves an exec.command proposal with mode allow-once', async () => {
      mockSelectLimit
        .mockResolvedValueOnce([execCommandRow({ status: 'pending' })])
        .mockResolvedValueOnce([execCommandRow({ status: 'approved' })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        mode: 'allow-once',
      });

      expect(result.ok).toBe(true);
    });

    it('rejects (400) mode allow-always before any state mutation or signature — the exact loophole this gate closes', async () => {
      mockSelectLimit.mockResolvedValueOnce([execCommandRow({ status: 'pending' })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        mode: 'allow-always',
      });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.status).toBe(400);
      expect(result.error).toMatch(/allow-always/);
      expect(mockSignSync).not.toHaveBeenCalled();
      expect(mockUpdateWhere).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
    });

    it('rejects (400) an arbitrary mode value paired with reject', async () => {
      mockSelectLimit.mockResolvedValueOnce([execCommandRow({ status: 'pending' })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'reject',
        mode: 'allow-once',
      });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.status).toBe(400);
    });

    it('rejects (409) a decision on an expired approval, before any state mutation or signature', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        execCommandRow({ status: 'pending', detail: execCommandDetail({ expiresAt: '2000-01-01T00:00:00.000Z' }) }),
      ]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.status).toBe(409);
      expect(result.error).toMatch(/expired/);
      expect(mockSignSync).not.toHaveBeenCalled();
      expect(mockUpdateWhere).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
    });

    it('rejects (409) an expired approval even for a deny decision', async () => {
      mockSelectLimit.mockResolvedValueOnce([
        execCommandRow({ status: 'pending', detail: execCommandDetail({ expiresAt: '2000-01-01T00:00:00.000Z' }) }),
      ]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'reject' });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.status).toBe(409);
    });

    it('accepts mode deny on a reject of a live exec.command approval', async () => {
      mockSelectLimit
        .mockResolvedValueOnce([execCommandRow({ status: 'pending' })])
        .mockResolvedValueOnce([execCommandRow({ status: 'denied' })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'reject',
        mode: 'deny',
      });

      expect(result.ok).toBe(true);
    });
  });

  // #2693: which `mode` each kind accepts, refused (400) before anything is
  // signed or persisted, and that a supplied mode is what the operator's
  // countersignature is verified over.
  describe('decision mode policy + countersigned mode (#2693)', () => {
    const CARD_DETAIL = {
      subject: { kind: 'pr', ref: 'ima-jin/imajin-ai#1', url: 'https://example.test/pr/1' },
      question: 'Merge?',
      options: [
        { letter: 'a', label: 'Merge', consequence: 'ships' },
        { letter: 'b', label: 'Hold', consequence: 'waits' },
      ],
      rec: { letter: 'a', why: 'green' },
    };
    const cardRow = (overrides: Record<string, unknown> = {}) =>
      row({ source: 'decision', kind: 'decision:card', detail: CARD_DETAIL, ...overrides });
    const githubRow = (overrides: Record<string, unknown> = {}) =>
      row({ source: 'github', kind: 'github:mutate', detail: { tool: 'create_issue' }, ...overrides });
    const OPERATOR_SIG = { keyId: 'a'.repeat(64), alg: 'ed25519' as const, sig: 'b'.repeat(128) };

    async function expectRefusedBeforeAnySideEffect(
      params: { decision: 'approve' | 'reject' | 'withdrawn'; mode?: string },
      pending: ReturnType<typeof row>,
    ) {
      mockSelectLimit.mockResolvedValueOnce([pending]);
      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, ...params });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.status).toBe(400);
      expect(mockSignSync).not.toHaveBeenCalled();
      expect(mockUpdateWhere).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
      expect(mockVerifyOperatorCountersignature).not.toHaveBeenCalled();
      return result.error;
    }

    it('decision:card — accepts an option letter on the card and records it as mode', async () => {
      mockSelectLimit
        .mockResolvedValueOnce([cardRow({ status: 'pending' })])
        .mockResolvedValueOnce([cardRow({ status: 'approved' })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve', mode: 'b' });

      expect(result.ok).toBe(true);
      expect(mockPublish).toHaveBeenCalledWith(
        'operator.approval.decided',
        expect.objectContaining({ payload: expect.objectContaining({ decision: 'approve', mode: 'b' }) }),
      );
    });

    it('decision:card — refuses (400) a letter that is not on the card', async () => {
      const error = await expectRefusedBeforeAnySideEffect({ decision: 'approve', mode: 'z' }, cardRow({ status: 'pending' }));
      expect(error).toMatch(/option letters \(a, b\)/);
    });

    it('decision:card — refuses (400) an approve that names no option', async () => {
      await expectRefusedBeforeAnySideEffect({ decision: 'approve' }, cardRow({ status: 'pending' }));
    });

    it('decision:card — refuses (400) every approve when the card offers no usable letters', async () => {
      await expectRefusedBeforeAnySideEffect(
        { decision: 'approve', mode: 'a' },
        cardRow({ status: 'pending', detail: { question: 'Merge?', options: 'nope' } }),
      );
    });

    it('decision:card — refuses (400) a mode on a reject ("none of these" names no option)', async () => {
      await expectRefusedBeforeAnySideEffect({ decision: 'reject', mode: 'a' }, cardRow({ status: 'pending' }));
    });

    it('decision:card — accepts a reject with no mode', async () => {
      mockSelectLimit
        .mockResolvedValueOnce([cardRow({ status: 'pending' })])
        .mockResolvedValueOnce([cardRow({ status: 'denied' })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'reject' });

      expect(result.ok).toBe(true);
    });

    it.each(['single', '5m', '24h'])('github — accepts TTL mode %s on approve', async (ttl) => {
      mockSelectLimit
        .mockResolvedValueOnce([githubRow({ status: 'pending' })])
        .mockResolvedValueOnce([githubRow({ status: 'approved' })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve', mode: ttl });

      expect(result.ok).toBe(true);
    });

    it('github — refuses (400) an unknown TTL on approve, even though the ledger sync would have caught it later', async () => {
      const error = await expectRefusedBeforeAnySideEffect({ decision: 'approve', mode: 'forever' }, githubRow({ status: 'pending' }));
      expect(error).toMatch(/'single', '5m', '24h'/);
    });

    it('github — refuses (400) a mode on a reject', async () => {
      await expectRefusedBeforeAnySideEffect({ decision: 'reject', mode: '5m' }, githubRow({ status: 'pending' }));
    });

    it('exec.command — allow-always is still refused (400) through the shared policy', async () => {
      const error = await expectRefusedBeforeAnySideEffect({ decision: 'approve', mode: 'allow-always' }, execCommandRow({ status: 'pending' }));
      expect(error).toMatch(/allow-always/);
    });

    it('a kind that defines no mode refuses (400) any supplied mode', async () => {
      const error = await expectRefusedBeforeAnySideEffect({ decision: 'approve', mode: 'allow-always' }, row({ status: 'pending' }));
      expect(error).toMatch(/not accepted for system-agent:restart/);
    });

    it('a kind that defines no mode still approves with no mode', async () => {
      mockSelectLimit
        .mockResolvedValueOnce([row({ status: 'pending' })])
        .mockResolvedValueOnce([row({ status: 'approved' })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(true);
    });

    it('verifies the operator signature over the chosen mode (mode is in the verified fields)', async () => {
      mockVerifyOperatorCountersignature.mockResolvedValueOnce({ ok: true });
      mockSelectLimit
        .mockResolvedValueOnce([cardRow({ status: 'pending' })])
        .mockResolvedValueOnce([cardRow({ status: 'approved' })]);
      const decidedAt = new Date().toISOString();

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        mode: 'a',
        operatorSignature: OPERATOR_SIG,
        decidedAt,
      });

      expect(result.ok).toBe(true);
      expect(mockVerifyOperatorCountersignature).toHaveBeenCalledWith(
        OPERATOR_DID,
        { contentHash: expect.stringMatching(/^[0-9a-f]{64}$/), decision: 'approve', decidedAt, mode: 'a' },
        OPERATOR_SIG,
      );
    });

    it('verifies a mode-less decision over the original three fields only (no mode key at all)', async () => {
      mockVerifyOperatorCountersignature.mockResolvedValueOnce({ ok: true });
      mockSelectLimit
        .mockResolvedValueOnce([row({ status: 'pending' })])
        .mockResolvedValueOnce([row({ status: 'approved' })]);
      const decidedAt = new Date().toISOString();

      await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        operatorSignature: OPERATOR_SIG,
        decidedAt,
      });

      const fields = mockVerifyOperatorCountersignature.mock.calls[0][1] as Record<string, unknown>;
      expect(Object.keys(fields).sort()).toEqual(['contentHash', 'decidedAt', 'decision']);
    });

    it('rejects (400) and persists nothing when the signature does not cover the submitted mode (tamper)', async () => {
      mockVerifyOperatorCountersignature.mockResolvedValueOnce({ ok: false, error: 'Invalid operator signature' });
      mockSelectLimit.mockResolvedValueOnce([cardRow({ status: 'pending' })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        mode: 'b',
        operatorSignature: OPERATOR_SIG,
        decidedAt: new Date().toISOString(),
      });

      expect(result).toEqual({ ok: false, error: 'Invalid operator signature', status: 400 });
      expect(mockSignSync).not.toHaveBeenCalled();
      expect(mockUpdateWhere).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
    });
  });

  // #2082: operator countersignature — the "kernel-forged decision" guard,
  // verification wiring, and the withdraw path all funnel through this same
  // function, so they're covered here rather than only at the route layer.
  describe('operator countersignature (#2082)', () => {
    const OPERATOR_SIG = { keyId: 'a'.repeat(64), alg: 'ed25519' as const, sig: 'b'.repeat(128) };
    // Must be within the mocked SIGNED_MESSAGE_MAX_AGE/FUTURE_TOLERANCE
    // window of the real clock at test-run time — computed fresh per call
    // rather than a fixed literal, which would eventually age out.
    const recentDecidedAt = () => new Date().toISOString();

    it('rejects (400) a decision with no operatorSignature once the per-node flag is on — before any state mutation', async () => {
      mockIsOperatorCountersignRequired.mockReturnValueOnce(true);
      mockSelectLimit.mockResolvedValueOnce([row({ status: 'pending' })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result).toEqual({ ok: false, error: 'Operator countersignature is required on this node', status: 400 });
      expect(mockVerifyOperatorCountersignature).not.toHaveBeenCalled();
      expect(mockSignSync).not.toHaveBeenCalled();
      expect(mockUpdateWhere).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
    });

    it('accepts a decision with no operatorSignature while the flag is off (unchanged v1 behavior)', async () => {
      mockSelectLimit
        .mockResolvedValueOnce([row({ status: 'pending' })])
        .mockResolvedValueOnce([row({ status: 'approved' })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(true);
      expect(mockVerifyOperatorCountersignature).not.toHaveBeenCalled();
    });

    it('verifies a supplied operatorSignature even while the flag is off, and rejects (400) on failure', async () => {
      mockVerifyOperatorCountersignature.mockResolvedValueOnce({ ok: false, error: 'Invalid operator signature' });
      mockSelectLimit.mockResolvedValueOnce([row({ status: 'pending' })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        operatorSignature: OPERATOR_SIG,
        decidedAt: recentDecidedAt(),
      });

      expect(result).toEqual({ ok: false, error: 'Invalid operator signature', status: 400 });
      expect(mockSignSync).not.toHaveBeenCalled();
      expect(mockUpdateWhere).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
    });

    it('rejects (400) a mismatched/unknown/revoked key surfaced by verifyOperatorCountersignature', async () => {
      mockVerifyOperatorCountersignature.mockResolvedValueOnce({
        ok: false,
        error: "operatorSignature.keyId does not match the operator DID's current registered key (unknown or revoked key)",
      });
      mockSelectLimit.mockResolvedValueOnce([row({ status: 'pending' })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        operatorSignature: OPERATOR_SIG,
        decidedAt: recentDecidedAt(),
      });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.status).toBe(400);
      expect(result.error).toMatch(/revoked key/);
    });

    it('rejects (400) when operatorSignature is supplied without decidedAt', async () => {
      mockSelectLimit.mockResolvedValueOnce([row({ status: 'pending' })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        operatorSignature: OPERATOR_SIG,
      });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.status).toBe(400);
      expect(mockVerifyOperatorCountersignature).not.toHaveBeenCalled();
    });

    it('rejects (400) when decidedAt is outside the accepted clock-skew window', async () => {
      mockSelectLimit.mockResolvedValueOnce([row({ status: 'pending' })]);

      const result = await decideOperatorApproval({
        proposalId: PROPOSAL_ID,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
        operatorSignature: OPERATOR_SIG,
        decidedAt: '2000-01-01T00:00:00.000Z', // far outside SIGNED_MESSAGE_MAX_AGE
      });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.status).toBe(400);
      expect(mockVerifyOperatorCountersignature).not.toHaveBeenCalled();
    });

    // Happy path for both approve and withdrawn — parameterized (rather than
    // two near-identical bodies) to keep this under SonarCloud's duplicated-
    // lines guard on new code.
    it.each([
      { decision: 'approve' as const, fromStatus: 'pending' as const, toStatus: 'approved' as const },
      { decision: 'withdrawn' as const, fromStatus: 'approved' as const, toStatus: 'withdrawn' as const },
    ])(
      'verifies, persists, and publishes a valid operatorSignature for decision=$decision using the client-claimed decidedAt',
      async ({ decision, fromStatus, toStatus }) => {
        const decidedAt = recentDecidedAt();
        mockVerifyOperatorCountersignature.mockResolvedValueOnce({ ok: true });
        mockSelectLimit
          .mockResolvedValueOnce([row({ status: fromStatus })])
          .mockResolvedValueOnce([row({ status: toStatus })]);

        const result = await decideOperatorApproval({
          proposalId: PROPOSAL_ID,
          operatorDid: OPERATOR_DID,
          decision,
          operatorSignature: OPERATOR_SIG,
          decidedAt,
        });

        expect(result.ok).toBe(true);
        expect(mockVerifyOperatorCountersignature).toHaveBeenCalledWith(
          OPERATOR_DID,
          expect.objectContaining({ decision, decidedAt }),
          OPERATOR_SIG,
        );
        expect(mockPublish).toHaveBeenCalledWith(
          'operator.approval.decided',
          expect.objectContaining({
            payload: expect.objectContaining({ decidedAt, operatorSignature: OPERATOR_SIG }),
          }),
        );
      },
    );

    it('rejects (400) a kernel-forged withdrawal with no operatorSignature once the flag is on', async () => {
      mockIsOperatorCountersignRequired.mockReturnValueOnce(true);
      mockSelectLimit.mockResolvedValueOnce([row({ status: 'approved' })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'withdrawn' });

      expect(result).toEqual({ ok: false, error: 'Operator countersignature is required on this node', status: 400 });
      expect(mockUpdateWhere).not.toHaveBeenCalled();
    });
  });

  // #2294: `operator.approval.decided` must carry `contentHash` so a source
  // adapter's #2084 echo check (e.g. `ima-jin/openclaw-imajin-plugin`'s
  // gateway-approvals bridge, `handleKernelDecision`'s "check 1") can ever
  // pass in production.
  describe('contentHash on the decided payload (#2294)', () => {
    it('includes a sha256:-prefixed contentHash matching the legacy bare-kind row\'s recomputed hash', async () => {
      const legacyRow = row({ status: 'pending', source: 'system-agent', kind: 'system-agent:restart', contentHash: null });
      mockSelectLimit.mockResolvedValueOnce([legacyRow]).mockResolvedValueOnce([{ ...legacyRow, status: 'approved' }]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(true);
      const expectedHash = computeApprovalContentHash({
        proposalId: legacyRow.proposalId,
        source: legacyRow.source,
        kind: legacyRow.kind,
        summary: legacyRow.summary,
        keysTouched: legacyRow.keysTouched,
        detail: legacyRow.detail,
      });
      expect(mockPublish).toHaveBeenCalledWith(
        'operator.approval.decided',
        expect.objectContaining({ payload: expect.objectContaining({ contentHash: `sha256:${expectedHash}` }) }),
      );
    });

    it('echoes back exactly the contentHash the proposal was staged with (open-vocabulary row, #2152)', async () => {
      const detail = { skillName: 'weather-lookup', kind: 'update', scan: 'clean' };
      const stagedHash = computeApprovalContentHash({
        proposalId: PROPOSAL_ID,
        source: 'skill-workshop',
        kind: 'skill-workshop:update',
        summary: 'Update the weather-lookup skill.',
        keysTouched: [],
        detail,
      });
      const openVocabRow = row({
        status: 'pending',
        source: 'skill-workshop',
        kind: 'skill-workshop:update',
        summary: 'Update the weather-lookup skill.',
        detail,
        contentHash: stagedHash,
      });
      mockSelectLimit.mockResolvedValueOnce([openVocabRow]).mockResolvedValueOnce([{ ...openVocabRow, status: 'approved' }]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(true);
      expect(mockPublish).toHaveBeenCalledWith(
        'operator.approval.decided',
        expect.objectContaining({ payload: expect.objectContaining({ contentHash: `sha256:${stagedHash}` }) }),
      );
    });

    it('round-trips against a fixture matching the openclaw-imajin-plugin #45 bridge\'s own digest (request -> ingest -> decide -> echo)', async () => {
      // Mirrors `buildDigestFields`/`computeContentHash` in the plugin's
      // `gateway-approvals-bridge.ts` exactly: six canonical fields,
      // `keysTouched` always `[]`, the source's native revision pin folded
      // into `detail.sourceRevision`, "sha256:" always prefixed on the wire.
      const digestFields = {
        proposalId: 'system-agent:abc123',
        source: 'system-agent',
        kind: 'system-agent:restart',
        summary: 'Restart the gateway to load the updated plugin',
        keysTouched: [] as string[],
        detail: { sourceRevision: 'a'.repeat(64) },
      };
      const bridgeComputedContentHash = `sha256:${computeApprovalContentHash(digestFields)}`;

      // Ingest: the kernel independently recomputes and normalizes (strips
      // the "sha256:" prefix) exactly like `POST /notify/api/send` would.
      const ingestResult = validateApprovalRequestedPayload({
        proposalId: digestFields.proposalId,
        source: digestFields.source,
        kind: digestFields.kind,
        summary: digestFields.summary,
        keysTouched: digestFields.keysTouched,
        detail: digestFields.detail,
        contentHash: bridgeComputedContentHash,
      });
      expect(ingestResult.ok).toBe(true);

      const stagedRow = row({
        proposalId: digestFields.proposalId,
        status: 'pending',
        source: ingestResult.source,
        kind: ingestResult.kind,
        summary: digestFields.summary,
        keysTouched: digestFields.keysTouched,
        detail: ingestResult.detail,
        contentHash: ingestResult.contentHash,
      });
      mockSelectLimit.mockResolvedValueOnce([stagedRow]).mockResolvedValueOnce([{ ...stagedRow, status: 'approved' }]);

      const result = await decideOperatorApproval({
        proposalId: digestFields.proposalId,
        operatorDid: OPERATOR_DID,
        decision: 'approve',
      });

      expect(result.ok).toBe(true);
      // The exact value `handleKernelDecision`'s #2084 "check 1"
      // (`payload.contentHash !== tracked.contentHash`) compares against —
      // byte-for-byte identical to what the bridge itself computed and
      // published on the original request.
      expect(mockPublish).toHaveBeenCalledWith(
        'operator.approval.decided',
        expect.objectContaining({ payload: expect.objectContaining({ contentHash: bridgeComputedContentHash }) }),
      );
    });

    it('fails closed (500), before any state mutation or publish, when contentHash cannot be computed', async () => {
      mockEffectiveContentHash.mockImplementationOnce(() => {
        throw new Error('canonicalize blew up');
      });
      mockSelectLimit.mockResolvedValueOnce([row({ status: 'pending' })]);

      const result = await decideOperatorApproval({ proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve' });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.status).toBe(500);
      expect(mockSignSync).not.toHaveBeenCalled();
      expect(mockUpdateWhere).not.toHaveBeenCalled();
      expect(mockPublish).not.toHaveBeenCalled();
    });
  });
});

describe('markApplied', () => {
  it('transitions an approved proposal to applied', async () => {
    mockSelectLimit.mockResolvedValueOnce([row({ status: 'approved' })]);
    expect(await markApplied(PROPOSAL_ID)).toEqual({ ok: true });
    expect(mockUpdateWhere).toHaveBeenCalledOnce();
  });

  it('is idempotent for an already-applied proposal', async () => {
    mockSelectLimit.mockResolvedValueOnce([row({ status: 'applied' })]);
    expect(await markApplied(PROPOSAL_ID)).toEqual({ ok: true });
    expect(mockUpdateWhere).not.toHaveBeenCalled();
  });

  it('is a no-op for a proposal not currently approved', async () => {
    mockSelectLimit.mockResolvedValueOnce([row({ status: 'denied' })]);
    expect(await markApplied(PROPOSAL_ID)).toEqual({ ok: false });
  });

  it('is a no-op for an unknown proposal', async () => {
    mockSelectLimit.mockResolvedValueOnce([]);
    expect(await markApplied(PROPOSAL_ID)).toEqual({ ok: false });
  });
});

describe('attachApprovalOutcome (#2221)', () => {
  const OUTCOME = { exitCode: 0, durationMs: 1234, outputHash: 'a'.repeat(64) };

  it('attaches an outcome to an exec.command approval', async () => {
    mockSelectLimit.mockResolvedValueOnce([execCommandRow({ status: 'approved' })]);

    const result = await attachApprovalOutcome(PROPOSAL_ID, OUTCOME);

    expect(result).toEqual({ ok: true });
    expect(mockUpdateWhere).toHaveBeenCalledOnce();
  });

  it('rejects (with an error) an outcome for a non-exec.command kind', async () => {
    mockSelectLimit.mockResolvedValueOnce([row({ status: 'approved' })]);

    const result = await attachApprovalOutcome(PROPOSAL_ID, OUTCOME);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/exec.command/);
    expect(mockUpdateWhere).not.toHaveBeenCalled();
  });

  it('rejects (with an error) an unknown proposal', async () => {
    mockSelectLimit.mockResolvedValueOnce([]);

    const result = await attachApprovalOutcome(PROPOSAL_ID, OUTCOME);

    expect(result).toEqual({ ok: false, error: 'Proposal not found' });
  });

  it('overwrites a previously-attached outcome (idempotent re-post)', async () => {
    mockSelectLimit.mockResolvedValueOnce([execCommandRow({ status: 'approved', outcome: { exitCode: 1, durationMs: 1, outputHash: 'b'.repeat(64) } })]);

    const result = await attachApprovalOutcome(PROPOSAL_ID, OUTCOME);

    expect(result).toEqual({ ok: true });
  });
});

describe('listApprovalsForOperator', () => {
  it('maps rows to cards, newest first per the query ordering', async () => {
    const rows = [row({ status: 'pending' }), row({ proposalId: 'opap_2', status: 'approved' })];
    // The select().from().where().orderBy() chain used by listApprovalsForOperator
    // resolves directly (no .limit()), so this test drives its own chain mock
    // rather than reusing mockSelectLimit (which backs the .limit() shape).
    const orderByMock = vi.fn().mockResolvedValue(rows);
    const { db } = await import('@/src/db');
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ orderBy: orderByMock }) }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await listApprovalsForOperator(OPERATOR_DID);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject(pendingApprovalCard({ createdAt: rows[0].createdAt.toISOString(), updatedAt: rows[0].updatedAt.toISOString() }));
  });

  it('scopes the query by source when one is given (#2152)', async () => {
    const rows = [row({ source: 'skill-workshop', kind: 'skill-workshop:update' })];
    const orderByMock = vi.fn().mockResolvedValue(rows);
    const whereMock = vi.fn(() => ({ orderBy: orderByMock }));
    const { db } = await import('@/src/db');
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: whereMock }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await listApprovalsForOperator(OPERATOR_DID, { source: 'skill-workshop' });

    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('skill-workshop');
    // and(...) is mocked to collect its args — both the operator and source conditions must be present.
    const { operatorApprovals } = await import('@/src/db');
    expect(whereMock).toHaveBeenCalledWith({
      and: [
        {
          or: [
            { eq: [operatorApprovals.operatorDid, OPERATOR_DID] },
            { sql: expect.any(Array), values: [operatorApprovals.detail, OPERATOR_DID] },
          ],
        },
        { eq: [operatorApprovals.source, 'skill-workshop'] },
      ],
    });
  });

  it.each([
    // [label, inbox DID, expected visible proposal ids]
    ['the operator sees node-level rows and their own connector rows only', OPERATOR_DID, ['node', 'operator-own-connector']],
    ['an owner sees their connector rows — including a legacy one still stored under the operator', CONNECTOR_OWNER_DID, ['owner-addressed', 'owner-legacy']],
  ])('lists exactly the rows addressed to the session DID: %s (#2723)', async (_label, inboxDid, expectedIds) => {
    const rows = [
      row({ proposalId: 'node' }),
      connectorRow({ proposalId: 'operator-own-connector', detail: githubProposalDetail(OPERATOR_DID) }),
      connectorRow({ proposalId: 'owner-addressed', operatorDid: CONNECTOR_OWNER_DID }),
      connectorRow({ proposalId: 'owner-legacy' }),
    ];
    const { db } = await import('@/src/db');
    vi.mocked(db.select).mockReturnValueOnce({
      from: () => ({ where: () => ({ orderBy: vi.fn().mockResolvedValue(rows) }) }),
    } as unknown as ReturnType<typeof db.select>);

    const result = await listApprovalsForOperator(inboxDid);

    expect(result.map((card) => card.proposalId)).toEqual(expectedIds);
  });
});
