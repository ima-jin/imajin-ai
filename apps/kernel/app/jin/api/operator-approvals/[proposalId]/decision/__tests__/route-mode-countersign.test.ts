/**
 * #2693 end to end: the REAL decision route, REAL service, REAL
 * countersignature verification and REAL Ed25519 — only the database, the
 * bus, auth and the downstream executors are stubbed. This is the
 * operator's-seat proof that
 *   - the signature covers the chosen option for every approval kind that
 *     carries one (decision-card letter, exec allow-once, github TTL),
 *   - a mode altered / added / dropped after signing is refused (400),
 *   - a mode the card never offered is refused (400) before verification,
 *   - a decision signed in the pre-#2693 shape (no mode) still goes through.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { crypto as authCrypto, canonicalize } from '@imajin/auth';
import {
  OPERATOR_DID,
  GROUP_DID,
  AGENT_DID,
  PROPOSAL_ID,
  operatorIdentity,
  operatorActingAsGroupIdentity,
  agentActingForOperatorIdentity,
} from '@/src/lib/notify/__tests__/operator-approvals-test-helpers';

const { mockRequireAuth, mockLimit, mockUpdateSet, mockReturning, mockPublish, nodeKeys } = vi.hoisted(() => ({
  mockRequireAuth: vi.fn(),
  mockLimit: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockReturning: vi.fn(),
  mockPublish: vi.fn().mockResolvedValue(undefined),
  nodeKeys: { privateKeyHex: '', senderPubkey: '' },
}));

const resetAuthority = vi.hoisted(() => ({ controller: vi.fn(), grant: vi.fn(), custody: vi.fn() }));
vi.mock('@/src/lib/notify/reach-approval-authority', () => ({
  reachActAsPrincipal: resetAuthority.controller,
  canDecideReach: vi.fn(),
}));
vi.mock('@/src/lib/auth/grants', () => ({ introspectGrant: resetAuthority.grant }));
vi.mock('@/src/lib/vault/purpose-credential', () => ({ fetchPurposeCredential: resetAuthority.custody }));
vi.mock('@imajin/auth', async () => {
  const actual = await vi.importActual<typeof import('@imajin/auth')>('@imajin/auth');
  return { ...actual, requireAuth: mockRequireAuth };
});

describe('request-bound session reset: personal and organization route authorization', () => {
  const org = authCrypto.generateKeypair();
  const agent = authCrypto.generateKeypair();
  const requestRow = (principal = GROUP_DID, detail: Record<string, unknown> = {}) => {
    const r = baseRow({
      operatorDid: principal, source: 'session-reset', kind: 'session-reset:once',
      signerDid: AGENT_DID, notificationId: 'notification_reset',
      detail: {
        commandId: 'command_reset', agentDid: AGENT_DID, principal,
        loopId: 'loop_reset', method: 'sessions.reset', requiredScope: 'operator.admin',
        expectedSessionId: 'native_session', targetHash: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 60_000).toISOString(), ...detail,
      },
    });
    return { ...r, contentHash: effectiveContentHash(r as never) };
  };
  const sign = (r: ReturnType<typeof requestRow>, key = operator) => {
    const decidedAt = new Date().toISOString();
    const fields = { contentHash: r.contentHash, decision: 'approve', decidedAt };
    const signature = { keyId: key.publicKey, alg: 'ed25519',
      sig: authCrypto.signSync(canonicalize(fields), key.privateKey) };
    return { decision: 'approve', decidedAt,
      ...(r.operatorDid === OPERATOR_DID ? { operatorSignature: signature } : { actorSignature: signature }) };
  };
  function reads(r: ReturnType<typeof requestRow>, key = org, validSource = true) {
    const fields = {
      proposalId: r.proposalId, source: r.source, kind: r.kind, summary: r.summary,
      keysTouched: r.keysTouched, detail: r.detail,
    };
    const data = { ...fields, signerDid: AGENT_DID, contentHash: r.contentHash,
      signature: authCrypto.signSync(canonicalize(fields), agent.privateKey) };
    if (!validSource) data.signature = '0'.repeat(128);
    mockLimit.mockResolvedValueOnce([r])
      .mockResolvedValueOnce([{ data }])
      .mockResolvedValueOnce([{ publicKey: agent.publicKey }])
      .mockResolvedValueOnce([{ publicKey: r.operatorDid === OPERATOR_DID ? key.publicKey : operator.publicKey }])
      .mockResolvedValueOnce(r.operatorDid === OPERATOR_DID ? [] : [{ publicKey: key.publicKey }])
      .mockResolvedValueOnce([]);
  }
  function expectNoDecision() {
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  }
  beforeEach(() => {
    mockRequireAuth.mockResolvedValue({ identity: operatorActingAsGroupIdentity() });
    resetAuthority.custody.mockResolvedValue(org.privateKey);
  });

  it.each(['absent', 'revoked', 'expired', 'ambiguous', 'wrong subject', 'wrong grantee', 'wrong purpose'])(
    'fails closed when explicit custody is %s', async () => {
      const r = requestRow();
      reads(r);
      resetAuthority.custody.mockRejectedValueOnce(new Error('credential unavailable'));
      expect((await post(sign(r))).status).toBe(403);
      expectNoDecision();
    },
  );

  it('rejects a custodied key that is not the org current registered key', async () => {
    const r = requestRow();
    reads(r);
    resetAuthority.custody.mockResolvedValueOnce(operator.privateKey);
    expect((await post(sign(r))).status).toBe(400);
    expectNoDecision();
  });

  it('does not infer a human session from a direct service caller operatorDid', async () => {
    mockLimit.mockResolvedValueOnce([requestRow()]);
    expect(await decideOperatorApproval({
      proposalId: PROPOSAL_ID, operatorDid: OPERATOR_DID, decision: 'approve',
    })).toMatchObject({ ok: false, status: 403 });
    expectNoDecision();
  });

  it('rejects authority revoked while custody was being accessed', async () => {
    const r = requestRow();
    reads(r);
    resetAuthority.grant.mockResolvedValueOnce({ authorized: true }).mockResolvedValueOnce({ authorized: false });
    expect((await post(sign(r))).status).toBe(403);
    expectNoDecision();
  });

  it('rejects a personal reset using the org-only actorSignature field', async () => {
    const r = requestRow(OPERATOR_DID);
    reads(r, operator);
    mockRequireAuth.mockResolvedValue({ identity: operatorIdentity() });
    const { operatorSignature, ...body } = sign(r);
    expect((await post({ ...body, actorSignature: operatorSignature })).status).toBe(400);
    expectNoDecision();
  });

  it('does not accept an actorSignature on a generic personal card', async () => {
    mockLimit.mockResolvedValueOnce([genericRow()]);
    mockRequireAuth.mockResolvedValue({ identity: operatorIdentity() });
    expect((await post(sign(requestRow()))).status).toBe(400);
    expectNoDecision();
  });

  it('does not accept a raw org signature instead of the authenticated human wish', async () => {
    const r = requestRow();
    reads(r);
    const { actorSignature, ...body } = sign(r, org);
    expect((await post({ ...body, operatorSignature: actorSignature })).status).toBe(400);
    expect(resetAuthority.custody).not.toHaveBeenCalled();
    expectNoDecision();
  });

  it('ignores caller-supplied human attribution and witnesses only the authenticated actor', async () => {
    const r = requestRow();
    reads(r);
    expect((await post({ ...sign(r), actorDid: 'did:imajin:forged', decidedBy: OPERATOR_DID })).status).toBe(200);
    expect(persistedPayload()).toMatchObject({ actorDid: OPERATOR_DID, decidedBy: GROUP_DID });
  });

  it('rejects a missing human wish without accessing custody', async () => {
    const r = requestRow();
    reads(r);
    expect((await post({ decision: 'approve' })).status).toBe(400);
    expect(resetAuthority.custody).not.toHaveBeenCalled();
    expectNoDecision();
  });

  it('requires the human wish timestamp at the route boundary', async () => {
    const r = requestRow();
    expect((await post({ ...sign(r), decidedAt: undefined })).status).toBe(400);
    expect(mockLimit).not.toHaveBeenCalled();
    expectNoDecision();
  });

  it('retains the org principal, exact hash, valid org countersignature and human in the signed witness', async () => {
    const r = requestRow();
    reads(r);
    const body = sign(r);
    const result = await post(body);
    expect(result.status).toBe(200);
    expect(resetAuthority.grant).toHaveBeenCalledWith({
      agentDid: OPERATOR_DID, delegatorDid: GROUP_DID, targetDid: GROUP_DID, capability: 'session-reset:decide',
    });
    const payload = persistedPayload()!;
    expect(resetAuthority.custody).toHaveBeenCalledWith(GROUP_DID, 'did:imajin:node', 'operator.session-reset');
    expect(payload).toMatchObject({
      decidedBy: GROUP_DID, actorDid: OPERATOR_DID, contentHash: `sha256:${r.contentHash}`,
      actorSignature: body.actorSignature,
    });
    const stored = mockUpdateSet.mock.calls[0][0].decision;
    expect(authCrypto.verifySync(stored.signature, canonicalize(payload), nodeKeypair.publicKey)).toBe(true);
    expect(authCrypto.verifySync(body.actorSignature!.sig, canonicalize({
      contentHash: r.contentHash, decision: 'approve', decidedAt: body.decidedAt,
    }), operator.publicKey)).toBe(true);
    expect(authCrypto.verifySync(stored.payload.operatorSignature.sig, canonicalize({
      contentHash: r.contentHash, decision: 'approve', decidedAt: body.decidedAt,
    }), org.publicKey)).toBe(true);
    expect(mockPublish).toHaveBeenCalledWith('operator.approval.decided', expect.objectContaining({
      issuer: GROUP_DID, subject: AGENT_DID, payload,
    }));
    expect(result.body.approval).toMatchObject({ operatorDid: GROUP_DID, decision: payload });
  });

  it('accepts the personal principal with its own signature and no org grant lookup', async () => {
    const r = requestRow(OPERATOR_DID);
    reads(r, operator);
    mockRequireAuth.mockResolvedValue({ identity: operatorIdentity() });
    expect((await post(sign(r, operator))).status).toBe(200);
    expect(persistedPayload()).toMatchObject({ decidedBy: OPERATOR_DID });
    expect(persistedPayload()).not.toHaveProperty('actorDid');
    expect(resetAuthority.grant).not.toHaveBeenCalled();
  });

  it.each(['absent', 'revoked', 'expired', 'wrong capability', 'wrong audience'])('rejects an %s org grant result', async () => {
    const r = requestRow();
    mockLimit.mockResolvedValueOnce([r]);
    resetAuthority.grant.mockResolvedValue({ authorized: false });
    expect((await post(sign(r))).status).toBe(403);
    expectNoDecision();
  });

  it.each([
    ['ordinary member', { ...operatorActingAsGroupIdentity(), actingAsRole: 'member' }],
    ['removed controller', operatorActingAsGroupIdentity()],
    ['service-restricted controller', operatorActingAsGroupIdentity()],
    ['delegated agent', agentActingForOperatorIdentity()],
  ])('rejects a %s before proposal lookup', async (_name, identity) => {
    resetAuthority.controller.mockResolvedValue(null);
    mockRequireAuth.mockResolvedValue({ identity });
    expect((await post({ decision: 'approve' })).status).toBe(403);
    expect(mockLimit).not.toHaveBeenCalled();
    expectNoDecision();
  });

  it.each([
    ['different acting org', { ...operatorActingAsGroupIdentity(), actingAs: 'did:imajin:other-org' }],
    ['personal substitution', operatorIdentity()],
  ])('rejects %s without borrowing the addressed principal', async (_name, identity) => {
    const r = requestRow();
    mockLimit.mockResolvedValueOnce([r]);
    mockRequireAuth.mockResolvedValue({ identity });
    expect((await post(sign(r))).status).toBe(403);
    expectNoDecision();
  });

  it('does not expose personal cards for decisions while acting as an org', async () => {
    const r = requestRow(OPERATOR_DID);
    mockLimit.mockResolvedValueOnce([r]);
    expect((await post(sign(r, operator))).status).toBe(403);
    expectNoDecision();
  });

  it('rejects a direct service call that substitutes the org for the authenticated human', async () => {
    const r = requestRow();
    mockLimit.mockResolvedValueOnce([r]);
    expect(await decideOperatorApproval({
      proposalId: PROPOSAL_ID, operatorDid: GROUP_DID,
      identity: operatorActingAsGroupIdentity(), decision: 'approve',
    })).toMatchObject({ ok: false, status: 403 });
    expectNoDecision();
  });

  it('requires a signature even with the legacy flag off', async () => {
    mockLimit.mockResolvedValueOnce([requestRow()]);
    vi.stubEnv('OPERATOR_COUNTERSIGN_REQUIRED', 'false');
    try {
      expect((await post({ decision: 'approve' })).status).toBe(400);
      expectNoDecision();
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['org substituted for human', 'unknown human key', 'rotated human key', 'invalid'])('refuses the %s signature', async scenario => {
    const r = requestRow();
    reads(r);
    const body = sign(r, scenario === 'invalid' ? operator : org);
    if (scenario === 'invalid') body.actorSignature!.sig = '0'.repeat(128);
    expect((await post(body)).status).toBe(400);
    expectNoDecision();
    expect(resetAuthority.custody).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'invalid', '0'.repeat(63)])('rejects malformed signature key %j', async keyId => {
    const r = requestRow();
    expect((await post({ ...sign(r), actorSignature: { ...sign(r).actorSignature, keyId } })).status).toBe(400);
    expectNoDecision();
  });

  it.each(['commandId', 'agentDid', 'principal', 'loopId', 'method', 'requiredScope', 'expectedSessionId', 'targetHash', 'expiresAt'])(
    'rejects a missing request pin %s even when its hash is valid', async field => {
      const r = requestRow(GROUP_DID, { [field]: undefined });
      mockLimit.mockResolvedValueOnce([r]);
      expect((await post(sign(r))).status).toBe(400);
      expectNoDecision();
    },
  );

  it.each([
    { principal: OPERATOR_DID }, { agentDid: 'did:imajin:foreign' }, { method: 'sessions.delete' },
    { requiredScope: 'operator.read' }, { targetHash: 'not-a-hash' }, { expiresAt: 'not-a-date' }, { commandId: ' ' },
  ])('rejects an invalid request binding %j', async detail => {
    const r = requestRow(GROUP_DID, detail);
    mockLimit.mockResolvedValueOnce([r]);
    expect((await post(sign(r))).status).toBe(400);
    expectNoDecision();
  });

  it('refuses a staged hash that no longer covers the stored detail', async () => {
    const r = { ...requestRow(), contentHash: '0'.repeat(64) };
    mockLimit.mockResolvedValueOnce([r]);
    expect((await post(sign(r))).status).toBe(400);
    expectNoDecision();
  });

  it('refuses an invalid original agent signature', async () => {
    const r = requestRow();
    reads(r, org, false);
    expect((await post(sign(r))).status).toBe(400);
    expectNoDecision();
  });

  it('rejects an expired request before producing a decision', async () => {
    const r = requestRow(GROUP_DID, { expiresAt: new Date(Date.now() - 1).toISOString() });
    reads(r);
    expect((await post(sign(r))).status).toBe(409);
    expectNoDecision();
  });

  it.each(['decidedAt', 'contentHash', 'decision'])('rejects countersignature tampering with %s', async field => {
    const r = requestRow();
    reads(r);
    const body = sign(r);
    if (field === 'decidedAt') body.decidedAt = new Date(Date.now() - 1_000).toISOString();
    if (field === 'contentHash') body.actorSignature = sign({ ...r, contentHash: '0'.repeat(64) }).actorSignature;
    if (field === 'decision') body.decision = 'reject';
    expect((await post(body)).status).toBe(400);
    expectNoDecision();
  });

  it('rejects a stale signed timestamp', async () => {
    const r = requestRow();
    reads(r);
    expect((await post({ ...sign(r), decidedAt: new Date(Date.now() - 600_000).toISOString() })).status).toBe(400);
    expectNoDecision();
  });

  it('rejects a replayed decision', async () => {
    const r = { ...requestRow(), status: 'approved' };
    reads(r);
    expect((await post(sign(r))).status).toBe(409);
    expectNoDecision();
  });

  it('publishes no grant when a concurrent decision wins the compare-and-set', async () => {
    const r = requestRow();
    reads(r);
    mockReturning.mockResolvedValueOnce([]);
    expect((await post(sign(r))).status).toBe(409);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it.each([
    ['session-reset', 'session-reset:standing'], ['other', 'other:once'],
    ['session-reset', 'other:once'], ['other', 'session-reset:once'],
  ])('does not widen %s / %s under act-as', async (source, kind) => {
    mockLimit.mockResolvedValueOnce([baseRow({ source, kind, operatorDid: GROUP_DID })]);
    expect((await post({ decision: 'approve' })).status).toBe(403);
    expectNoDecision();
  });
});

vi.mock('@/src/db', () => ({
  db: {
    select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: mockLimit }) }) })),
    update: vi.fn(() => ({ set: mockUpdateSet })),
  },
  operatorApprovals: { proposalId: 'proposal_id', operatorDid: 'operator_did', source: 'source', status: 'status', createdAt: 'created_at' },
  identities: { id: 'id', publicKey: 'public_key', scope: 'scope', tier: 'tier' },
  notifications: { id: 'notification_id', data: 'data' },
}));

vi.mock('@imajin/bus', () => ({ publish: mockPublish }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }) }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeSelfInfo: vi.fn(), getNodeDidFromConfig: vi.fn().mockResolvedValue('did:imajin:node') }));
vi.mock('@/src/lib/kernel/cors', () => ({
  corsHeaders: () => new Headers(),
  corsOptions: () => new Response(null, { status: 204 }),
}));
vi.mock('@/src/lib/vault/sealing', () => ({ getNodeSigningIdentity: () => nodeKeys }));
vi.mock('@/src/lib/notify/web-push', () => ({ pushWebNotificationToOperator: vi.fn() }));
vi.mock('@/src/lib/notify/operator-approvals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/lib/notify/operator-approvals')>();
  return { ...actual, getOperatorDid: vi.fn().mockResolvedValue(OPERATOR_DID) };
});
vi.mock('@/src/lib/vault/approvals-execution', () => ({ executeVaultApproval: vi.fn().mockResolvedValue({ ok: true }) }));
vi.mock('@/src/lib/access/approvals-execution', () => ({ executeAccessApproval: vi.fn().mockResolvedValue({ ok: true, data: {} }) }));
vi.mock('@/src/lib/apps/approvals-execution', () => ({ executeAppsProvisionApproval: vi.fn().mockResolvedValue({ ok: true, data: {} }) }));
vi.mock('@/src/lib/github/approvals-execution', () => ({
  executeGithubApproval: vi.fn().mockResolvedValue({ ok: true }),
  GITHUB_SOURCE: 'github',
}));

import { POST } from '../route';
import { effectiveContentHash } from '@/src/lib/notify/operator-approvals';
import { decideOperatorApproval } from '@/src/lib/notify/operator-approvals-service';
import { EXEC_COMMAND_KIND, EXEC_COMMAND_SOURCE } from '@/src/lib/notify/exec-command-approvals';
import { assessDecidedModeCountersignature } from '@/src/lib/notify/operator-countersign-fields';

const operator = authCrypto.generateKeypair();
const nodeKeypair = authCrypto.generateKeypair();
nodeKeys.privateKeyHex = nodeKeypair.privateKey;
nodeKeys.senderPubkey = nodeKeypair.publicKey;

function baseRow(overrides: Record<string, unknown>) {
  return {
    proposalId: PROPOSAL_ID,
    operatorDid: OPERATOR_DID,
    source: 'system-agent',
    kind: 'system-agent:restart',
    summary: 'A proposal',
    keysTouched: [],
    detail: null,
    contentHash: null,
    notificationId: null,
    signerDid: null,
    status: 'pending',
    decision: null,
    outcome: null,
    appliedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const cardRow = () =>
  baseRow({
    source: 'decision',
    kind: 'decision:card',
    detail: {
      subject: { kind: 'pr', ref: 'ima-jin/imajin-ai#2693', url: 'https://example.test/pr/2693' },
      question: 'Merge?',
      options: [
        { letter: 'a', label: 'Merge', consequence: 'ships' },
        { letter: 'b', label: 'Hold', consequence: 'waits' },
      ],
      rec: { letter: 'a', why: 'green' },
    },
  });
const execRow = () =>
  baseRow({
    source: EXEC_COMMAND_SOURCE,
    kind: EXEC_COMMAND_KIND,
    detail: { command: 'ls', host: 'h', cwd: '/', expiresAt: new Date(Date.now() + 300_000).toISOString() },
  });
const githubRow = () => baseRow({ source: 'github', kind: 'github:mutate', detail: { tool: 'create_issue' } });
const genericRow = () => baseRow({});

/** The operator's client: signs `{contentHash, decidedAt, decision[, mode]}` with their own key. */
function signedBody(row: ReturnType<typeof baseRow>, signed: { decision: string; mode?: string }, sent: { decision: string; mode?: string }) {
  const decidedAt = new Date().toISOString();
  const contentHash = effectiveContentHash(row as never);
  const signedFields = {
    contentHash,
    decidedAt,
    decision: signed.decision,
    ...(signed.mode === undefined ? {} : { mode: signed.mode }),
  };
  const sig = authCrypto.signSync(canonicalize(signedFields), operator.privateKey);
  return {
    decision: sent.decision,
    ...(sent.mode === undefined ? {} : { mode: sent.mode }),
    decidedAt,
    operatorSignature: { keyId: operator.publicKey, alg: 'ed25519', sig },
  };
}

