'use client';

import { SummaryCard } from '@imajin/ui';
import { approvalNeedsAction } from './summary-attention';
import { VaultRenewalApproval } from './vault-renewal-approval';

import { VaultImportApproval } from './vault-import-approval';
import { CloudflareApprovalDetail } from './cloudflare-approval-detail';

/**
 * Operator approvals panel for the `/jin` kernel dashboard (#2059,
 * generalized to a per-source renderer registry by #2152).
 *
 * Renders pending `operator.approval.requested` proposals as a confirm
 * card, mirroring the proposals table in page.tsx and the
 * polling/silent-refresh conventions of usage-feed-panel.tsx. Tapping
 * Approve/Reject signs and publishes an `operator.approval.decided` event
 * through `POST /jin/api/operator-approvals/:proposalId/decision` — the
 * kernel is the one that signs, this component only makes the
 * authenticated tap.
 *
 * `source` (open vocabulary, e.g. 'system-agent', 'skill-workshop') keys a
 * small renderer registry (#2152): each entry supplies its own detail
 * rendering and Approve/Reject button labels (`decisionLabels`), so a new
 * source needs only a registry entry here — never a change to the polling,
 * auth, or decision-post plumbing below. The default renderer (used for
 * 'system-agent' and any unregistered source) reproduces the original
 * #2059 card exactly: summary + keys-touched, Approve/Deny labels.
 *
 * Renders NOTHING (not even a header) when the signed-in identity is not
 * the node operator AND has nothing addressed to them (#2723: the Inbox is
 * per-principal — `GET /jin/api/operator-approvals` returns exactly the rows
 * addressed to the session DID, e.g. a connector owner's own GitHub
 * proposals). This panel takes that at face value rather than trying to
 * distinguish "no data" from "not allowed".
 *
 * #2082: before POSTing a decision, this component signs `canonicalize({
 * contentHash, decidedAt, decision[, mode]})` (#2693: the chosen option
 * — card letter / allow-once / TTL — is covered too) with the operator's OWN key — the
 * same Ed25519 keypair already held client-side in `localStorage.
 * imajin_keypair` for login/registration (see `../auth/login/components/
 * KeyAuthTab.tsx`, the pattern this mirrors: a dynamic `@noble/ed25519`
 * import rather than pulling the server-oriented `@imajin/auth` package
 * into a client bundle). This is a genuine second signature alongside the
 * kernel's own witness signature — the whole point of #2082 is that the
 * kernel is no longer the only party whose signature the decision carries.
 * If no local keypair is found (e.g. this browser only ever used a
 * cookie session), the decision POSTs without `operatorSignature`; the
 * kernel accepts that unless `OPERATOR_COUNTERSIGN_REQUIRED` is on, in
 * which case the resulting 400 surfaces through the existing error flash.
 *
 * #2323: `source: 'decision'` (DecisionCard v1, `kind: 'decision:card'`)
 * renders its a/b/c… options as countersign buttons through the same
 * `renderPendingActions` hook (see `./decision-card-detail.tsx`); the chosen
 * option letter rides in the decision POST's `mode`.
 *
 * #2359: the confirm rail is self-only. When `GET /jin/api/operator-
 * approvals` reports an `actAs` context (the acting DID differs from the
 * real session DID), the queue still renders in full — hiding it would
 * only make the act-as state harder to notice — but every decision
 * control is replaced by an explanatory line. The server refuses these
 * decisions with 403 `act_as_not_permitted` regardless; this is the
 * affordance catching up with the rule, not the rule itself.
 * #2597 adds one narrow exception: server-verified act-as admins may act on
 * Reach/knock cards using their own signing key. Request-bound org resets
 * also sign the human wish, with explicit reset grants and org signing custody
 * enforced server-side. Other sources remain self-only; neither exception
 * uses the unsigned-key compatibility fallback.
 */
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useCancellableTimeout } from './use-cancellable-timeout';
import { useFlashNotice } from './use-flash-notice';
import { approvalCardAnchorId, APPROVALS_REFRESH_EVENT } from './approval-anchor';
import { ApprovalInbox, isDecidedCard } from './approval-inbox';
import { ProvisionDeclarationsPreview } from './provision-declarations-preview';
import { proposeClaimReissue } from './provision-reissue';
import { DecisionCardDetail, DecisionCardOptions } from './decision-card-detail';
import { ReachApprovalActions, ReachApprovalDetail, isReachApproval, type InboxDecisionHandler } from './reach-approval-card';
import { DECISION_APPROVAL_SOURCE, parseDecisionCardView } from '@/src/lib/decisions/view';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { revokeTierLabel } from '@/src/lib/vault/revoke-tier';
import { APPS_SERVICE_SCOPES_KIND } from '@/src/lib/apps/service-scopes-kind';
import { APPS_FEATURED_KIND } from '@/src/lib/apps/featured-kind';
import { APPS_REINSTATE_KIND } from '@/src/lib/apps/reinstate-kind';
import { isAppSecretsKind } from '@/src/lib/apps/secrets-kind';
import { validateSecrets } from '@/src/lib/apps/secret-declarations';
import { prepareSignedSessionCommand } from './session-command-client';
import type { SessionCommandFrame } from '@/src/lib/jin/session-command-contract';
import { getActingAsHeaders, setActingAs } from '@imajin/ui/server';
import { PersonalApprovalsNotice, type PersonalInboxAttention } from './personal-approvals-notice';
import { approvalAge, isApprovalActionable } from '@/src/lib/notify/approval-attention';
import { isSessionResetApproval } from '@/src/lib/notify/session-reset-contract';

interface StoredKeypair {
  privateKey: string;
  publicKey: string;
}

function approvalStatusBadge(approval: OperatorApprovalCard): ReactNode {
  const expiry = approval.outcome?.approvalExpiry as { reason?: string; previousStatus?: string; state?: string } | undefined;
  if (approval.status === 'expired' && expiry) {
    const state = expiry.state === 'superseded' ? 'superseded' : 'expired';
    return <span className="text-xs text-gray-400">
      {state}{expiry.previousStatus === 'approved' ? ' (not applied)' : ''} — {expiry.reason}
    </span>;
  }
  if (approval.sessionOutcome) {
    const label = approval.sessionOutcome.outcome === 'completed'
      ? 'Approval resolved — agent attested' : 'Approval resolution failed — agent attested';
    return <span className="text-xs text-amber-300">{label}</span>;
  }
  if (approval.sessionBinding && ['approved', 'denied', 'applied'].includes(approval.status)) {
    return <span className="text-xs text-amber-300">Awaiting signed agent outcome</span>;
  }
  return statusBadge(approval.status);
}

function decisionSuccessNotice(approval: OperatorApprovalCard, decision: DecisionAction): string {
  return approval.sessionBinding ? 'Decision recorded — awaiting signed agent attestation.' : `Proposal ${decision}.`;
}

/** Render once beside either lane's shared controller, including one-time response secrets. */
export function ApprovalControllerNotices({ controller }: Readonly<{ controller: ReturnType<typeof useRunApprovals> }>) {
  const {
    flash, actAs, reachActAsAllowed, revealedBearer, setRevealedBearer, revealedClaimCode, setRevealedClaimCode,
    claimNotice, setClaimNotice, reissuing, handleReissue,
  } = controller;
  return (
    <>
      {flash && <div className={`mb-3 px-3 py-2 rounded text-xs font-medium ${
        flash.type === 'ok' ? 'bg-green-900/40 text-green-300' : 'bg-red-900/40 text-red-300'
      }`}>{flash.msg}</div>}
      {revealedBearer && <RevealedBearerBanner revealed={revealedBearer} onDismiss={() => setRevealedBearer(null)} />}
      {revealedClaimCode && <RevealedClaimCodeBanner revealed={revealedClaimCode} onDismiss={() => setRevealedClaimCode(null)} />}
      {claimNotice && <ClaimCodeNoticeBanner notice={claimNotice} busy={reissuing}
        onReissue={() => void handleReissue(claimNotice)} onDismiss={() => setClaimNotice(null)} />}
      {actAs && <ActAsReadOnlyNotice actAs={actAs} reachActAsAllowed={reachActAsAllowed} />}
    </>
  );
}

