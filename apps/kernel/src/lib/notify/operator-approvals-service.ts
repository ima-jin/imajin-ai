/**
 * Operator approvals — lifecycle service (#2059).
 *
 * Backs the /jin confirm card: persists the proposal raised by
 * `POST /notify/api/send` (scope `operator.approval.requested`), and the
 * signed decision minted when the operator taps Approve/Deny/Withdraw.
 * Mirrors the node-signing pattern already established by the GitHub
 * confirm route (#1366/#1429) and the generic consent-request primitive
 * (#1817): the kernel signs the decision using its own signing identity,
 * witnessing the operator's explicit tap.
 */
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { ZodError } from 'zod';
import { createLogger } from '@imajin/logger';
import { canonicalize, crypto as authCrypto, SIGNED_MESSAGE_MAX_AGE, FUTURE_TOLERANCE } from '@imajin/auth';
import * as bus from '@imajin/bus';
import { db, operatorApprovals, type OperatorApprovalRow } from '@/src/db';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import {
  effectiveContentHash,
  isOperatorCountersignRequired,
  toWireContentHash,
  type ApprovalDecision,
  type OperatorApprovalDecidedPayload,
  type OperatorCountersignature,
} from './operator-approvals';
import { verifyOperatorCountersignature } from './operator-countersign';
import { validateDecisionMode } from './operator-decision-modes';
import { pushWebNotificationToOperator } from './web-push';
import { resolveApprovalAddressee } from './approval-addressing';
import type { Identity } from '@imajin/auth';
import { isReachApproval, validReachReply } from './reach-approval-contract';
import { canDecideReach } from './reach-approval-authority';
import { commitReachDecision, ReachDecisionError } from './reach-approval-execution';
import { forEachSequential } from '../async/sequential';
import { approvalExpiryDays, approvalExpiryReason, isApprovalActionable } from './approval-attention';
import type { SessionBinding, SessionCommandFrame } from '../jin/session-command-contract';
import type { ApprovalSessionOutcome } from './operator-approval-session-outcome';
import { verifyApprovalBridge } from './operator-approval-bridge';
import { countersignOrgReset, isSessionResetApproval, sessionResetPrincipal, validSessionResetRequest } from './session-reset-approval';
import { APPS_REINSTATE_KIND } from '../apps/reinstate-kind';
import {
  EXEC_COMMAND_KIND,
  EXEC_COMMAND_SOURCE,
  isExecCommandExpired,
  type ExecCommandOutcome,
} from './exec-command-approvals';

const log = createLogger('kernel:operator-approvals');
let commandServicePromise: Promise<typeof import('../jin/session-commands')> | undefined;
function commandService() {
  commandServicePromise ??= import('../jin/session-commands');
  return commandServicePromise;
}

/** Native cards expose display fields, never harness addressing material. The original content hash is unchanged. */
function publicApprovalDetail(row: Pick<OperatorApprovalRow, 'source' | 'kind' | 'detail'>): Record<string, unknown> | null {
  const detail = (row.detail as Record<string, unknown> | null) ?? null;
  if (row.source !== EXEC_COMMAND_SOURCE || row.kind !== EXEC_COMMAND_KIND || !detail) return detail;
  const fields = ['command', 'host', 'cwd', 'agentId', 'requestedBy', 'approvalId', 'expiresAt', 'bridge', 'sourceRevision'];
  return Object.fromEntries(fields.filter((field) => Object.hasOwn(detail, field)).map((field) => [field, detail[field]]));
}
async function cleanupAppSecretStaging(row: OperatorApprovalRow): Promise<void> {
  if (row.source === 'vault' && row.kind === 'vault:import' && ['denied', 'withdrawn', 'expired'].includes(row.status)) {
    const { discardImportForProposal } = await import('@/src/lib/vault/import-staging');
    await discardImportForProposal(row);
    return;
  }
  if (row.source !== 'apps' || !['denied', 'withdrawn', 'expired'].includes(row.status)) return;
  const { discardAppSecretForProposal } = await import('@/src/lib/apps/secret-staging');
  await discardAppSecretForProposal(row);
}