async function post(body: unknown) {
  const req = new Request(`https://test.imajin.ai/jin/api/operator-approvals/${PROPOSAL_ID}/decision`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const res = await POST(req as Parameters<typeof POST>[0], { params: Promise.resolve({ proposalId: PROPOSAL_ID }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Queue the DB reads a decide makes: the approval row, then (if reached) the operator's registered key, then the fresh row. */
function queueReads(row: ReturnType<typeof baseRow>) {
  mockLimit
    .mockResolvedValueOnce([row])
    .mockResolvedValueOnce([{ id: OPERATOR_DID, publicKey: operator.publicKey, type: 'actor', tier: 'established' }])
    .mockResolvedValueOnce([{ ...row, status: 'approved' }]);
}

function persistedPayload() {
  const values = mockUpdateSet.mock.calls[0]?.[0] as { decision: { payload: Record<string, unknown> } } | undefined;
  return values?.decision.payload;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLimit.mockReset();
  mockUpdateSet.mockImplementation(() => ({ where: () => ({ returning: mockReturning }) }));
  mockReturning.mockResolvedValue([{ proposalId: PROPOSAL_ID }]);
  mockRequireAuth.mockResolvedValue({ identity: operatorIdentity() });
  mockPublish.mockResolvedValue(undefined);
  resetAuthority.controller.mockImplementation(async identity =>
    identity.actingAs && !identity.actingFor && identity.subtype === 'human' ? identity.actingAs : null);
  resetAuthority.grant.mockResolvedValue({ authorized: true });
});

describe('round trip — the operator signature covers the chosen mode, per kind (#2693)', () => {
  it('refuses a genuinely countersigned late approval when signer retirement wins the update', async () => {
    const r = genericRow();
    queueReads(r);
    mockReturning.mockResolvedValueOnce([]);
    const { status, body } = await post(signedBody(r, { decision: 'approve' }, { decision: 'approve' }));
    expect(status).toBe(409);
    expect(body.error).toBe('Proposal changed before this decision could be committed');
    expect(mockUpdateSet).toHaveBeenCalledOnce();
    expect(mockPublish).not.toHaveBeenCalled();
  });
  it.each([
    { name: 'decision:card letter b', row: cardRow, mode: 'b' },
    { name: 'exec allow-once', row: execRow, mode: 'allow-once' },
    { name: 'github TTL 5m', row: githubRow, mode: '5m' },
    { name: 'github TTL 24h', row: githubRow, mode: '24h' },
    { name: 'github TTL single', row: githubRow, mode: 'single' },
  ])('$name: accepted, persisted with the mode, and the stored decision verifies as countersigned', async ({ row, mode }) => {
    const r = row();
    queueReads(r);

    const { status } = await post(signedBody(r, { decision: 'approve', mode }, { decision: 'approve', mode }));

    expect(status).toBe(200);
    const payload = persistedPayload();
    expect(payload).toMatchObject({ decision: 'approve', mode });
    expect(assessDecidedModeCountersignature(payload)).toBe('countersigned');
  });

  it('exec deny on reject round-trips too', async () => {
    const r = execRow();
    queueReads(r);

    const { status } = await post(signedBody(r, { decision: 'reject', mode: 'deny' }, { decision: 'reject', mode: 'deny' }));

    expect(status).toBe(200);
    expect(assessDecidedModeCountersignature(persistedPayload())).toBe('countersigned');
  });
});

describe('tampering — a mode that does not match what was signed is refused (400)', () => {
  it.each([
    { name: 'card letter swapped after signing (signed a, sent b)', row: cardRow, signed: { decision: 'approve', mode: 'a' }, sent: { decision: 'approve', mode: 'b' } },
    { name: 'github TTL widened after signing (signed 5m, sent 24h)', row: githubRow, signed: { decision: 'approve', mode: '5m' }, sent: { decision: 'approve', mode: '24h' } },
    { name: 'mode added to a mode-less signature (stale client)', row: cardRow, signed: { decision: 'approve' }, sent: { decision: 'approve', mode: 'a' } },
    { name: 'exec mode added to a mode-less signature', row: execRow, signed: { decision: 'approve' }, sent: { decision: 'approve', mode: 'allow-once' } },
    { name: 'mode dropped after signing (signed a, sent none)', row: githubRow, signed: { decision: 'approve', mode: '5m' }, sent: { decision: 'approve' } },
  ])('$name', async ({ row, signed, sent }) => {
    const r = row();
    queueReads(r);

    const { status, body } = await post(signedBody(r, signed, sent));

    expect(status).toBe(400);
    expect(body.error).toBe('Invalid operator signature');
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });
});

describe('refusals — a mode the kind does not offer is refused (400), even when validly signed', () => {
  it('decision:card — a letter that is not on the card', async () => {
    const r = cardRow();
    queueReads(r);

    const { status, body } = await post(signedBody(r, { decision: 'approve', mode: 'z' }, { decision: 'approve', mode: 'z' }));

    expect(status).toBe(400);
    expect(body.error).toMatch(/option letters \(a, b\)/);
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('decision:card — an approve that names no option', async () => {
    const r = cardRow();
    queueReads(r);

    const { status } = await post(signedBody(r, { decision: 'approve' }, { decision: 'approve' }));

    expect(status).toBe(400);
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it('github — an unknown TTL', async () => {
    const r = githubRow();
    queueReads(r);

    const { status, body } = await post(signedBody(r, { decision: 'approve', mode: 'forever' }, { decision: 'approve', mode: 'forever' }));

    expect(status).toBe(400);
    expect(body.error).toMatch(/'single', '5m', '24h'/);
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it('exec — allow-always', async () => {
    const r = execRow();
    queueReads(r);

    const { status, body } = await post(signedBody(r, { decision: 'approve', mode: 'allow-always' }, { decision: 'approve', mode: 'allow-always' }));

    expect(status).toBe(400);
    expect(body.error).toMatch(/allow-always/);
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it('a kind that defines no mode — any mode', async () => {
    const r = genericRow();
    queueReads(r);

    const { status } = await post(signedBody(r, { decision: 'approve', mode: 'allow-once' }, { decision: 'approve', mode: 'allow-once' }));

    expect(status).toBe(400);
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it.each([{ mode: '' }, { mode: 5 }, { mode: null }, { mode: ['a'] }])('malformed mode %j never reaches the service', async (extra) => {
    const { status } = await post({ decision: 'approve', ...extra });

    expect(status).toBe(400);
    expect(mockLimit).not.toHaveBeenCalled();
  });
});

describe('back-compat — decisions in the pre-#2693 shape still verify as they did', () => {
  it('a mode-less decision signed over the original three fields is accepted', async () => {
    const r = genericRow();
    queueReads(r);

    const { status } = await post(signedBody(r, { decision: 'approve' }, { decision: 'approve' }));

    expect(status).toBe(200);
    const payload = persistedPayload();
    expect(payload).not.toHaveProperty('mode');
    expect(assessDecidedModeCountersignature(payload)).toBe('not-applicable');
  });

  it('an unsigned decision with a valid option is still accepted while the per-node flag is off (v1 behavior)', async () => {
    mockLimit.mockResolvedValueOnce([cardRow()]).mockResolvedValueOnce([{ ...cardRow(), status: 'approved' }]);

    const { status } = await post({ decision: 'approve', mode: 'a' });

    expect(status).toBe(200);
    // Nothing signed by the operator → nothing to call countersigned or invalid.
    expect(assessDecidedModeCountersignature(persistedPayload())).toBe('not-applicable');
  });
});