async function commandForDecision(
  approval: OperatorApprovalCard,
  decision: DecisionAction,
  prepareCommand: typeof prepareSignedSessionCommand,
): Promise<SessionCommandFrame | undefined> {
  if (!approval.sessionBinding) return undefined;
  if (decision === 'withdrawn') throw new Error('A submitted native decision cannot be withdrawn');
  const { loopId, approvalId } = approval.sessionBinding;
  return prepareCommand(loopId, decision === 'approve' ? 'session.approve' : 'session.deny', {
    loopId, approvalId, kind: 'exec',
  });
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Canonical JSON for `{contentHash, decidedAt, decision}` plus `mode` when
 * the decision carries one (#2693) — sorted alphabetically to match
 * `@imajin/auth`'s `canonicalize` (contentHash < decidedAt < decision <
 * mode), inlined rather than imported so this client bundle never pulls in
 * the server-oriented `@imajin/auth` package (see module docs above).
 * `mode` is left off entirely when absent, so a mode-less decision signs
 * exactly what it did before #2693.
 */
export function canonicalizeCountersignFields(fields: {
  contentHash: string;
  decidedAt: string;
  decision: string;
  mode?: string;
  replyMessage?: string;
}): string {
  const modePart = fields.mode === undefined ? '' : `,"mode":${JSON.stringify(fields.mode)}`;
  const replyPart = fields.replyMessage === undefined ? '' : `,"replyMessage":${JSON.stringify(fields.replyMessage)}`;
  return `{"contentHash":${JSON.stringify(fields.contentHash)},"decidedAt":${JSON.stringify(fields.decidedAt)},"decision":${JSON.stringify(fields.decision)}${modePart}${replyPart}}`;
}

interface OperatorSignature {
  keyId: string;
  alg: 'ed25519';
  sig: string;
}

/**
 * Sign `{contentHash, decidedAt, decision[, mode]}` with the operator's
 * local keypair, if one is present. Returns `null` (never throws) when
 * there's no local keypair or signing fails for any reason — the caller
 * falls back to submitting without `operatorSignature`. `mode` is the
 * chosen option (card letter / allow-once / TTL, #2693): picking it IS the
 * signing event, so it is part of what's signed.
 */
async function signOperatorDecision(fields: {
  contentHash: string;
  decidedAt: string;
  decision: string;
  mode?: string;
  replyMessage?: string;
}): Promise<OperatorSignature | null> {
  if (typeof window === 'undefined') return null;
  const stored = localStorage.getItem('imajin_keypair');
  if (!stored) return null;

  try {
    const { privateKey, publicKey } = JSON.parse(stored) as Partial<StoredKeypair>;
    if (!privateKey || !publicKey) return null;

    const ed = await import('@noble/ed25519');
    const { sha512 } = await import('@noble/hashes/sha2.js');
    (ed.etc as { sha512Sync?: (...m: Uint8Array[]) => Uint8Array }).sha512Sync = (...m: Uint8Array[]) => sha512(ed.etc.concatBytes(...m));

    const canonical = canonicalizeCountersignFields(fields);
    const msgBytes = new TextEncoder().encode(canonical);
    const sigBytes = await ed.signAsync(msgBytes, hexToBytes(privateKey));
    const sig = Array.from(sigBytes).map(b => b.toString(16).padStart(2, '0')).join('');

    return { keyId: publicKey, alg: 'ed25519', sig };
  } catch {
    return null;
  }
}

const POLL_INTERVAL_MS = 5000;

async function signedDecisionBody(
  approval: OperatorApprovalCard,
  decision: DecisionAction,
  mode: string | undefined,
  replyMessage: string | undefined,
  prepareCommand: typeof prepareSignedSessionCommand,
  actingAsOrg = false,
): Promise<Record<string, unknown>> {
  const decidedAt = new Date().toISOString();
  const choice = {
    decision,
    ...(mode ? { mode } : {}),
    ...(replyMessage === undefined ? {} : { replyMessage }),
  };
  const operatorSignature = await signOperatorDecision({ contentHash: approval.contentHash, decidedAt, ...choice });
  if (isSessionResetApproval(approval)) {
    if (!operatorSignature) throw new Error('Your own signing key is required for a session reset. Sign in with your key on this device.');
    if (actingAsOrg) return { ...choice, decidedAt, actorSignature: operatorSignature };
  }
  if (isReachApproval(approval) && !operatorSignature) {
    throw new Error('Your own signing key is required for Reach and knock actions. Sign in with your key on this device.');
  }
  const sessionCommand = await commandForDecision(approval, decision, prepareCommand);
  return {
    ...choice,
    ...(operatorSignature ? { decidedAt, operatorSignature } : {}),
    ...(sessionCommand ? { sessionCommand } : {}),
  };
}

// #2293: 'expired' is a github:*-only terminal (a windowed approval whose
// TTL lapsed unused, or one withdrawn early) — added to the shared status
// vocabulary rather than forking a github-specific type, same posture as
// #2221 extending `outcome` for one kind without a kind-specific type.
type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'withdrawn' | 'applied' | 'expired';
export type DecisionAction = 'approve' | 'reject' | 'withdrawn';

export interface OperatorApprovalCard {
  proposalId: string;
  /** Recorded requesting agent, never inferred from a harness or the card's source category. */
  signerDid?: string | null;
  /** Open vocabulary namespace, e.g. 'system-agent', 'skill-workshop' (#2152). */
  source: string;
  /** '<source>:<subkind>', e.g. 'system-agent:restart' (#2152). */
  kind: string;
  summary: string;
  keysTouched: string[];
  /** Optional per-source structured detail (#2152) — e.g. skill-workshop's diff summary. */
  detail: Record<string, unknown> | null;
  /** Server verified the requesting agent's signature over the original detail. */
  bridgeVerified?: boolean;
  /** sha256 hex digest the operator's countersignature covers (#2082) — always present. */
  contentHash: string;
  status: ApprovalStatus;
  decision: { decidedBy: string; decidedAt: string; reason?: string; mode?: string } | null;
  /** Post-exec outcome follow-up (#2221 exec.command exitCode/durationMs/outputHash; #2293 github approvedUntil/ownerAuthorization) — null until decided. */
  outcome: Record<string, unknown> | null;
  appliedAt: string | null;
  archivedAt?: string | null;
  actionable?: boolean;
  createdAt: string;
  sessionBinding?: { loopId: string; principalDid: string; agentDid: string; approvalId: string } | null;
  sessionOutcome?: { commandId: string; outcome: 'completed' | 'failed'; at: string; reason?: string } | null;
}

/** True once a pending approval's own `detail.expiresAt` has passed (#2221) — undefined/malformed `expiresAt` never expires. */
function isApprovalExpired(approval: OperatorApprovalCard): boolean {
  const expiresAt = approval.detail?.expiresAt;
  if (typeof expiresAt !== 'string') return false;
  const expiresAtMs = Date.parse(expiresAt);
  return !Number.isNaN(expiresAtMs) && expiresAtMs <= Date.now();
}

function statusBadge(status: ApprovalStatus) {
  const styles: Record<ApprovalStatus, string> = {
    pending: 'bg-yellow-900/60 text-yellow-300',
    approved: 'bg-green-900/60 text-green-300',
    applied: 'bg-blue-900/60 text-blue-300',
    denied: 'bg-red-900/60 text-red-400',
    withdrawn: 'bg-gray-800 text-gray-500',
    expired: 'bg-gray-800 text-gray-500',
  };
  const labels: Record<ApprovalStatus, string> = {
    pending: 'pending',
    approved: 'approved — pending apply',
    applied: 'applied',
    denied: 'denied',
    withdrawn: 'withdrawn',
    expired: 'expired',
  };
  return <span className={`px-2 py-0.5 rounded text-xs font-medium ${styles[status]}`}>{labels[status]}</span>;
}

function KeysTouched({ keys }: Readonly<{ keys: string[] }>) {
  if (keys.length === 0) return <span className="text-gray-600">—</span>;
  return (
    <span className="font-mono text-xs text-gray-400">
      {keys.join(', ')}
    </span>
  );
}

function BridgeNotice({ approval }: Readonly<{ approval: OperatorApprovalCard }>) {
  const bridge = approval.detail?.bridge;
  if (!approval.bridgeVerified || !bridge || typeof bridge !== 'object' || Array.isArray(bridge)) return null;
  const marker = bridge as Record<string, unknown>;
  if (marker.degraded !== true || typeof marker.reason !== 'string' || marker.fix !== '/auth/agents') return null;
  return (
    <p className="rounded border border-amber-800/60 bg-amber-950/40 px-3 py-2 text-xs text-amber-300">
      bridge can’t apply: renew at <Link href="/auth/agents" className="underline">/auth/agents</Link>
    </p>
  );
}

// ── per-source renderer registry (#2152) ────────────────────────────────────
// A new source (e.g. a future OpenClaw source adapter) needs one entry here
// and nothing else in this file — polling, auth, and the decision POST are
// all source-agnostic already.

interface DecisionLabels {
  approve: string;
  reject: string;
}

interface SourceRenderer {
  /** Static for most sources; a function when the label depends on the approval itself (e.g. vault:revoke's tier, #2247). */
  decisionLabels: DecisionLabels | ((approval: OperatorApprovalCard) => DecisionLabels);
  /**
   * Optional (#2693): the `mode` the default two buttons submit with each
   * decision, so the operator's countersignature covers WHICH choice they
   * made (exec's `allow-once` / `deny`), not just approve/reject. Omitted
   * for sources whose decisions carry no mode.
   */
  decisionModes?: { approve?: string; reject?: string };
  renderDetail: (approval: OperatorApprovalCard) => ReactNode;
  /**
   * Optional (#2293): when present, REPLACES the default two-button
   * (Approve/Reject) pending-state row entirely — for a source whose
   * decision needs more than two choices (github:*'s No/Yes/5m/24h TTL
   * picker). Every other source is unaffected — omitting this hook keeps
   * the original two-button affordance exactly as before.
   */
  renderPendingActions?: (
    approval: OperatorApprovalCard,
    onDecide: InboxDecisionHandler,
    busy: boolean,
  ) => ReactNode;
}

/** Resolve a renderer's decisionLabels, calling it through when it's per-approval (#2247). */
function resolveDecisionLabels(renderer: SourceRenderer, approval: OperatorApprovalCard): DecisionLabels {
  return typeof renderer.decisionLabels === 'function' ? renderer.decisionLabels(approval) : renderer.decisionLabels;
}

const DEFAULT_DECISION_LABELS: DecisionLabels = { approve: 'Approve', reject: 'Deny' };

/** The original #2059 card body — summary + keys touched. */
function renderDefaultDetail(approval: OperatorApprovalCard): ReactNode {
  return (
    <>
      <p className="text-sm text-gray-200">{approval.summary}</p>
      <div className="text-xs text-gray-500">
        <span className="uppercase tracking-wide mr-2">Keys touched</span>
        <KeysTouched keys={approval.keysTouched} />
      </div>
    </>
  );
}

const DEFAULT_RENDERER: SourceRenderer = {
  decisionLabels: DEFAULT_DECISION_LABELS,
  renderDetail: renderDefaultDetail,
};

function renderAppSecretsDetail(approval: OperatorApprovalCard): ReactNode {
  const snapshot = Array.isArray(approval.detail?.secrets)
    ? validateSecrets(approval.detail.secrets)
    : { error: 'Missing snapshot' };
  return (
    <div className="space-y-1 text-xs text-gray-400">
      <p>{approval.summary}</p>
      <p className="font-mono">{detailString(approval.detail, 'appDid', '—')}</p>
      {approval.kind === 'apps:secrets-sync' ? (
        <p>Append only these new manifest secrets: {'ok' in snapshot
          ? snapshot.ok.map((secret) => `${secret.name} (${secret.kind})`).join(', ') || 'none'
          : 'invalid snapshot — execution will be refused'}. No scope or event changes.</p>
      ) : <p className="font-mono">{detailString(approval.detail, 'name', '—')}</p>}
      {approval.kind === 'apps:secrets-sync' && <p>Not applied: {detailString(approval.detail, 'notApplied',
        'Secret removals, kind changes and all non-secret declaration changes.')}</p>}
      <p>No values are revealed. Rotation takes effect at next boot; SESSION_SECRET signs users out after restart. Revoke blocks future fetches, not values already in memory.</p>
    </div>
  );
}

/** Read a string field out of `detail`, falling back when absent/mistyped — `detail` is untrusted, adapter-supplied JSON. */
function detailString(detail: Record<string, unknown> | null, key: string, fallback: string): string {
  const value = detail?.[key];
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

/** Read a string-array field out of `detail`, dropping anything that isn't a string. */
function detailStringList(detail: Record<string, unknown> | null, key: string): string[] {
  const value = detail?.[key];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** `skill-workshop` renderer (#2152): skill name, create/update, scan status, description, and a bounded diff-summary block. */
function renderSkillWorkshopDetail(approval: OperatorApprovalCard): ReactNode {
  const { detail } = approval;
  const skillName = detailString(detail, 'skillName', 'Unknown skill');
  const kind = detailString(detail, 'kind', 'update');
  const scan = detailString(detail, 'scan', 'unknown');
  const description = detailString(detail, 'description', '');
  const diffSummary = detailString(detail, 'diffSummary', '');
  return (
    <div className="space-y-2">
      <div className="text-sm text-gray-200">
        <span className="font-medium text-gray-100">{skillName}</span>
        <span className="text-gray-500"> — {kind}</span>
      </div>
      <div className="text-xs text-gray-500">
        <span className="uppercase tracking-wide mr-2">Scan</span>
        <span className={scan === 'clean' ? 'text-green-400' : 'text-yellow-400'}>{scan}</span>
      </div>
      {description && <p className="text-sm text-gray-300">{description}</p>}
      {diffSummary && (
        <pre className="text-xs text-gray-400 bg-gray-900/60 rounded p-2 overflow-x-auto whitespace-pre-wrap">{diffSummary}</pre>
      )}
    </div>
  );
}

const SKILL_WORKSHOP_RENDERER: SourceRenderer = {
  decisionLabels: { approve: 'Apply', reject: 'Reject' },
  renderDetail: renderSkillWorkshopDetail,
};

// `gateway-exec` (#2221): forwarded OpenClaw host-exec approvals. Only
// allow-once/deny are ever offered — there is no third button, so
// allow-always is unreachable from this card by construction (the kernel
// additionally rejects it server-side if a caller hits the API directly,
// see exec-command-approvals.ts).

/** `mm:ss` (or `h:mm:ss` past an hour) countdown text, or 'expired'. Pure — no hooks — so it can be called from a ticking child component. */
function formatExpiryCountdown(expiresAtMs: number, nowMs: number): string {
  if (Number.isNaN(expiresAtMs)) return '';
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) return 'expired';

  const totalSeconds = Math.floor(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return hours > 0 ? `expires in ${hours}:${pad(minutes)}:${pad(seconds)}` : `expires in ${minutes}:${pad(seconds)}`;
}

function ExecOutcomeView({ outcome }: Readonly<{ outcome: Record<string, unknown> }>) {
  const exitCode = typeof outcome.exitCode === 'number' ? outcome.exitCode : null;
  const durationMs = typeof outcome.durationMs === 'number' ? outcome.durationMs : null;
  const outputHash = typeof outcome.outputHash === 'string' ? outcome.outputHash : '';
  if (exitCode === null || durationMs === null) return null;
  const succeeded = exitCode === 0;
  return (
    <div className="text-xs text-gray-500 border-t border-gray-800 pt-2">
      <span className="uppercase tracking-wide mr-2">Outcome</span>
      <span className={succeeded ? 'text-green-400' : 'text-red-400'}>exit {exitCode}</span>
      <span className="mx-2">·</span>
      <span>{durationMs}ms</span>
      <span className="mx-2">·</span>
      <span className="font-mono">{outputHash}</span>
    </div>
  );
}

/** Owns the second-by-second countdown tick — a real component (not a plain render function) so it can hold its own `useState`/`useEffect` without violating the rules of hooks. */
function ExecCommandDetailView({ approval }: Readonly<{ approval: OperatorApprovalCard }>) {
  const { detail, outcome } = approval;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);


  const command = detailString(detail, 'command', '');
  const host = detailString(detail, 'host', 'unknown host');
  const cwd = detailString(detail, 'cwd', '—');
  const agentId = detailString(detail, 'agentId', '—');
  const expiresAtRaw = detail?.expiresAt;
  const expiresAtMs = typeof expiresAtRaw === 'string' ? Date.parse(expiresAtRaw) : Number.NaN;
  const countdown = formatExpiryCountdown(expiresAtMs, nowMs);

  return (
    <div className="space-y-2">
      {/* Verbatim, never summarised/truncated (#2221) — the hash-bearing content is
          the full string; the scrollable max-height is a purely visual collapse. */}
      <pre className="text-xs text-gray-100 bg-gray-900/80 rounded p-2 max-h-40 overflow-auto whitespace-pre-wrap font-mono">{command}</pre>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
        <span className="px-1.5 py-0.5 rounded bg-gray-800 text-gray-300 font-mono">{host}</span>
        <span>cwd: <span className="font-mono text-gray-400">{cwd}</span></span>
        <span>agent: <span className="font-mono text-gray-400">{agentId}</span></span>
        {countdown && <span className={countdown === 'expired' ? 'text-red-400 font-medium' : 'text-gray-500'}>{countdown}</span>}
      </div>
      {outcome && <ExecOutcomeView outcome={outcome} />}
    </div>
  );
}

const GATEWAY_EXEC_RENDERER: SourceRenderer = {
  decisionLabels: { approve: 'Allow once', reject: 'Deny' },
  // #2693: the kernel accepts exactly these two modes for this kind
  // (`validateExecCommandDecisionMode`); sending them makes the signed
  // payload say "allow-once" / "deny" rather than leave it implied.
  decisionModes: { approve: 'allow-once', reject: 'deny' },
  renderDetail: (approval) => <ExecCommandDetailView approval={approval} />,
};

// `vault` (#2247): mint/grant/rotate/revoke proposals raised either from
// the /jin Vault section (`POST /jin/api/vault-proposals`) or by an agent
// in chat (`POST /notify/api/send`). Approving one of these IS the signing
// event — the actual mutation runs server-side in
// `src/lib/vault/approvals-execution.ts` right after this card's decision
// is recorded. `kind` is namespaced `vault:<action>` (#2152's open
// vocabulary), so this renderer dispatches on the full kind string rather
// than a separate `detail.action` field.

function renderVaultMintDetail(approval: OperatorApprovalCard): ReactNode {
  const { detail } = approval;
  const purpose = detailString(detail, 'purpose', '—');
  const requesterDid = detailString(detail, 'requesterDid', '—');
  return (
    <div className="space-y-1 text-sm text-gray-200">
      <p>Mint a new vault-native service key.</p>
      <div className="text-xs text-gray-500">
        <span className="uppercase tracking-wide mr-2">Purpose</span>{purpose}
      </div>
      <div className="text-xs text-gray-500">
        <span className="uppercase tracking-wide mr-2">Delivered to</span>
        <span className="font-mono">{requesterDid}</span>
      </div>
    </div>
  );
}

function renderVaultGrantDetail(approval: OperatorApprovalCard): ReactNode {
  const { detail } = approval;
  const did = detailString(detail, 'did', '—');
  const grantedTo = detailString(detail, 'grantedTo', '—');
  const purpose = detailString(detail, 'purpose', '');
  const oneTime = detail?.oneTime === true;
  return (
    <div className="space-y-1 text-sm text-gray-200">
      <p>Grant an additional consumer access to an existing vault key.</p>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Key</span><span className="font-mono">{did}</span></div>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Grant to</span><span className="font-mono">{grantedTo}</span></div>
      {purpose && <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Purpose</span>{purpose}</div>}
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">One-time</span>{oneTime ? 'yes' : 'no'}</div>
    </div>
  );
}

function renderVaultRotateDetail(approval: OperatorApprovalCard): ReactNode {
  const did = detailString(approval.detail, 'did', '—');
  return (
    <div className="space-y-1 text-sm text-gray-200">
      <p>Rotate a vault key: mint a replacement, grant its current consumer, then revoke the old key — as one signed proposal.</p>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Key</span><span className="font-mono">{did}</span></div>
    </div>
  );
}

function renderVaultRevokeDetail(approval: OperatorApprovalCard): ReactNode {
  const did = detailString(approval.detail, 'did', '—');
  const tier = detailString(approval.detail, 'tier', 'withdraw');
  return (
    <div className="space-y-2 text-sm text-gray-200">
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Key</span><span className="font-mono">{did}</span></div>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Tier</span>{revokeTierLabel(tier)}</div>
      {tier === 'destroy' && (
        <p className="text-xs text-red-300 bg-red-950/40 border border-red-900/60 rounded p-2">
          Destroy is irreversible. The key&apos;s wrapped material is erased and no future fetch will ever succeed again — this cannot be undone by re-approving.
        </p>
      )}
    </div>
  );
}

function renderVaultDetail(approval: OperatorApprovalCard): ReactNode {
  switch (approval.kind) {
    case 'vault:renew-org-held-key':
      return <VaultRenewalApproval detail={approval.detail} />;
    case 'vault:import':
      return <VaultImportApproval detail={approval.detail} />;
    case 'vault:mint':
      return renderVaultMintDetail(approval);
    case 'vault:grant':
      return renderVaultGrantDetail(approval);
    case 'vault:rotate':
      return renderVaultRotateDetail(approval);
    case 'vault:revoke':
      return renderVaultRevokeDetail(approval);
    default:
      return renderDefaultDetail(approval);
  }
}

const VAULT_RENDERER: SourceRenderer = {
  decisionLabels: (approval) => {
    if (approval.kind === 'vault:revoke') {
      return { approve: revokeTierLabel(detailString(approval.detail, 'tier', 'withdraw')), reject: 'Cancel' };
    }
    return { approve: 'Sign', reject: 'Deny' };
  },
  renderDetail: renderVaultDetail,
};

// `access` (#2252): delegate-grant bearer knocks ("Muse Code wants to
// connect") — approving mints the bearer server-side; the one-time
// plaintext reveal is handled by `handleDecide` below, not by this
// renderer (the renderer only ever sees the durable card fields, never the
// secret).
function renderAccessDetail(approval: OperatorApprovalCard): ReactNode {
  const { detail } = approval;
  const clientLabel = detailString(detail, 'clientLabel', 'Unknown client');
  const purpose = detailString(detail, 'purpose', '\u2014');
  const scopes = Array.isArray(detail?.scopes) ? (detail.scopes as string[]) : [];
  const surfaces = Array.isArray(detail?.surfaces) ? (detail.surfaces as string[]) : [];
  return (
    <div className="space-y-1 text-sm text-gray-200">
      <p><span className="font-medium text-gray-100">{clientLabel}</span> wants a scoped bearer.</p>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Purpose</span>{purpose}</div>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Scopes</span><span className="font-mono">{scopes.join(', ') || '\u2014'}</span></div>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Surfaces</span><span className="font-mono">{surfaces.join(', ') || '\u2014'}</span></div>
    </div>
  );
}

const ACCESS_RENDERER: SourceRenderer = {
  decisionLabels: { approve: 'Approve & mint bearer', reject: 'Deny' },
  renderDetail: renderAccessDetail,
};

// `apps` (#2375, claim code #2411): apps.provision proposals — approving
// runs the create-repo/mint/register/seal pipeline server-side; the
// one-time app-signing-key claim-code reveal is handled by `handleDecide`
// below (same pattern as `access`'s bearer reveal), never by this renderer.
/** #2707: an `apps:provision` proposal raised with `reissueClaim: true` (see `POST /api/apps/provision`). */
function isClaimReissue(approval: OperatorApprovalCard): boolean {
  return approval.detail?.reissueClaim === true;
}

function renderAppsProvisionDetail(approval: OperatorApprovalCard): ReactNode {
  const { detail } = approval;
  const slug = detailString(detail, 'slug', '\u2014');
  const displayName = detailString(detail, 'displayName', '\u2014');
  const template = detailString(detail, 'template', 'ima-jin/imajin-app-template');
  const sourceRepo = detailString(detail, 'sourceRepo', '');
  if (isClaimReissue(approval)) {
    return (
      <div className="space-y-1 text-sm text-gray-200">
        <p>Reissue the claim code for <span className="font-medium text-gray-100">{displayName}</span>.</p>
        <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Slug</span><span className="font-mono">{slug}</span></div>
        <p className="text-xs text-gray-500">Issues a fresh one-time claim code and expires any unclaimed one. No repo, key or registry row is re-created.</p>
      </div>
    );
  }
  return (
    <div className="space-y-1 text-sm text-gray-200">
      <p>Provision <span className="font-medium text-gray-100">{displayName}</span> as a third-party app.</p>
      <p className="text-xs text-gray-400">{approval.summary}</p>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Slug</span><span className="font-mono">{slug}</span></div>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Visibility</span><span className="font-mono">{detailString(detail, 'visibility', 'public')}</span></div>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Domain</span><span className="font-mono">{detailString(detail, 'domain', `${slug}.imajin.ai`)}</span></div>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Site owner</span><span className="font-mono">{detailString(detail, 'siteOwnerDid', 'Node operator (default)')}</span></div>
      {sourceRepo ? (
        <>
          <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Source repository</span><span className="font-mono">{sourceRepo}</span></div>
          <p className="text-xs text-gray-500">Uses this existing repository and its own manifest. No repository is created.</p>
        </>
      ) : (
        <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Template</span><span className="font-mono">{template}</span></div>
      )}
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Sign-in audience</span><span className="font-mono">{detailString(detail, 'signInAudience', 'members (default for new apps; unchanged on retries)')}</span></div>
      <p className="text-xs text-gray-500">Independent of directory visibility. Anyone allows authenticated direct-link consent, not organization membership.</p>
      {/* #2663: the providesScopes/dependsOn list the operator is approving, read-only, before they approve it. */}
      <ProvisionDeclarationsPreview detail={detail} />
    </div>
  );
}

// `apps:service-scopes` (#2711): the operator countersigns "App X requests
// service scopes [..]" (or a revoke). Approving writes the app's approved
// service-scope set server-side; nothing secret is returned.
function renderAppsServiceScopesDetail(approval: OperatorApprovalCard): ReactNode {
  const { detail } = approval;
  const appName = detailString(detail, 'appName', '\u2014');
  const appDid = detailString(detail, 'appDid', '\u2014');
  const isRevoke = detail?.action === 'revoke';
  const scopes = detailStringList(detail, 'scopes');
  const currentlyApproved = detailStringList(detail, 'currentlyApproved');
  return (
    <div className="space-y-1 text-sm text-gray-200">
      <p>
        App <span className="font-medium text-gray-100">{appName}</span>{' '}
        {isRevoke ? 'loses service scopes' : 'requests service scopes'}{' '}
        <span className="font-mono text-gray-100">[{scopes.join(', ')}]</span>
      </p>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">App DID</span><span className="font-mono">{appDid}</span></div>
      <div className="text-xs text-gray-500"><span className="uppercase tracking-wide mr-2">Approved today</span><span className="font-mono">{currentlyApproved.join(', ') || '\u2014'}</span></div>
    </div>
  );
}

function appsDecisionLabels(approval: OperatorApprovalCard): DecisionLabels {
  if (approval.kind === APPS_REINSTATE_KIND) return { approve: 'Sign restoration', reject: 'Cancel' };
  if (isAppSecretsKind(approval.kind)) return { approve: 'Sign secret change', reject: 'Cancel' };
  if (approval.kind === APPS_FEATURED_KIND) return { approve: 'Sign directory change', reject: 'Cancel' };
  if (approval.kind !== APPS_SERVICE_SCOPES_KIND) {
    return { approve: isClaimReissue(approval) ? 'Approve & reissue' : 'Approve & provision', reject: 'Deny' };
  }
  return approval.detail?.action === 'revoke'
    ? { approve: 'Revoke scopes', reject: 'Keep' }
    : { approve: 'Approve scopes', reject: 'Deny' };
}

const APPS_RENDERER: SourceRenderer = {
  decisionLabels: appsDecisionLabels,
  renderDetail: (approval) => {
    if (approval.kind === APPS_REINSTATE_KIND) {
      return <div className="space-y-1 text-sm text-gray-200">
        <p>{approval.summary}</p>
        <p className="font-mono text-xs">App DID · {detailString(approval.detail, 'appDid', '—')}</p>
        <p className="font-mono text-xs">Reinstates revoke · {detailString(approval.detail, 'revocationNote',
          detailString(approval.detail, 'revocationId', '—'))}</p>
        <p className="font-mono text-xs">Revoked at · {detailString(approval.detail, 'revokedAt', '—')}</p>
        <p className="text-xs text-gray-500">Restores the same app identity and retained claim and declarations. History is kept.</p>
      </div>;
    }
    if (isAppSecretsKind(approval.kind)) return renderAppSecretsDetail(approval);
    if (approval.kind === APPS_FEATURED_KIND) {
      return (
        <div className="space-y-1 text-sm text-gray-200">
          <p>{approval.summary}</p>
          <p className="font-mono text-xs">{detailString(approval.detail, 'appDid', '—')}</p>
          <p className="text-xs text-gray-500">Directory curation only. Does not add apps to anyone&apos;s navigation or authorize access.</p>
        </div>
      );
    }
    return approval.kind === APPS_SERVICE_SCOPES_KIND ? renderAppsServiceScopesDetail(approval) : renderAppsProvisionDetail(approval);
  },
};

// `github` (#2293): folds the retired pre-#2059 GitHub confirm rail
// (`/github/api/confirm/:proposalId`) into this rail. `detail` carries the
// legacy fields (tool/target/riskTier/argsSummary/ownerDid/agentDid);
// `outcome.approvedUntil` (set once decided, see
// `../../src/lib/github/approvals-execution.ts`) is null for a single-call
// approval and an ISO timestamp for a windowed one. Unlike every other
// registered source, github needs MORE than two pending-state buttons (the
// TTL choice), so it supplies `renderPendingActions` instead of relying on
// the default two-button row.
function GithubDetailView({ approval }: Readonly<{ approval: OperatorApprovalCard }>) {
  const { detail, outcome, status } = approval;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (status !== 'approved') return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [status]);

  const tool = detailString(detail, 'tool', 'unknown tool');
  const target = detailString(detail, 'target', '\u2014');
  const riskTier = detailString(detail, 'riskTier', '\u2014');
  const argsSummary = detailString(detail, 'argsSummary', approval.summary);

  const approvedUntilRaw = outcome?.approvedUntil;
  const isSingleCall = status === 'approved' && approvedUntilRaw === null;
  const approvedUntilMs = typeof approvedUntilRaw === 'string' ? Date.parse(approvedUntilRaw) : Number.NaN;
  const countdown = status === 'approved' && !Number.isNaN(approvedUntilMs) ? formatExpiryCountdown(approvedUntilMs, nowMs) : '';

  return (
    <div className="space-y-2">
      <p className="text-sm text-gray-200 font-mono">{argsSummary}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
        <span className="px-1.5 py-0.5 rounded bg-gray-800 text-gray-300 font-mono">{tool}</span>
        <span>target: <span className="font-mono text-gray-400">{target}</span></span>
        <span className={riskTier === 'mutate' ? 'text-orange-400' : 'text-blue-400'}>{riskTier}</span>
        {isSingleCall && <span>single-call approval \u2014 consumed on next write</span>}
        {countdown && <span className={countdown === 'expired' ? 'text-red-400 font-medium' : 'text-gray-500'}>{countdown}</span>}
      </div>
    </div>
  );
}

/** No / Yes / 5m / 24h \u2014 reproduces the retired legacy rail's TTL picker exactly (single-call vs. a 5-minute or 24-hour approval window covering further same-tier writes). */
function renderGithubPendingActions(
  approval: OperatorApprovalCard,
  onDecide: InboxDecisionHandler,
  busy: boolean,
): ReactNode {
  return (
    <div className="flex items-center gap-1.5 pt-1">
      <button
        type="button"
        onClick={() => onDecide(approval, 'reject')}
        disabled={busy}
        className="px-2.5 py-1 rounded text-xs font-medium bg-red-900/40 text-red-300 hover:bg-red-800/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
      >
        No
      </button>
      <button
        type="button"
        onClick={() => onDecide(approval, 'approve', 'single')}
        disabled={busy}
        className="px-2.5 py-1 rounded text-xs font-medium bg-green-700/70 text-green-100 hover:bg-green-600/70 disabled:opacity-40 disabled:cursor-not-allowed transition-colors ring-1 ring-green-500/50"
      >
        {busy ? '\u2026' : 'Yes'}
      </button>
      <button
        type="button"
        onClick={() => onDecide(approval, 'approve', '5m')}
        disabled={busy}
        className="px-2.5 py-1 rounded text-xs font-medium bg-gray-700 text-gray-200 hover:bg-gray-600 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
      >
        5m
      </button>
      <button
        type="button"
        onClick={() => onDecide(approval, 'approve', '24h')}
        disabled={busy}
        className="px-2.5 py-1 rounded text-xs font-medium bg-gray-700 text-gray-200 hover:bg-gray-600 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
      >
        24h
      </button>
    </div>
  );
}

const GITHUB_RENDERER: SourceRenderer = {
  decisionLabels: { approve: 'Yes', reject: 'No' },
  renderDetail: (approval) => <GithubDetailView approval={approval} />,
  renderPendingActions: renderGithubPendingActions,
};

// `decision` (#2323): DecisionCard v1 (`kind: 'decision:card'`, emitted by
// `src/lib/decisions/emit.ts`). A multi-option call, so approve/reject is the
// wrong verb: each a/b/c… option is a countersign button (`renderPendingActions`,
// the #2293 hook) that goes out as the existing `approve` decision with the
// option letter as its `mode` — same route, same signature, no new table.
// "None of these" is the unchanged `reject`. Rows whose `detail` isn't a
// usable card fall back to the generic summary body and only offer
// "None of these", since there is no honest option letter to sign.
function renderDecisionDetail(approval: OperatorApprovalCard): ReactNode {
  const view = parseDecisionCardView(approval.detail);
  if (!view) return renderDefaultDetail(approval);
  return <DecisionCardDetail view={view} chosenLetter={approval.decision?.mode ?? null} />;
}

function renderDecisionPendingActions(
  approval: OperatorApprovalCard,
  onDecide: InboxDecisionHandler,
  busy: boolean,
): ReactNode {
  return (
    <DecisionCardOptions
      view={parseDecisionCardView(approval.detail)}
      busy={busy}
      onChoose={({ decision, mode }) => onDecide(approval, decision, mode)}
      onNone={() => onDecide(approval, 'reject')}
    />
  );
}

const DECISION_RENDERER: SourceRenderer = {
  decisionLabels: { approve: 'Choose', reject: 'None of these' },
  renderDetail: renderDecisionDetail,
  renderPendingActions: renderDecisionPendingActions,
};
const REACH_RENDERER: SourceRenderer = {
  decisionLabels: { approve: 'Accept thread', reject: 'Decline' },
  renderDetail: (approval) => <ReachApprovalDetail approval={approval} />,
  renderPendingActions: (approval, onDecide, busy) => (
    <ReachApprovalActions approval={approval} onDecide={onDecide} busy={busy} />
  ),
};

const SOURCE_RENDERERS: Readonly<Record<string, SourceRenderer>> = {
  cloudflare: {
    decisionLabels: { approve: 'Countersign Cloudflare plan', reject: 'Reject Cloudflare plan' },
    renderDetail: (approval) => <CloudflareApprovalDetail detail={approval.detail} />,
  },
  [DECISION_APPROVAL_SOURCE]: DECISION_RENDERER,
  'skill-workshop': SKILL_WORKSHOP_RENDERER,
  'gateway-exec': GATEWAY_EXEC_RENDERER,
  vault: VAULT_RENDERER,
  access: ACCESS_RENDERER,
  github: GITHUB_RENDERER,
  apps: APPS_RENDERER,
  reach: REACH_RENDERER,
  knock: REACH_RENDERER,
};

function rendererFor(source: string): SourceRenderer {
  return SOURCE_RENDERERS[source] ?? DEFAULT_RENDERER;
}

// ── one-time bearer reveal (#2252) ──────────────────────────────────────────
// The decision route surfaces the freshly minted delegate-grant bearer
// plaintext exactly once, in the approve response's `data.bearer` — never
// persisted, never fetchable again (see `src/lib/access/delegate-grant.ts`).
// This box is the only place in the UI that ever holds it, in memory, until
// the operator dismisses it or navigates away.

interface RevealedBearer {
  proposalId: string;
  clientLabel: string;
  bearer: string;
  expiresAt: string;
}

function RevealedBearerBanner({
  revealed,
  onDismiss,
}: Readonly<{ revealed: RevealedBearer; onDismiss: () => void }>) {
  const [copied, setCopied] = useState(false);
  const scheduleCopiedReset = useCancellableTimeout();
  const copy = useCallback(() => {
    globalThis.navigator.clipboard?.writeText(revealed.bearer).then(() => {
      setCopied(true);
      scheduleCopiedReset(() => setCopied(false), 2000);
    }).catch(() => undefined);
  }, [revealed.bearer, scheduleCopiedReset]);

  return (
    <div className="mb-4 rounded-lg border border-amber-700 bg-amber-950/40 p-4 space-y-2" data-testid="revealed-bearer">
      <p className="text-sm text-amber-200 font-medium">
        Bearer minted for &quot;{revealed.clientLabel}&quot; — shown once, never again. Paste it into the client&apos;s credential store now.
      </p>
      <pre className="text-xs font-mono text-amber-100 bg-black/40 rounded p-2 overflow-x-auto select-all">{revealed.bearer}</pre>
      <p className="text-xs text-amber-400">Sliding expiry — extends on every use, dead by {new Date(revealed.expiresAt).toLocaleString()} without one.</p>
      <div className="flex items-center gap-2">
        <button type="button" onClick={copy} className="px-2.5 py-1 rounded text-xs font-medium bg-amber-800/60 text-amber-100 hover:bg-amber-700/60">
          {copied ? 'Copied!' : 'Copy'}
        </button>
        <button type="button" onClick={onDismiss} className="px-2.5 py-1 rounded text-xs font-medium bg-gray-700 text-gray-200 hover:bg-gray-600">
          I&apos;ve saved it — dismiss
        </button>
      </div>
    </div>
  );
}

// ── one-time app-signing-key claim-code reveal (#2411, entryUrl #2427) ──────
// Same pattern as `RevealedBearerBanner` above: the decision route surfaces
// the freshly issued claim code exactly once, in the approve response's
// `data.claimCode` — never persisted (only its SHA-256 hash is), never
// fetchable again. This box is the only place in the UI that ever holds it.
//
// #2427: the provisioned app now has its own operator-facing `/claim` page
// (`ima-jin/imajin-app-template`'s unclaimed-boot-mode work) that redeems
// this code in the browser instead of an ssh + `.env.local` edit. This
// banner surfaces exactly where to paste it — `entryUrl` is derived
// client-side only (this dashboard's own origin, the same Caddy-fronted
// node the app deploys behind, plus the proposal's own `slug`), never a
// new server-supplied field.

interface RevealedClaimCode {
  proposalId: string;
  displayName: string;
  claimCode: string;
  /** apps:provision proposal's slug — used to derive the claim-page URL below (#2427). */
  slug: string;
}

function RevealedClaimCodeBanner({
  revealed,
  onDismiss,
}: Readonly<{ revealed: RevealedClaimCode; onDismiss: () => void }>) {
  const [copied, setCopied] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);
  const claimUrl = `${globalThis.location.origin}/${revealed.slug}/claim`;
  const scheduleCopiedReset = useCancellableTimeout();
  const scheduleUrlCopiedReset = useCancellableTimeout();

  const copy = useCallback(() => {
    globalThis.navigator.clipboard?.writeText(revealed.claimCode).then(() => {
      setCopied(true);
      scheduleCopiedReset(() => setCopied(false), 2000);
    }).catch(() => undefined);
  }, [revealed.claimCode, scheduleCopiedReset]);

  const copyUrl = useCallback(() => {
    globalThis.navigator.clipboard?.writeText(claimUrl).then(() => {
      setUrlCopied(true);
      scheduleUrlCopiedReset(() => setUrlCopied(false), 2000);
    }).catch(() => undefined);
  }, [claimUrl, scheduleUrlCopiedReset]);

  return (
    <div className="mb-4 rounded-lg border border-amber-700 bg-amber-950/40 p-4 space-y-2" data-testid="revealed-claim-code">
      <p className="text-sm text-amber-200 font-medium">
        App signing-key claim code for &quot;{revealed.displayName}&quot; — shown once, never again.
      </p>
      <pre className="text-xs font-mono text-amber-100 bg-black/40 rounded p-2 overflow-x-auto select-all">{revealed.claimCode}</pre>
      <p className="text-xs text-amber-300">
        Paste at <span className="font-mono select-all">{claimUrl}</span>
      </p>
      <p className="text-xs text-amber-300/80" data-testid="claim-code-key-custody-note">
        The app&apos;s signing key is never pushed to GitHub Actions secrets or an env file — it stays in the vault, and
        the app fetches it at boot with this claim code.
      </p>
      <div className="flex items-center gap-2">
        <button type="button" onClick={copy} className="px-2.5 py-1 rounded text-xs font-medium bg-amber-800/60 text-amber-100 hover:bg-amber-700/60">
          {copied ? 'Copied!' : 'Copy'}
        </button>
        <button type="button" onClick={copyUrl} className="px-2.5 py-1 rounded text-xs font-medium bg-amber-800/60 text-amber-100 hover:bg-amber-700/60">
          {urlCopied ? 'Copied!' : 'Copy link'}
        </button>
        <button type="button" onClick={onDismiss} className="px-2.5 py-1 rounded text-xs font-medium bg-gray-700 text-gray-200 hover:bg-gray-600">
          I&apos;ve saved it — dismiss
        </button>
      </div>
    </div>
  );
}

// ── claim code NOT delivered (#2707) ────────────────────────────────────────
// The claim code is never persisted, so an approve that doesn't hand it to the
// banner above leaves the operator with nothing to paste. Before #2707 every
// such outcome was invisible: `executionError` was never read, a dropped
// response threw out of `handleDecide` unhandled, and the flash always said
// "Proposal approve." in green. This notice makes the miss loud and — when the
// pipeline may well have succeeded — offers a one-click reissue (the existing
// `reissueClaim: true` proposal; no devtools).

interface ClaimCodeNotice {
  proposalId: string;
  slug: string;
  displayName: string;
  /** `execution-failed`: the server said the pipeline did not run/finish. `not-delivered`: approved, but the response never carried a code. */
  reason: 'execution-failed' | 'not-delivered';
  message: string;
}

/** The decision route's response body — `data` is the ONE-TIME reveal payload (#2252/#2411), `executionError` the bridge's failure (#2247). */
interface DecisionResponseBody {
  executionError?: string;
  data?: { bearer?: string; expiresAt?: string; claimCode?: string };
}

/**
 * #2707: the notice owed to the operator when an approved `apps:provision` ends
 * without a claim code in hand. `body` is `null` when the response never arrived.
 * Returns `null` for every other decision/source, and when a code WAS delivered.
 */
function claimCodeNoticeFor(
  approval: OperatorApprovalCard,
  decision: DecisionAction,
  body: DecisionResponseBody | null,
): ClaimCodeNotice | null {
  if (decision !== 'approve' || approval.source !== 'apps' || approval.kind !== 'apps:provision') return null;
  if (body?.data?.claimCode) return null;
  const base = {
    proposalId: approval.proposalId,
    slug: detailString(approval.detail, 'slug', ''),
    displayName: detailString(approval.detail, 'displayName', approval.summary),
  };
  if (body?.executionError) {
    return { ...base, reason: 'execution-failed', message: `it was approved but did not execute: ${body.executionError}` };
  }
  const message = body
    ? 'the server approved the proposal but returned no claim code.'
    : 'the response was lost before a claim code reached this page. Provisioning may have completed; the code is never stored, so it cannot be recovered \u2014 reissue one.';
  return { ...base, reason: 'not-delivered', message };
}

/** Upstream-gateway failures: the request died in a proxy, so the server-side run may still have completed. */
const GATEWAY_FAILURE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/** #2707: the lost-code notice for an apps:provision approve answered with a 502/503/504; `null` for any other status/decision/source. */
function gatewayLostNoticeFor(approval: OperatorApprovalCard, decision: DecisionAction, status: number): ClaimCodeNotice | null {
  return GATEWAY_FAILURE_STATUSES.has(status) ? claimCodeNoticeFor(approval, decision, null) : null;
}

interface DecisionReveals {
  bearer: RevealedBearer | null;
  claimCode: RevealedClaimCode | null;
  claimNotice: ClaimCodeNotice | null;
}

/**
 * What an approve response owes the operator, derived purely from the response:
 * the one-time bearer (#2252) / claim code (#2411, `slug` riding along from
 * `approval.detail` so the banner can derive the app's own /claim URL, #2427),
 * and — when an apps:provision approve ends with no code — the #2707 "no claim
 * code" notice.
 */
function revealsFromDecision(approval: OperatorApprovalCard, decision: DecisionAction, body: DecisionResponseBody): DecisionReveals {
  const none: DecisionReveals = { bearer: null, claimCode: null, claimNotice: null };
  if (isAppSecretsKind(approval.kind)) return none;
  if (decision !== 'approve') return none;
  const { proposalId } = approval;
  const displayName = detailString(approval.detail, 'displayName', approval.summary);
  const { data } = body;
  return {
    bearer: data?.bearer
      ? { proposalId, clientLabel: detailString(approval.detail, 'clientLabel', approval.summary), bearer: data.bearer, expiresAt: data.expiresAt ?? '' }
      : null,
    claimCode: data?.claimCode
      ? { proposalId, displayName, claimCode: data.claimCode, slug: detailString(approval.detail, 'slug', '') }
      : null,
    claimNotice: claimCodeNoticeFor(approval, decision, body),
  };
}

function ClaimCodeNoticeBanner({
  notice,
  busy,
  onReissue,
  onDismiss,
}: Readonly<{ notice: ClaimCodeNotice; busy: boolean; onReissue: () => void; onDismiss: () => void }>) {
  return (
    <div className="mb-4 rounded-lg border border-red-800 bg-red-950/40 p-4 space-y-2" data-testid="claim-code-missing" role="alert">
      <p className="text-sm text-red-200 font-medium">
        No claim code for &quot;{notice.displayName}&quot; — {notice.message}
      </p>
      <div className="flex items-center gap-2">
        {notice.reason === 'not-delivered' && notice.slug && (
          <button
            type="button"
            onClick={onReissue}
            disabled={busy}
            className="px-2.5 py-1 rounded text-xs font-medium bg-amber-800/60 text-amber-100 hover:bg-amber-700/60 disabled:opacity-40"
          >
            {busy ? '…' : 'Reissue claim code'}
          </button>
        )}
        <button type="button" onClick={onDismiss} className="px-2.5 py-1 rounded text-xs font-medium bg-gray-700 text-gray-200 hover:bg-gray-600">
          Dismiss
        </button>
      </div>
    </div>
  );
}

/**
 * Replaces every decision control on a card while the session is under
 * act-as (#2359). Says WHY the control is gone rather than silently
 * omitting it — the whole finding was that the act-as state was invisible
 * at exactly the moment it mattered.
 */
function ActAsLockedNote() {
  return (
    <p data-testid="act-as-locked" className="pt-1 text-xs text-amber-300">
      Approve and deny are disabled while you are acting as another identity — a proposal can only be countersigned by
      the identity that signed in. Drop act-as to decide as yourself.
    </p>
  );
}

/**
 * The decision row for one card: the expired badge, the act-as lock, the
 * per-source pending actions, or Withdraw. Extracted from
 * {@link ApprovalCardRow} so the act-as branch is a single early return
 * instead of a fourth condition multiplied across every existing JSX
 * guard.
 */
function CardActions({
  approval,
  onDecide,
  busy,
  decisionsLocked,
}: Readonly<{
  approval: OperatorApprovalCard;
  onDecide: InboxDecisionHandler;
  busy: boolean;
  /** True while the session is under act-as (#2359) — self-only rail, so no control is offered. */
  decisionsLocked: boolean;
}>) {
  // S9379: an imperative focus-on-mount ref instead of the declarative
  // `autoFocus` JSX attribute — same one-time focus behavior, no new SonarCloud
  // finding. Stable across renders so it only fires when the button mounts.
  const autoFocusRef = useCallback((el: HTMLButtonElement | null) => el?.focus(), []);

  const decidable = approval.actionable ?? isApprovalActionable({ ...approval, nativeDecision: Boolean(approval.sessionBinding) });
  if (!decidable) return null;
  if (approval.sessionOutcome) return null;

  // #2221: a pending approval past its own detail.expiresAt can no longer be
  // decided — the kernel enforces this authoritatively at decide time; this
  // only keeps the card from ever offering a decision it will just refuse.
  if (approval.status === 'pending' && isApprovalExpired(approval)) {
    return (
      <div className="pt-1">
        <span className="px-2 py-0.5 rounded text-xs font-medium bg-gray-800 text-gray-500">expired — can no longer be decided</span>
      </div>
    );
  }

  if (decisionsLocked) return <ActAsLockedNote />;

  if (approval.status === 'approved') {
    if (isReachApproval(approval)) return null;
    if (approval.sessionBinding) return <p className="text-xs text-amber-300">Decision recorded — awaiting signed agent attestation.</p>;
    return (
      <div className="flex items-center gap-2 pt-1">
        <button
          type="button"
          onClick={() => onDecide(approval, 'withdrawn')}
          disabled={busy}
          className="min-h-11 px-3 py-2 rounded text-xs font-medium bg-gray-700 text-gray-200 hover:bg-gray-600 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          {busy ? '…' : 'Withdraw'}
        </button>
      </div>
    );
  }

  const renderer = rendererFor(approval.source);
  if (renderer.renderPendingActions) {
    return renderer.renderPendingActions(approval, onDecide, busy);
  }

  const decisionLabels = resolveDecisionLabels(renderer, approval);
  return (
    <div className="flex items-center gap-2 pt-1">
      <button
        type="button"
        onClick={() => onDecide(approval, 'reject', renderer.decisionModes?.reject)}
        disabled={busy}
        className="min-h-11 px-3 py-1.5 rounded text-xs font-medium bg-red-900/40 text-red-300 hover:bg-red-800/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
      >
        {decisionLabels.reject}
      </button>
      <button
        type="button"
        onClick={() => onDecide(approval, 'approve', renderer.decisionModes?.approve)}
        disabled={busy}
        ref={autoFocusRef}
        className="min-h-11 px-3 py-1.5 rounded text-xs font-medium bg-green-700/70 text-green-100 hover:bg-green-600/70 disabled:opacity-40 disabled:cursor-not-allowed transition-colors ring-1 ring-green-500/50"
      >
        {busy ? '…' : decisionLabels.approve}
      </button>
    </div>
  );
}

export function ApprovalCardRow({
  approval,
  onDecide,
  busy,
  highlighted,
  decisionsLocked,
  reachActAsAllowed = false,
  onArchive,
  anchor = true,
}: Readonly<{
  approval: OperatorApprovalCard;
  onDecide: InboxDecisionHandler;
  busy: boolean;
  /** True when this card is the one the operator was deep-linked to from a phone push (#2291). */
  highlighted: boolean;
  /** True while the session is under act-as (#2359). */
  decisionsLocked: boolean;
  reachActAsAllowed?: boolean;
  onArchive: (approval: OperatorApprovalCard) => void;
  /** Inline copies omit the Inbox deep-link anchor. */
  anchor?: boolean;
}>) {
  const renderer = rendererFor(approval.source);
  const highlightClass = highlighted ? ' ring-2 ring-amber-500/70' : '';
  return (
    <div id={anchor ? approvalCardAnchorId(approval.proposalId) : undefined} className={`min-w-0 break-words rounded-lg border border-gray-800 p-4 space-y-2${highlightClass}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {approvalStatusBadge(approval)}
          {approval.archivedAt && <span className="text-xs text-gray-400">Archived</span>}
          <span className="px-1.5 py-0.5 rounded text-xs font-mono bg-orange-900/50 text-orange-300">
            {approval.kind}
          </span>
        </div>
        <time className="text-xs text-gray-500" dateTime={approval.createdAt} title={new Date(approval.createdAt).toLocaleString()}>
          {approvalAge(approval.createdAt)}
        </time>
      </div>
      {renderer.renderDetail(approval)}
      {/* Bridge status belongs to the signed proposal detail, never a client-side health inference. */}
      <BridgeNotice approval={approval} />
      {approval.sessionOutcome?.reason && <p className="text-xs text-red-300">{approval.sessionOutcome.reason}</p>}
      <CardActions approval={approval} onDecide={onDecide} busy={busy}
        decisionsLocked={decisionsLocked && !(reachActAsAllowed && (isReachApproval(approval) || isSessionResetApproval(approval)))} />
      {isDecidedCard(approval) && !approval.archivedAt && !decisionsLocked && (
        <button
          type="button"
          onClick={() => onArchive(approval)}
          disabled={busy}
          className="min-h-11 px-3 py-2 rounded text-xs font-medium bg-gray-800 text-gray-200 hover:bg-gray-700 disabled:opacity-40"
        >
          {busy ? '…' : 'Archive'}
        </button>
      )}
    </div>
  );
}

/** Who is signed in vs. who they are acting as (#2359) — mirrors `ActAsContext` on `GET /jin/api/operator-approvals`. */
interface ActAsState {
  sessionDid: string;
  actingDid: string;
}

/** Panel-level companion to the per-card lock: says the whole queue is read-only, and names both identities. */
function ActAsReadOnlyNotice({ actAs, reachActAsAllowed }: Readonly<{ actAs: ActAsState; reachActAsAllowed: boolean }>) {
  return (
    <div
      data-testid="act-as-readonly-notice"
      className="mb-3 px-3 py-2 rounded text-xs text-amber-300 bg-amber-950/40 border border-amber-800/60"
    >
      {reachActAsAllowed ? 'Reach/knock admin actions allowed while acting as ' : 'Read-only while acting as '}
      <span className="font-mono">{actAs.actingDid}</span>.
      {reachActAsAllowed && ' Session reset additionally requires an explicit org reset-decision grant and scoped signing custody.'}
      {' '}Other approvals are self-only — drop act-as to decide as <span className="font-mono">{actAs.sessionDid}</span>.
    </div>
  );
}

// S3358: avoid nested ternary by extracting render logic.
function renderPanelBody(
  loading: boolean,
  approvals: OperatorApprovalCard[],
  onDecide: InboxDecisionHandler,
  busyId: string,
  deepLinkedProposalId: string | null,
  authority: { decisionsLocked: boolean; reachActAsAllowed: boolean },
  onArchive: (approval: OperatorApprovalCard) => void,
) {
  if (loading) {
    return <p className="text-sm text-gray-500 py-6 text-center">Loading…</p>;
  }
  if (approvals.length === 0) {
    return (
      <div className="text-center py-10 rounded-lg border border-gray-800">
        <p className="text-gray-500 text-sm">No operator approvals yet.</p>
        <p className="text-gray-700 text-xs mt-1">
          Proposals from any connected source — gateway restart, config, and skill updates — appear here.
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {approvals.map((approval) => (
        <ApprovalCardRow
          key={approval.proposalId}
          approval={approval}
          onDecide={onDecide}
          busy={busyId === approval.proposalId}
          highlighted={deepLinkedProposalId === approval.proposalId}
          decisionsLocked={authority.decisionsLocked}
          reachActAsAllowed={authority.reachActAsAllowed}
          onArchive={onArchive}
        />
      ))}
    </div>
  );
}

export function useRunApprovals(
  prepareCommand = prepareSignedSessionCommand,
  options?: { source: string; includeHistory: boolean },
) {
  const source = options?.source;

  const [isOperator, setIsOperator] = useState(false);
  const [actAs, setActAs] = useState<ActAsState | null>(null);
  const [personalInbox, setPersonalInbox] = useState<PersonalInboxAttention | null>(null);
  const [switchingPersonal, setSwitchingPersonal] = useState(false);
  const [personalSwitchTarget, setPersonalSwitchTarget] = useState<string | null>(null);
  const [reachActAsAllowed, setReachActAsAllowed] = useState(false);
  const [approvals, setApprovals] = useState<OperatorApprovalCard[]>([]);
  const [hasHistory, setHasHistory] = useState(false);
  const historyRef = useRef(options?.includeHistory ?? false);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [revealedBearer, setRevealedBearer] = useState<RevealedBearer | null>(null);
  const [revealedClaimCode, setRevealedClaimCode] = useState<RevealedClaimCode | null>(null);
  const [claimNotice, setClaimNotice] = useState<ClaimCodeNotice | null>(null);
  const [reissuing, setReissuing] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const loadGeneration = useRef(0);
  const loadController = useRef<AbortController | null>(null);

  const { flash, notify } = useFlashNotice(4000);
  const cancelLoad = useCallback(() => {
    loadGeneration.current++;
    loadController.current?.abort();
  }, []);

  const load = useCallback(async (silent = false) => {
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    const generation = ++loadGeneration.current;
    if (!silent) setLoading(true);
    try {
      const sourceQuery = source ? `&source=${encodeURIComponent(source)}` : '';
      const res = await fetch(`/jin/api/operator-approvals?view=acting${historyRef.current ? '&history=true' : ''}${sourceQuery}`, {
        credentials: 'include', cache: 'no-store', headers: getActingAsHeaders(), signal: controller.signal,
      });
      if (!res.ok) throw new Error('Inbox unavailable');
      const data = (await res.json()) as {
        isOperator: boolean;
        approvals: OperatorApprovalCard[];
        actAs?: ActAsState | null;
        reachActAsAllowed?: boolean;
        personalInbox?: PersonalInboxAttention;
        hasHistory?: boolean;
      };
      if (generation !== loadGeneration.current) return;
      setIsOperator(data.isOperator);
      setActAs(data.actAs ?? null);
      setPersonalInbox(data.actAs ? data.personalInbox ?? null : null);
      setReachActAsAllowed(data.reachActAsAllowed === true);
      setApprovals(data.approvals ?? []);
      setHasHistory(data.hasHistory === true);
      return data.approvals ?? [];
    } catch {
      if (generation !== loadGeneration.current) return;
      setIsOperator(false);
      setActAs(null);
      setPersonalInbox(null);
      setApprovals([]);
      setHasHistory(false);
      setHasHistory(false);
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [source]);

  const setHistory = useCallback((shown: boolean) => {
    historyRef.current = shown;
    void load(true);
  }, [load]);

  useEffect(() => {
    load();
    pollRef.current = setInterval(() => load(true), POLL_INTERVAL_MS);
    const scopeChanged = () => {
      setIsOperator(false);
      setActAs(null);
      setPersonalInbox(null);
      setPersonalSwitchTarget(null);
      setApprovals([]);
      void load();
    };
    const storageChanged = (event: StorageEvent) => {
      if (event.key === null || event.key === 'imajin:acting-as') scopeChanged();
    };
    globalThis.addEventListener('focus', scopeChanged);
    globalThis.addEventListener('imajin:acting-as-changed', scopeChanged);
    globalThis.addEventListener('imajin:session-changed', scopeChanged);
    globalThis.addEventListener('storage', storageChanged);
    return () => {
      cancelLoad();
      if (pollRef.current) clearInterval(pollRef.current);
      globalThis.removeEventListener('focus', scopeChanged);
      globalThis.removeEventListener('imajin:acting-as-changed', scopeChanged);
      globalThis.removeEventListener('imajin:session-changed', scopeChanged);
      globalThis.removeEventListener('storage', storageChanged);
    };
  }, [load, cancelLoad]);

  const handleReturnToPersonal = useCallback(async () => {
    setSwitchingPersonal(true);
    try {
      const response = await fetch('/auth/api/session/act-as', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ did: null }),
      });
      if (!response.ok) throw new Error('Could not switch back. Try again.');
      setActingAs(null);
      const cards = await load();
      setPersonalSwitchTarget(cards?.find(card => card.status === 'pending')?.proposalId ?? null);
    } catch {
      notify('err', 'Could not switch back. Try again.');
    } finally {
      setSwitchingPersonal(false);
    }
  }, [load, notify]);

  // #2367: a sibling form (static-bearer knock) just staged a card — re-fetch
  // now so its `#<anchor>` hand-off link has a target without waiting a poll.
  useEffect(() => {
    const refresh = () => {
      void load(true);
    };
    globalThis.addEventListener(APPROVALS_REFRESH_EVENT, refresh);
    return () => globalThis.removeEventListener(APPROVALS_REFRESH_EVENT, refresh);
  }, [load]);

  const handleArchive = useCallback(async (approval: OperatorApprovalCard) => {
    setBusyId(approval.proposalId);
    try {
      const response = await fetch(`/jin/api/operator-approvals/${encodeURIComponent(approval.proposalId)}/archive`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        notify('err', body.error ?? `Archive failed (${response.status})`);
        return;
      }
      notify('ok', 'Card archived. The signed decision stays on record.');
      await load(true);
    } catch {
      notify('err', 'Network error — could not archive the card. Try again.');
    } finally {
      setBusyId('');
    }
  }, [load, notify]);

  const applyReveals = useCallback((reveals: DecisionReveals) => {
    if (reveals.bearer) setRevealedBearer(reveals.bearer);
    if (reveals.claimCode) {
      setRevealedClaimCode(reveals.claimCode);
      setClaimNotice(null);
    } else if (reveals.claimNotice) {
      setClaimNotice(reveals.claimNotice);
    }
  }, []);

  const handleDecide = useCallback(async (approval: OperatorApprovalCard, decision: DecisionAction, mode?: string, replyMessage?: string) => {
    const { proposalId } = approval;
    setBusyId(proposalId);
    try {
      let res: Response;
      try {
        const body = await signedDecisionBody(approval, decision, mode, replyMessage, prepareCommand, actAs !== null);
        res = await fetch(`/jin/api/operator-approvals/${encodeURIComponent(proposalId)}/decision`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', ...getActingAsHeaders() },
          body: JSON.stringify(body),
        });
      } catch (error) {
        // #2707: the request died mid-flight (proxy timeout / dropped connection).
        // Provisioning runs inside this request, so it may well have completed —
        // and the one-time claim code with it, lost. Say so, and offer a reissue.
        const lost = claimCodeNoticeFor(approval, decision, null);
        if (lost) setClaimNotice(lost);
        notify('err', error instanceof Error ? error.message : 'Network error — the decision response was lost. Refreshing the card.');
        await load(true);
        return;
      }
      if (!res.ok) {
        // #2707: a proxy/gateway timeout (502/503/504) on an apps:provision approve means the pipeline
        // may have finished behind the dead request — same lost-code situation as a dropped connection.
        const gatewayLost = gatewayLostNoticeFor(approval, decision, res.status);
        if (gatewayLost) {
          setClaimNotice(gatewayLost);
          await load(true);
          return;
        }
        const body = await res.json().catch(() => ({})) as { error?: string };
        notify('err', body.error ?? `Decision failed (${res.status})`);
        return;
      }
      // #2252: an approved access:bearer-grant proposal returns the freshly
      // minted bearer plaintext exactly once, in `data.bearer` — surface it
      // as a persistent (not auto-dismissing) reveal box rather than the
      // 4s flash, since the operator needs time to copy it.
      const responseBody = await res.json().catch(() => ({})) as DecisionResponseBody;
      const reveals = revealsFromDecision(approval, decision, responseBody);
      applyReveals(reveals);
      if (responseBody.executionError) {
        // #2707: the decision IS recorded, but the action behind it did not run
        // (e.g. no operator countersignature, or a pipeline step failed). This used
        // to flash a green "Proposal approve." regardless.
        notify('err', `Proposal ${decision}, but it did not execute: ${responseBody.executionError}`);
      } else {
        notify('ok', decisionSuccessNotice(approval, decision));
      }
      await load(true);
      globalThis.dispatchEvent(new Event(APPROVALS_REFRESH_EVENT));
    } finally {
      setBusyId('');
    }
  }, [load, notify, applyReveals, prepareCommand, actAs]);

  // #2707: one-click recovery from the "no claim code" notice — raises the existing
  // `reissueClaim: true` proposal; approving it shows the same amber box.
  const handleReissue = useCallback(async (notice: ClaimCodeNotice) => {
    setReissuing(true);
    try {
      const result = await proposeClaimReissue({ slug: notice.slug, displayName: notice.displayName });
      if (result.ok) {
        setClaimNotice(null);
        notify('ok', 'Reissue proposal raised \u2014 approve it below to get a fresh claim code.');
        await load(true);
      } else {
        notify('err', result.error);
      }
    } finally {
      setReissuing(false);
    }
  }, [load, notify]);

  return {
    approvals, hasHistory, setHistory, loading, busyId, isOperator, actAs, reachActAsAllowed, decisionsLocked: actAs !== null,
    personalInbox, switchingPersonal, personalSwitchTarget, handleReturnToPersonal,
    error: flash?.type === 'err' ? flash.msg : null, flash,
    refresh: load, handleDecide, handleArchive,
    revealedBearer, setRevealedBearer, revealedClaimCode, setRevealedClaimCode,
    claimNotice, setClaimNotice, reissuing, handleReissue,
  };
}

function OperatorApprovalsPanelInner() {
  const searchParams = useSearchParams();
  const controller = useRunApprovals();
  const deepLinkedProposalId = controller.personalSwitchTarget ?? searchParams.get('proposalId');
  const {
    approvals, loading, busyId, isOperator, actAs, reachActAsAllowed, refresh: load, handleDecide, handleArchive,
  } = controller;

  // #2723: the Inbox is per-principal. The node operator always gets the
  // panel; anyone else only when something is addressed to them (their own
  // connector proposals) — otherwise no header, no empty-state, no card.
  // This also holds during the initial load so nobody briefly sees panel
  // chrome before the first fetch resolves.
  if (!isOperator && !actAs && approvals.length === 0 && !controller.hasHistory) return null;

  return (
    <SummaryCard title="Inbox" count={approvals.filter(approvalNeedsAction).length} needsAction={approvals.some(approvalNeedsAction) || !!controller.error || !!controller.personalInbox?.pending || !!controller.claimNotice || !!controller.revealedBearer || !!controller.revealedClaimCode || !!deepLinkedProposalId} className="min-w-0">
      <div className="flex items-center justify-between mb-3">
        <div>
          <p className="text-xs text-gray-500">Pending approvals across every connected source — approve from anywhere</p>
        </div>
        <button
          type="button"
          onClick={() => load()}
          className="text-xs text-gray-500 hover:text-gray-300 transition-colors"
        >
          ↺ refresh
        </button>
      </div>

      <ApprovalControllerNotices controller={controller} />
      {actAs && controller.personalInbox && (
        <PersonalApprovalsNotice attention={controller.personalInbox} busy={controller.switchingPersonal}
          onSwitch={() => void controller.handleReturnToPersonal()} />
      )}

      <ApprovalInbox
        approvals={approvals}
        deepLinkedProposalId={deepLinkedProposalId}
        onHistoryChange={controller.setHistory}
        renderCards={(cards) => renderPanelBody(loading, cards, handleDecide, busyId, deepLinkedProposalId, { decisionsLocked: actAs !== null, reachActAsAllowed }, handleArchive)}
      />
    </SummaryCard>
  );
}

/**
 * `useSearchParams` requires a Suspense boundary in the App Router — same
 * pattern `UsageFeedPanel` already uses (`usage-feed-panel.tsx`). The
 * fallback never shows in practice for this panel (search params resolve
 * synchronously on the client), but the boundary is required regardless.
 */
export function OperatorApprovalsPanel() {
  return (
    <Suspense fallback={null}>
      <OperatorApprovalsPanelInner />
    </Suspense>
  );
}