async function usesNativeRail(row: OperatorApprovalRow): Promise<boolean> {
  const approvalId = nativeApprovalId(row);
  if (!approvalId) return false;
  const { hasSessionBinding } = await commandService();
  return hasSessionBinding(row.operatorDid, approvalId);
}
function nativeApprovalId(row: OperatorApprovalRow): string | null {
  if (row.source !== EXEC_COMMAND_SOURCE || row.kind !== EXEC_COMMAND_KIND) return null;
  const id = (row.detail as Record<string, unknown> | null)?.approvalId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

async function bindingFor(row: OperatorApprovalRow): Promise<SessionBinding | null> {
  const approvalId = nativeApprovalId(row);
  if (!approvalId) return null;
  const { getSessionBinding } = await commandService();
  return getSessionBinding(row.operatorDid, approvalId);
}

async function boundCard(row: OperatorApprovalRow, archivedAt: string | null = null): Promise<OperatorApprovalCard> {
  const card = toCard(row, archivedAt);
  if (card.detail?.bridge !== undefined) card.bridgeVerified = await verifyApprovalBridge(row);
  const sessionBinding = await bindingFor(row);
  const approvalId = nativeApprovalId(row);
  if (!approvalId) return card;
  const record = row.decision as { sessionCommand?: unknown; payload?: { decision?: string } } | null;
  const { readApprovalSessionOutcome } = await import('./operator-approval-session-outcome');
  const sessionOutcome = await readApprovalSessionOutcome(row.operatorDid, approvalId, record?.payload?.decision, record?.sessionCommand);
  const nativeRail = sessionBinding !== null || await usesNativeRail(row);
  const nativeOutcome = row.status === 'expired' ? card.outcome : null;
  return {
    ...card,
    ...(nativeRail ? { outcome: nativeOutcome, appliedAt: null } : {}),
    ...(sessionBinding ? { sessionBinding } : {}),
    ...(sessionOutcome ? { sessionOutcome } : {}),
  };
}

export interface OperatorApprovalCard {
  proposalId: string;
  /** Recorded requesting agent for DecisionCard filters; null for in-process emitters. */
  signerDid?: string | null;
  /** Whose /jin Inbox the card lives in (#2723) — the connector owner for a connector proposal, else the node operator. */
  operatorDid: string;
  /** Open vocabulary namespace, e.g. 'system-agent', 'skill-workshop' (#2152). */
  source: string;
  /** '<source>:<subkind>', e.g. 'system-agent:restart' (#2152). */
  kind: string;
  summary: string;
  keysTouched: string[];
  /** Optional, bounded per-source structured detail (#2152). */
  detail: Record<string, unknown> | null;
  /** True only after verifying the original notification against the registered signer key. */
  bridgeVerified?: boolean;
  /** sha256 hex digest covering the payload including detail, when supplied (#2152). */
  contentHash: string | null;
  status: OperatorApprovalRow['status'];
  decision: OperatorApprovalDecidedPayload | null;
  /** Post-exec outcome follow-up (#2221, exec.command only) — null until the bridge reports one. */
  outcome: ExecCommandOutcome | null;
  appliedAt: string | null;
  /** This reader's unsigned Inbox archive marker, never another principal's. */
  archivedAt: string | null;
  actionable: boolean;
  createdAt: string;
  updatedAt: string;
  /** Only populated from authenticated, signature-verified native evidence. */
  sessionBinding?: SessionBinding | null;
  sessionOutcome?: ApprovalSessionOutcome | null;
}

/** Archive markers are private Inbox metadata, not part of the public execution outcome. */
function publicOutcome(outcome: OperatorApprovalRow['outcome']): ExecCommandOutcome | null {
  if (!outcome) return null;
  const visible = { ...outcome };
  delete visible.inboxArchivedBy;
  return Object.keys(visible).length ? visible as unknown as ExecCommandOutcome : null;
}

function toCard(row: OperatorApprovalRow, archivedAt: string | null = null): OperatorApprovalCard {
  const decisionRecord = row.decision as { payload?: OperatorApprovalDecidedPayload } | null;
  return {
    proposalId: row.proposalId,
    ...(row.source === 'decision' ? { signerDid: row.signerDid ?? null } : {}),
    operatorDid: row.operatorDid,
    source: row.source,
    kind: row.kind,
    summary: row.summary,
    keysTouched: (row.keysTouched as string[] | null) ?? [],
    detail: publicApprovalDetail(row),
    // Always the effective hash (recomputed for a legacy row with no
    // stored contentHash) — #2082: this is what a client signs against,
    // so it must never be null once there's a countersignature to build.
    contentHash: effectiveContentHash(row),
    status: row.status,
    decision: decisionRecord?.payload ?? null,
    outcome: publicOutcome(row.outcome),
    appliedAt: row.appliedAt ? row.appliedAt.toISOString() : null,
    archivedAt,
    actionable: isApprovalActionable({
      ...row, archivedAt,
      nativeDecision: Boolean((row.decision as { sessionCommand?: unknown } | null)?.sessionCommand),
    }, Date.now(), approvalExpiryDays(process.env.OPERATOR_APPROVAL_EXPIRY_DAYS)),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface RecordApprovalRequestedParams {
  proposalId: string;
  /**
   * The DEFAULT addressee — the node operator. A connector proposal that
   * carries an owner DID is re-addressed to that owner instead (#2723, see
   * `resolveApprovalAddressee`); every node-level kind keeps this DID.
   */
  operatorDid: string;
  source: string;
  kind: string;
  summary: string;
  keysTouched: string[];
  detail: Record<string, unknown> | null;
  contentHash: string | null;
  /**
   * `notify.notifications.id` for the `operator.approval.requested` row,
   * when one exists. Null for a proposal raised in-process (#2247's /jin
   * vault-proposals route, which calls this function directly rather than
   * going through `POST /notify/api/send`'s webhook-secret-gated ingestion
   * — there is no notification row to reference).
   */
  notificationId: string | null;
  /**
   * The requesting agent's DID (#2337), when the source adapter supplied
   * one via the payload's optional `signerDid` field. Null for a legacy
   * bare-kind request or any source that omits it — `decideOperatorApproval`
   * then falls back to operator-only delivery.
   */
  signerDid: string | null;
}

/**
 * Persist a freshly-requested proposal. Upsert on `proposalId` so a plugin
 * retry (e.g. after a network blip on its own send) never fails with a
 * duplicate-key error — the row's content is refreshed but the state
 * machine, once a decision exists, must not silently rewind (a retry that
 * arrives after the operator already decided leaves the decision alone).
 */
export async function recordApprovalRequested(params: RecordApprovalRequestedParams): Promise<void> {
  const { proposalId, source, kind, summary, keysTouched, detail, contentHash, notificationId, signerDid } = params;
  // #2723: `operator_did` is "whose Inbox" — the connector owner for a connector proposal, else the node operator.
  const operatorDid = resolveApprovalAddressee({ kind, detail }, params.operatorDid);

  const [existing] = await db
    .select({ status: operatorApprovals.status })
    .from(operatorApprovals)
    .where(eq(operatorApprovals.proposalId, proposalId))
    .limit(1);

  if (existing) {
    log.info({ proposalId, currentStatus: existing.status }, 'operator approval already recorded — skipping re-insert');
    return;
  }

  await db.insert(operatorApprovals).values({
    proposalId,
    operatorDid,
    source,
    kind,
    summary,
    keysTouched,
    detail: publicApprovalDetail({ source, kind, detail }),
    contentHash,
    notificationId,
    signerDid,
    status: 'pending',
  });

  log.info({ proposalId, operatorDid, source, kind }, 'operator approval requested');

  // #2291: fire-and-forget web-push fan-out to the addressee's phone (#2723: the owner, for a connector proposal — never the node operator),
  // additive alongside the existing WS push `POST /notify/api/send` already
  // does (ws-push.ts) — the row just inserted above remains the sole
  // authority no matter what happens here. Deliberately NOT awaited: a slow
  // or unreachable push service must never add latency to this persist
  // path. The deep link opens /jin's confirm-card queue straight to this
  // proposal (see apps/kernel/app/jin/sw.js/route.ts's notificationclick).
  void pushWebNotificationToOperator(operatorDid, {
    title: `Operator approval needed — ${kind}`,
    body: summary,
    url: `/jin?proposalId=${encodeURIComponent(proposalId)}`,
  }).catch((err: unknown) => {
    log.error({ err: String(err), proposalId }, 'web-push fan-out failed (non-fatal)');
  });
}

async function loadApproval(proposalId: string): Promise<OperatorApprovalRow | undefined> {
  const [row] = await db
    .select()
    .from(operatorApprovals)
    .where(eq(operatorApprovals.proposalId, proposalId))
    .limit(1);
  return row;
}

export type DecideOperatorApprovalResult =
  | { ok: true; card: OperatorApprovalCard }
  | { ok: false; error: string; status: number };

const ARCHIVABLE_STATUSES = ['approved', 'denied', 'withdrawn', 'applied', 'expired'];

function isArchivableDecision(row: OperatorApprovalRow): boolean {
  return ARCHIVABLE_STATUSES.includes(row.status);
}

function archivedAtFor(row: OperatorApprovalRow, inboxDid: string): string | null {
  if (!isArchivableDecision(row)) return null;
  const markers = row.outcome?.inboxArchivedBy;
  if (!markers || typeof markers !== 'object' || !Object.hasOwn(markers, inboxDid)) return null;
  const marker = (markers as Record<string, unknown>)[inboxDid];
  return typeof marker === 'string' ? marker : null;
}

/**
 * Archive only the real addressee's decided approval. This unsigned
 * preference never applies a proposal, signs a decision, or deletes a row.
 * Merge against the live JSONB value in one UPDATE, preserving concurrent
 * markers and outcome metadata; the first timestamp for this DID wins.
 */
export async function archiveOperatorApproval(params: {
  proposalId: string;
  operatorDid: string;
}): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
  const { proposalId, operatorDid } = params;
  const row = await loadApproval(proposalId);
  if (!row) return { ok: false, error: 'Proposal not found', status: 404 };
  if (resolveApprovalAddressee(row, row.operatorDid) !== operatorDid) {
    return { ok: false, error: 'This proposal is not addressed to you', status: 403 };
  }
  if (!isArchivableDecision(row)) {
    return { ok: false, error: 'Only decided approvals may be archived', status: 409 };
  }

  const archivedAt = new Date().toISOString();
  const markers = sql`case
    when jsonb_typeof(${operatorApprovals.outcome}->'inboxArchivedBy') = 'object'
      then ${operatorApprovals.outcome}->'inboxArchivedBy'
    else '{}'::jsonb end`;
  const firstMarker = sql`case
    when jsonb_typeof((${markers})->${operatorDid}::text) = 'string'
      then (${markers})->${operatorDid}::text
    else to_jsonb(${archivedAt}::text) end`;
  const updated = await db.update(operatorApprovals).set({
    outcome: sql`jsonb_set(
      coalesce(${operatorApprovals.outcome}, '{}'::jsonb),
      '{inboxArchivedBy}',
      (${markers}) || jsonb_build_object(${operatorDid}::text, ${firstMarker})
    )`,
  }).where(and(
    eq(operatorApprovals.proposalId, proposalId),
    eq(operatorApprovals.operatorDid, row.operatorDid),
    inArray(operatorApprovals.status, ARCHIVABLE_STATUSES),
  )).returning({ proposalId: operatorApprovals.proposalId });
  if (!updated.length) {
    return { ok: false, error: 'Proposal changed before it could be archived', status: 409 };
  }
  return { ok: true };
}

export interface DecideOperatorApprovalParams {
  proposalId: string;
  /** Real authenticated identity, never a request-body claim. */
  identity?: Identity;
  replyMessage?: string;
  /** The REAL session DID deciding (#2723: must be the DID the row is addressed to — the connector owner, or the node operator for node-level kinds). */
  operatorDid: string;
  decision: ApprovalDecision;
  /**
   * The operator's chosen option (#2693): a decision-card option letter,
   * exec `allow-once`/`deny`, or a github TTL. Validated per kind
   * (`validateDecisionMode`) before anything is signed or persisted, and
   * covered by `operatorSignature` whenever present.
   */
  mode?: string;
  reason?: string;
  /** The operator's own countersignature over `{contentHash, decision, decidedAt}` (+ `mode` when set, #2693) (#2082). */
  operatorSignature?: OperatorCountersignature;
  /** Human wish for an org reset; the separate org signature is made only through explicit scoped custody. */
  actorSignature?: OperatorCountersignature;
  /**
   * Client-claimed decision timestamp (#2082) — REQUIRED and verified
   * (clock-skew bounded, then checked against `operatorSignature`) when
   * `operatorSignature` is present, since that's exactly the `decidedAt`
   * the client signed over. Ignored (the kernel assigns its own) when no
   * `operatorSignature` is supplied.
   */
  decidedAt?: string;
  /** Full principal wish over the kernel-granted command, not the legacy decision signature. */
  sessionCommand?: unknown;
}

/**
 * Bounds-check a client-claimed `decidedAt` (#2082) the same way
 * `@imajin/auth`'s `verify.ts` bounds a signed message's timestamp —
 * reusing `SIGNED_MESSAGE_MAX_AGE`/`FUTURE_TOLERANCE` rather than
 * inventing new constants for what is, structurally, the same clock-skew
 * problem.
 */
function isDecidedAtWithinClockSkew(decidedAt: string): boolean {
  const claimed = Date.parse(decidedAt);
  if (Number.isNaN(claimed)) return false;
  const age = Date.now() - claimed;
  return age <= SIGNED_MESSAGE_MAX_AGE && age >= -FUTURE_TOLERANCE;
}

/** The status a proposal must be in for a given decision to be legal. */
function requiredStatusFor(decision: ApprovalDecision): OperatorApprovalRow['status'] {
  return decision === 'withdrawn' ? 'approved' : 'pending';
}

/** The status a proposal moves to once a given decision is recorded. */
function nextStatusFor(decision: ApprovalDecision): OperatorApprovalRow['status'] {
  if (decision === 'approve') return 'approved';
  if (decision === 'reject') return 'denied';
  return 'withdrawn';
}

/**
 * #2693: the `mode` a decision carries must be one the approval's kind
 * actually offers — a card's option letter, exec allow-once/deny, a github
 * TTL; any other kind carries none. 400 before any state mutation or
 * signature, so an operator signature can never bind an unknown choice.
 * (exec.command's allow-once/deny-only rule, #2221, lives in the same
 * policy and keeps its message.)
 */
function checkDecisionMode(
  row: OperatorApprovalRow,
  decision: ApprovalDecision,
  mode: string | undefined,
): { ok: true } | { ok: false; error: string; status: number } {
  const result = validateDecisionMode(
    { source: row.source, kind: row.kind, detail: (row.detail as Record<string, unknown> | null) ?? null },
    decision,
    mode,
  );
  return result.ok ? { ok: true } : { ok: false, error: result.error, status: 400 };
}

/**
 * exec.command-only gate (#2221): refuses a decision once the request's own
 * `detail.expiresAt` has passed (409) — before any state mutation or
 * signature, same fail-closed posture as the status check above. The
 * allow-once/deny-only `mode` rule is part of {@link checkDecisionMode}. A
 * no-op for every other kind.
 */
function checkExecCommandGate(
  row: OperatorApprovalRow,
  decision: ApprovalDecision,
): { ok: true } | { ok: false; error: string; status: number } {
  if (row.kind !== EXEC_COMMAND_KIND) return { ok: true };
  if (decision === 'withdrawn') return { ok: true };

  const expiresAt = (row.detail as Record<string, unknown> | null)?.expiresAt;
  if (typeof expiresAt === 'string' && isExecCommandExpired({ expiresAt })) {
    return { ok: false, error: 'Approval has expired and can no longer be decided', status: 409 };
  }

  return { ok: true };
}

/** The pre-signature gates, in order: the kind's `mode` policy (400, #2693), then exec.command expiry (409). */
function checkDecisionGates(
  row: OperatorApprovalRow,
  decision: ApprovalDecision,
  mode: string | undefined,
): { ok: true } | { ok: false; error: string; status: number } {
  const modeGate = checkDecisionMode(row, decision, mode);
  if (!modeGate.ok) return modeGate;
  if (approvalExpiryReason(row, Date.now(), approvalExpiryDays(process.env.OPERATOR_APPROVAL_EXPIRY_DAYS))) {
    return { ok: false, error: 'Approval has expired and can no longer be decided', status: 409 };
  }
  return checkExecCommandGate(row, decision);
}

/**
 * #2294: `contentHash` computation, pulled out of `decideOperatorApproval`
 * so its own try/catch doesn't add to that function's cognitive complexity.
 * Returns `null` (never throws) when the row's stored fields can't be
 * canonicalized/hashed — the caller treats that as fail-closed: no decision
 * is persisted or published without a `contentHash`.
 */
function computeDecisionContentHash(row: OperatorApprovalRow, proposalId: string): string | null {
  try {
    return effectiveContentHash(row);
  } catch (err) {
    log.error({ err: String(err), proposalId }, 'failed to compute contentHash — refusing to decide (fail-closed, #2294)');
    return null;
  }
}

type DecidedAtResult = { ok: true; decidedAt: string } | { ok: false; error: string; status: number };

/**
 * Verifies the optional operator countersignature (#2082) and resolves the
 * `decidedAt` to persist/publish — extracted out of `decideOperatorApproval`
 * to keep that function's own cognitive complexity down. With no
 * `operatorSignature`, the kernel assigns `decidedAt` itself; with one, the
 * client-claimed `decidedAt` is bounds-checked and the signature is verified
 * against it before it's trusted.
 */
async function resolveDecidedAt(
  proposalId: string,
  operatorDid: string,
  decision: ApprovalDecision,
  mode: string | undefined,
  contentHash: string,
  options: {
    operatorSignature?: OperatorCountersignature;
    claimedDecidedAt?: string;
    replyMessage?: string;
  },
): Promise<DecidedAtResult> {
  const { operatorSignature, claimedDecidedAt, replyMessage } = options;
  if (!operatorSignature) {
    return { ok: true, decidedAt: new Date().toISOString() };
  }
  if (!claimedDecidedAt || !isDecidedAtWithinClockSkew(claimedDecidedAt)) {
    return {
      ok: false,
      error: 'decidedAt must be supplied and within the accepted clock-skew window when operatorSignature is present',
      status: 400,
    };
  }
  const verification = await verifyOperatorCountersignature(
    operatorDid,
    {
      contentHash, decision, decidedAt: claimedDecidedAt, ...(mode === undefined ? {} : { mode }),
      ...(replyMessage === undefined ? {} : { replyMessage }),
    },
    operatorSignature,
  );
  if (!verification.ok) {
    log.warn({ proposalId, operatorDid, reason: verification.error }, 'operator countersignature rejected');
    return { ok: false, error: verification.error, status: 400 };
  }
  return { ok: true, decidedAt: claimedDecidedAt };
}

/**
 * #2337: `operator.approval.decided` must reach BOTH the requesting agent
 * (`signerDid`, captured at request time — see `recordApprovalRequested`)
 * and the operator that decided it. `bus.publish`'s `subject` addresses
 * exactly one DID at a time — it drives both the #1884 grant-bound
 * event-subscription fan-out (`packages/bus/src/subscriptions.ts`) and the
 * notify reactor's default recipient (`packages/bus/src/reactors/
 * notify.ts`) — so this publishes the SAME signed payload once per
 * distinct recipient rather than forking the wire shape (no new field, no
 * array-valued `subject`). Deduped via `Set` so a proposal whose
 * `signerDid` happens to equal the operator DID is never published twice.
 * Each publish is independently non-fatal, matching every other bus-publish
 * call site in this module: one recipient's fan-out failing must never
 * suppress the other's, nor undo the already-persisted decision.
 */
async function publishApprovalDecided(
  proposalId: string,
  operatorDid: string,
  signerDid: string | null,
  payload: OperatorApprovalDecidedPayload,
): Promise<void> {
  const recipients = new Set([operatorDid, ...(signerDid ? [signerDid] : [])]);
  // Sequential on purpose: the operator is notified first, then the requesting agent.
  await forEachSequential(recipients, async (subject) => {
    try {
      await bus.publish('operator.approval.decided', {
        issuer: operatorDid,
        subject,
        scope: 'operator',
        payload,
      });
    } catch (err) {
      log.error({ err: String(err), proposalId, subject }, 'operator.approval.decided publish failed (non-fatal)');
    }
  });
}

type ApprovalCommandResult =
  | { ok: true; frame: SessionCommandFrame | null; binding: SessionBinding | null }
  | { ok: false; error: string; status: number };

/** Resolve the native rail before updating. A verified bound request never falls back to legacy. */
async function resolveApprovalCommand(
  row: OperatorApprovalRow,
  params: DecideOperatorApprovalParams,
): Promise<ApprovalCommandResult> {
  const binding = await bindingFor(row);
  if (!binding) {
    if (await usesNativeRail(row)) return { ok: false, error: 'Native approval binding is no longer commandable', status: 409 };
    return params.sessionCommand === undefined
      ? { ok: true, frame: null, binding: null }
      : { ok: false, error: 'No verified native approval binding', status: 400 };
  }
  if (params.decision === 'withdrawn' || !params.sessionCommand) {
    return { ok: false, error: 'A full signed session command is required for this native approval', status: 400 };
  }
  const { verifySessionCommand, SessionCommandError } = await commandService();
  let frame: SessionCommandFrame;
  try {
    frame = await verifySessionCommand(binding.loopId, params.operatorDid, params.sessionCommand, { approvalId: binding.approvalId });
  } catch (error) {
    if (error instanceof SessionCommandError) return { ok: false, error: error.message, status: error.status };
    if (error instanceof ZodError) return { ok: false, error: 'Malformed session command wish', status: 400 };
    throw error;
  }
  const expectedType = params.decision === 'approve' ? 'session.approve' : 'session.deny';
  if (frame.type !== expectedType || frame.to !== binding.agentDid || frame.principal !== binding.principalDid) {
    return { ok: false, error: 'Session command does not match the native approval decision', status: 400 };
  }
  if (frame.payload.approvalId !== binding.approvalId || frame.payload.loopId !== binding.loopId || frame.payload.kind !== 'exec') {
    return { ok: false, error: 'Session command native approval target mismatch', status: 400 };
  }
  return { ok: true, frame, binding };
}

/** UPDATE RETURNING is the compare-and-set authority; a duplicate command rolls back the decision. */
async function commitNativeDecision(
  row: OperatorApprovalRow,
  decision: OperatorApprovalRow['decision'],
  status: OperatorApprovalRow['status'],
  frame: SessionCommandFrame,
  binding: SessionBinding,
): Promise<boolean> {
  const { insertSessionCommand } = await commandService();
  return db.transaction(async (tx) => {
    const won = await tx.update(operatorApprovals)
      .set({ status, decision, updatedAt: new Date() })
      .where(and(eq(operatorApprovals.proposalId, row.proposalId), eq(operatorApprovals.status, 'pending')))
      .returning({ proposalId: operatorApprovals.proposalId });
    if (won.length === 0) return false;
    if (!await insertSessionCommand(tx, binding.loopId, frame)) throw new Error('Session command already recorded');
    return true;
  });
}

async function persistAndPublishDecision(
  row: OperatorApprovalRow,
  params: DecideOperatorApprovalParams,
  signedDecision: { payload: OperatorApprovalDecidedPayload; signature: string; senderPubkey: string },
  command: Extract<ApprovalCommandResult, { ok: true }>,
): Promise<boolean> {
  const status = nextStatusFor(params.decision);
  if (command.frame && command.binding) {
    const won = await commitNativeDecision(row, { ...signedDecision, sessionCommand: command.frame }, status, command.frame, command.binding);
    if (!won) return false;
    const { deliverSessionCommand } = await commandService();
    await deliverSessionCommand(command.binding.loopId, command.frame);
    return true;
  }
  const won = await db.update(operatorApprovals)
    .set({ status, decision: signedDecision, updatedAt: new Date() })
    .where(and(eq(operatorApprovals.proposalId, row.proposalId), eq(operatorApprovals.status, requiredStatusFor(params.decision))))
    .returning({ proposalId: operatorApprovals.proposalId });
  if (!won.length) return false;
  await publishApprovalDecided(row.proposalId, params.operatorDid, row.signerDid, signedDecision.payload);
  return true;
}

/**
 * Record the operator's decision: sign a kernel-witnessed attestation,
 * advance the proposal's state machine, and publish `operator.approval.decided`
 * for the plugin to consume. Fail-closed: a proposal not in the state this
 * decision requires is rejected before any signature is produced — in
 * particular `withdrawn` is only legal from `approved` ("pending-apply"),
 * never once `applied`.
 */
async function decideReachApproval(row: OperatorApprovalRow, params: DecideOperatorApprovalParams): Promise<DecideOperatorApprovalResult> {
  const { identity, operatorSignature, mode, replyMessage } = params;
  if (identity?.id !== params.operatorDid || !await canDecideReach(identity, row.operatorDid)) {
    return { ok: false, status: 403, error: 'Only the principal or a verified act-as admin may decide this Reach card' };
  }
  const gate = checkDecisionGates(row, params.decision, mode);
  if (!gate.ok) return gate;
  if (!validReachReply(mode, replyMessage)) return { ok: false, status: 400, error: 'replyMessage is required only for reply (non-empty, max 16000 characters)' };
  if (!operatorSignature) return { ok: false, status: 400, error: 'Operator countersignature is required for Reach decisions' };
  const contentHash = computeDecisionContentHash(row, row.proposalId);
  if (!contentHash) return { ok: false, status: 500, error: 'Unable to compute contentHash' };
  // Exact authenticated retries recover the committed result without executing twice.
  const previous = (row.decision as { payload?: OperatorApprovalDecidedPayload } | null)?.payload;
  if (row.status === 'applied' && previous && previous.decidedBy === identity.id
    && previous.decidedAt === params.decidedAt && previous.mode === mode && previous.replyMessage === replyMessage
    && canonicalize(previous.operatorSignature) === canonicalize(operatorSignature)) {
    await publishApprovalDecided(row.proposalId, row.operatorDid, row.signerDid, previous);
    return { ok: true, card: toCard(row) };
  }
  if (row.status !== 'pending') return { ok: false, status: 409, error: 'Proposal is no longer awaiting a decision' };
  const time = await resolveDecidedAt(row.proposalId, identity.id, params.decision, mode, contentHash, {
    operatorSignature, claimedDecidedAt: params.decidedAt, replyMessage,
  });
  if (!time.ok) return time;
  const payload: OperatorApprovalDecidedPayload = {
    proposalId: row.proposalId, source: row.source, kind: row.kind,
    decision: params.decision, mode, decidedBy: identity.id, decidedAt: time.decidedAt,
    ...(replyMessage === undefined ? {} : { replyMessage }), operatorSignature,
    contentHash: toWireContentHash(contentHash),
  };
  const node = getNodeSigningIdentity();
  const signed = { payload, signature: authCrypto.signSync(canonicalize(payload), node.privateKeyHex), senderPubkey: node.senderPubkey };
  try {
    await commitReachDecision(row, signed, identity);
  } catch (error) {
    if (error instanceof ReachDecisionError) return { ok: false, status: error.status, error: error.message };
    throw error;
  }
  await publishApprovalDecided(row.proposalId, row.operatorDid, row.signerDid, payload);
  const fresh = await loadApproval(row.proposalId);
  return { ok: true, card: toCard(fresh ?? { ...row, status: 'applied', decision: signed }) };
}

export async function decideOperatorApproval(
  params: DecideOperatorApprovalParams,
): Promise<DecideOperatorApprovalResult> {
  const row = await loadApproval(params.proposalId);
  if (!row) {
    return { ok: false, error: 'Proposal not found', status: 404 };
  }
  if (isReachApproval(row)) return decideReachApproval(row, params);
  if (params.replyMessage !== undefined) return { ok: false, status: 400, error: 'replyMessage is only supported for Reach decisions' };
  if (isSessionResetApproval(row)) return decideSessionResetApproval(row, params);
  if (params.actorSignature) return { ok: false, status: 400, error: 'actorSignature is only supported for org session reset' };
  if (params.identity?.actingAs || params.identity?.actingFor) return { ok: false, status: 403, error: 'Other approval kinds are self-only' };
  return decideLegacyApproval(row, params);
}

async function decideSessionResetApproval(
  row: OperatorApprovalRow, params: DecideOperatorApprovalParams,
): Promise<DecideOperatorApprovalResult> {
  const identity = params.identity;
  if (identity?.id !== params.operatorDid || !await sessionResetPrincipal(identity, row.operatorDid)) {
    return { ok: false, status: 403, error: 'Session reset requires the principal or an explicitly granted human org controller' };
  }
  if (row.status !== requiredStatusFor(params.decision)) return { ok: false, status: 409, error: decisionStatusError(row.status) };
  const gate = checkDecisionGates(row, params.decision, params.mode);
  if (!gate.ok) return gate;
  if (!validSessionResetRequest(row) || !await verifyApprovalBridge(row)) {
    return { ok: false, status: 400, error: 'Verified request-bound session reset approval required' };
  }
  if (!identity.actingAs) {
    if (params.actorSignature || !params.operatorSignature) return { ok: false, status: 400, error: 'Personal reset requires only the principal countersignature' };
    return decideLegacyApproval(row, params);
  }
  return decideOrgReset(row, params, identity);
}

async function decideOrgReset(
  row: OperatorApprovalRow, params: DecideOperatorApprovalParams, identity: Identity,
): Promise<DecideOperatorApprovalResult> {
  if (!params.actorSignature || params.operatorSignature) {
    return { ok: false, status: 400, error: 'Org reset requires actorSignature, not a substituted operatorSignature' };
  }
  const contentHash = row.contentHash!;
  const time = await resolveDecidedAt(row.proposalId, identity.id, params.decision, undefined, contentHash, {
    operatorSignature: params.actorSignature, claimedDecidedAt: params.decidedAt,
  });
  if (!time.ok) return time;
  const operatorSignature = await countersignOrgReset(row.operatorDid, {
    contentHash, decision: params.decision, decidedAt: time.decidedAt,
  });
  if (!operatorSignature) return { ok: false, status: 403, error: 'Explicit organization reset signing custody is unavailable' };
  if (!await sessionResetPrincipal(identity, row.operatorDid)) {
    return { ok: false, status: 403, error: 'Organization reset authority changed before the decision' };
  }
  return decideLegacyApproval(row, { ...params, operatorDid: row.operatorDid, operatorSignature });
}

function decisionStatusError(status: string): string {
  return status === 'expired'
    ? 'Approval has expired and can no longer be decided'
    : `Proposal is not awaiting this decision (status: ${status})`;
}

async function decideLegacyApproval(row: OperatorApprovalRow, params: DecideOperatorApprovalParams): Promise<DecideOperatorApprovalResult> {
  const { proposalId, operatorDid, decision, mode, reason, operatorSignature, decidedAt: claimedDecidedAt } = params;
  // #2723: owner-only. `operatorDid` here is the REAL session DID; it must be
  // the DID the row is addressed to. A connector proposal is addressed to its
  // owner even if a legacy row still carries the node operator's DID.
  if (resolveApprovalAddressee(row, row.operatorDid) !== operatorDid) {
    return { ok: false, error: 'This proposal is not addressed to you', status: 403 };
  }
  await cleanupAppSecretStaging(row);

  const requiredStatus = requiredStatusFor(decision);
  if (row.status !== requiredStatus) {
    return {
      ok: false,
      error: decisionStatusError(row.status),
      status: 409,
    };
  }

  const gate = checkDecisionGates(row, decision, mode);
  if (!gate.ok) {
    return { ok: false, error: gate.error, status: gate.status };
  }
  const command = await resolveApprovalCommand(row, params);
  if (!command.ok) return command;

  // #2294: contentHash is required on the `operator.approval.decided` bus
  // payload — it's the exact digest a source adapter's #2084 echo check
  // (e.g. `ima-jin/openclaw-imajin-plugin`'s gateway-approvals bridge)
  // compares against what it staged for this proposal, and it's also what
  // the operator's own countersignature (below) covers. Computed once, from
  // the row's own stable stored fields, BEFORE any state mutation or
  // signature — a row whose fields can't be canonicalized/hashed must never
  // reach a persisted decision or a published event with no way to
  // honestly echo what was decided (fail-closed).
  const contentHash = computeDecisionContentHash(row, proposalId);
  if (!contentHash) {
    return { ok: false, error: 'Unable to compute contentHash for this proposal', status: 500 };
  }

  // #2082: once the per-node flag is on, a decision with no operator
  // countersignature is rejected before any state mutation or witness
  // signature is produced — this is the "kernel-forged decision" guard.
  if ((isOperatorCountersignRequired() || row.kind === APPS_REINSTATE_KIND) && !operatorSignature) {
    return { ok: false, error: 'Operator countersignature is required on this node', status: 400 };
  }

  const decidedAtResult = await resolveDecidedAt(proposalId, operatorDid, decision, mode, contentHash, {
    operatorSignature, claimedDecidedAt,
  });
  if (!decidedAtResult.ok) {
    return { ok: false, error: decidedAtResult.error, status: decidedAtResult.status };
  }
  const { decidedAt } = decidedAtResult;

  const identity = getNodeSigningIdentity();
  const payload: OperatorApprovalDecidedPayload = {
    proposalId,
    source: row.source,
    kind: row.kind,
    decision,
    ...(mode ? { mode } : {}),
    decidedBy: operatorDid,
    ...(params.identity?.actingAs ? { actorDid: params.identity.id, actorSignature: params.actorSignature } : {}),
    decidedAt,
    ...(reason ? { reason } : {}),
    ...(operatorSignature ? { operatorSignature } : {}),
    contentHash: toWireContentHash(contentHash),
  };
  const signature = authCrypto.signSync(canonicalize(payload), identity.privateKeyHex);
  const signedDecision = { payload, signature, senderPubkey: identity.senderPubkey };

  const nextStatus = nextStatusFor(decision);
  const now = new Date();
  const committed = await persistAndPublishDecision(row, params, signedDecision, command);
  if (!committed) return { ok: false, error: 'Proposal changed before this decision could be committed', status: 409 };

  log.info({ proposalId, operatorDid, signerDid: row.signerDid, decision }, 'operator approval decided');

  const fresh = await loadApproval(proposalId);
  // Consult persisted state: a concurrent approval must never lose its input.
  if (fresh) await cleanupAppSecretStaging(fresh);
  const card = toCard(fresh ?? { ...row, status: nextStatus, decision: signedDecision, updatedAt: now });
  return { ok: true, card: command.binding ? { ...card, outcome: null, appliedAt: null, sessionBinding: command.binding } : card };
}

/**
 * Record that the plugin confirmed the Gateway applied an approved
 * proposal. Minimal by design (#2059 task 4): no signature, no new event —
 * just the state /jin needs to show "applied" instead of "approved".
 * Idempotent: applying an already-applied proposal is a no-op success, and
 * a proposal not currently `approved` is left untouched.
 */
export async function markApplied(proposalId: string): Promise<{ ok: boolean }> {
  const row = await loadApproval(proposalId);
  if (!row) return { ok: false };
  if (await usesNativeRail(row)) return { ok: false };
  if (row.status === 'applied') return { ok: true };
  const expiry = row.outcome?.approvalExpiry as { previousStatus?: string; report?: unknown } | undefined;
  if (row.status === 'expired' && expiry?.report) return { ok: false };
  if (row.status !== 'approved' && !(row.status === 'expired' && expiry?.previousStatus === 'approved')) return { ok: false };

  const won = await db
    .update(operatorApprovals)
    .set({ status: 'applied', appliedAt: new Date(), updatedAt: new Date() })
    .where(and(
      eq(operatorApprovals.proposalId, proposalId),
      eq(operatorApprovals.status, row.status),
      sql`${operatorApprovals.outcome}->'approvalExpiry'->'report' is null`,
    )).returning({ proposalId: operatorApprovals.proposalId });
  if (!won.length) return { ok: false };

  log.info({ proposalId }, 'operator approval applied');
  return { ok: true };
}

/**
 * Attach a post-exec outcome (#2221 scope item 4) reported by the
 * gateway-exec bridge once OpenClaw finishes running an allow-once'd
 * command. Deliberately minimal, same posture as `markApplied`: no
 * signature, no new bus event, just data the card displays. Scoped to
 * exec.command — no other kind has "the command finished running"
 * semantics today. Idempotent: re-posting overwrites with the latest
 * report rather than erroring, since the bridge's own retry contract
 * (mirroring the apply-confirmation hook) may resend.
 */
export async function attachApprovalOutcome(
  proposalId: string,
  outcome: ExecCommandOutcome,
): Promise<{ ok: boolean; error?: string }> {
  const row = await loadApproval(proposalId);
  if (!row) return { ok: false, error: 'Proposal not found' };
  if (row.kind !== EXEC_COMMAND_KIND) {
    return { ok: false, error: 'Outcome attachment is only supported for exec.command approvals' };
  }
  if (await usesNativeRail(row)) return { ok: false, error: 'Native command outcomes require a correlated signed agent attestation' };
  if (row.status === 'expired' && (row.outcome?.approvalExpiry as { report?: unknown } | undefined)?.report) {
    return { ok: false, error: 'Signer-retired proposals cannot receive execution outcomes' };
  }

  await db
    .update(operatorApprovals)
    .set({
      outcome: sql`coalesce(${operatorApprovals.outcome}, '{}'::jsonb) || ${JSON.stringify(outcome)}::jsonb`,
      ...(row.status === 'approved' ? { status: 'applied', appliedAt: new Date() } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(operatorApprovals.proposalId, proposalId), eq(operatorApprovals.status, row.status)));

  log.info({ proposalId, exitCode: outcome.exitCode }, 'exec.command outcome attached');
  return { ok: true };
}

/**
 * List every proposal ever addressed to `inboxDid`, newest first — the
 * Inbox read (#2723: scoped to the session DID, so the node operator gets
 * node-level kinds plus their OWN connector proposals, and nobody's
 * connector proposal appears in anyone else's list). Optionally scoped to
 * one `source` (#2152), e.g. the /jin panel's own `?source=` filter —
 * never a security boundary, just a view filter.
 *
 * "Addressed to" is `resolveApprovalAddressee`, not the raw column: a
 * legacy connector row still stored under the node operator's DID is
 * excluded from the operator's list and included in its owner's, so
 * visibility never depends on the backlog re-address having run. The SQL
 * `OR` only widens the candidate set to those owner-matching rows; the
 * in-memory filter is the authority.
 */
export async function listApprovalsForOperator(
  inboxDid: string,
  options: { source?: string; includeHistory?: boolean } = {},
): Promise<OperatorApprovalCard[]> {
  const candidate = or(
    eq(operatorApprovals.operatorDid, inboxDid),
    sql`${operatorApprovals.detail}->>'ownerDid' = ${inboxDid}`,
  );
  const conditions = [candidate];
  if (options.source) conditions.push(eq(operatorApprovals.source, options.source));

  const rows = await db
    .select()
    .from(operatorApprovals)
    .where(and(...conditions))
    .orderBy(desc(operatorApprovals.createdAt));
  const cards = await Promise.all(rows
    .filter((row) => resolveApprovalAddressee(row, row.operatorDid) === inboxDid)
    .map((row) => boundCard(row, archivedAtFor(row, inboxDid))));
  return options.includeHistory === false ? cards.filter(card => card.actionable) : cards;
}
