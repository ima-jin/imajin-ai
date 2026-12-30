/**
 * Scoped delegation grant lifecycle (#1882).
 *
 * A grant lets a `delegatorDid` principal authorize a specific `agentDid`
 * external agent to exercise a closed set of `domain:verb` capabilities
 * against a bounded `audience`, for a bounded lease (`expiresAt`). This is
 * deliberately separate from the coarse `identity_members` role='agent'
 * bootstrap that `X-Acting-For` / `verify-delegation` checks — that surface
 * has no grant/revoke lifecycle, no per-capability granularity, and no
 * expiry (the gap #1881's Day-1 audit found).
 *
 * Invariants enforced here, not just documented:
 *   - User-push only: callers pass `delegatorDid` explicitly; nothing in this
 *     module ever derives it from the agent's own request. The route layer
 *     is responsible for sourcing it from a directly authenticated session
 *     (never from `X-Acting-For` delegation or an app/service token).
 *   - Fail-closed: `introspectGrant` returns `authorized: false` for every
 *     outcome other than a positive, unexpired, unrevoked, audience-matching
 *     row. A storage error propagates as a rejected promise rather than
 *     resolving `true` — the caller (the internal route) is responsible for
 *     translating that into a denial, never a silent allow.
 *   - Per-capability revocation never touches sibling capabilities or the
 *     parent grant; whole-grant revocation is a distinct, explicit action.
 */
import { and, eq, gt, inArray, desc, sql } from 'drizzle-orm';
import { db, delegationGrants, delegationGrantCapabilities, delegationGrantEvents, attestations, type PendingGrantRevocationAudit } from '@/src/db';
import { generateId } from '@/src/lib/kernel/id';
import { createLogger } from '@imajin/logger';
import {
  validateGrantCapabilities,
  isDelegationAudience,
  isOnBehalfOfChain,
  GRANT_DEFAULT_TTL,
  GRANT_MAX_TTL,
  type DelegationAudience,
  type DelegationGrant,
} from '@imajin/auth';
import { validateAttestDelegationCapabilities } from './attest-delegation';
import type { DbExecutor } from '@/src/lib/vault/index';
import { isCloudflareZoneAudience } from '@/src/lib/cloudflare/contract';
import { previousGrantLeaseMs, grantStatusLabel, type GrantStatusLabel } from './grant-lease';
import { ConnectionPinError, validateConnectionPins, type ConnectionPins } from '../kernel/grant-connection-pins';
import { scopeSpellings } from '@imajin/auth/scope-vocabulary';
import { githubGrantPinError } from '../github/grant-pin';

export { grantStatusLabel, type GrantStatusLabel } from './grant-lease';

const log = createLogger('kernel');

function connectionPinEvidence(connectionPins: ConnectionPins | null) {
  return connectionPins && Object.keys(connectionPins).length ? { connectionPins } : {};
}

async function controlsGrantOwner(actorDid: string, ownerDid: string, audience: unknown, executor: DbExecutor): Promise<boolean> {
  // Introspection must not initialize custody or operator services. Only grant
  // management needs the current group-controller check.
  const { controlsImportOwner } = await import('@/src/lib/vault/import-authority');
  return controlsImportOwner(actorDid, ownerDid, executor, isCloudflareZoneAudience(audience) ? 'vault' : 'auth');
}

export interface LibError {
  error: string;
  status: number;
}

/**
 * Validate a batch of requested grant capabilities against BOTH the closed
 * GRANT_SCOPE_REGISTRY vocabulary and (#2394) the dynamic
 * `attest:<appId>:<type>` app-delegated-attestation shape, for a grant
 * whose grantee is `agentDid`. Shared by `issueGrant` and
 * `addGrantCapability` so the two can never validate this differently.
 */
async function resolveGrantCapabilities(
  requested: readonly string[],
  agentDid: string,
): Promise<{ valid: string[] } | LibError> {
  const { valid: registryValid, invalid: registryInvalid } = validateGrantCapabilities(requested);
  if (registryInvalid.length === 0) {
    return { valid: registryValid };
  }

  const { valid: attestValid, invalid: attestInvalid } = await validateAttestDelegationCapabilities(registryInvalid, agentDid);
  if (attestInvalid.length > 0) {
    return { error: `Unknown capabilities: ${attestInvalid.join(', ')}`, status: 400 };
  }
  return { valid: [...registryValid, ...attestValid] };
}

function clampTtlMs(ttlMs: number | undefined): number {
  const requested = typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : GRANT_DEFAULT_TTL;
  return Math.min(requested, GRANT_MAX_TTL);
}

function toGrantRecord(row: {
  id: string;
  agentDid: string;
  delegatorDid: string;
  audience: unknown;
  onBehalfOf: unknown;
  issuedAt: Date;
  expiresAt: Date;
  status: string;
  revokedAt: Date | null;
  connectionPins?: ConnectionPins | null;
}, capabilities: string[]): DelegationGrant & { status: GrantStatusLabel } {
  return {
    grantId: row.id,
    status: grantStatusLabel({ status: row.status, expiresAt: row.expiresAt.toISOString() }),
    agentDid: row.agentDid,
    delegatorDid: row.delegatorDid,
    capabilities,
    ...(row.connectionPins ? { connectionPins: row.connectionPins } : {}),
    audience: row.audience as DelegationAudience,
    expiry: row.expiresAt.toISOString(),
    issuedAt: row.issuedAt.toISOString(),
    revokedAt: row.status === 'revoked' ? (row.revokedAt ?? row.issuedAt).toISOString() : null,
    capabilityRevocations: [],
    onBehalfOf: Array.isArray(row.onBehalfOf) ? (row.onBehalfOf as string[]) : [],
  };
}

/** The queryable history and signed proof commit with the authority change. */
async function recordGrantEvent(tx: DbExecutor, params: {
  grantId: string;
  event: 'issued' | 'renewed' | 'revoked' | 'capability_revoked' | 'capability_added';
  delegatorDid: string;
  actorDid: string;
  capability?: string;
  connectionPins?: ConnectionPins;
  occurredAt?: Date;
}, audit?: PendingGrantRevocationAudit): Promise<void> {
  const { prepareMechanicalAttestation } = await import('./emit-mechanical-attestation');
  const attestation = await prepareMechanicalAttestation({
    subjectDid: params.delegatorDid,
    type: `delegation.grant.${params.event}`,
    contextId: params.grantId,
    contextType: 'delegation_grant',
    payload: { ...params, ...(params.occurredAt ? { occurredAt: params.occurredAt.toISOString() } : {}), ...(audit ? { occurredAt: audit.occurredAt } : {}) },
  }, audit ? `att_${audit.id}` : undefined);
  await tx.insert(delegationGrantEvents).values({
    id: audit?.id ?? generateId('gevt'),
    grantId: params.grantId,
    event: params.event,
    capability: params.capability ?? null,
    actorDid: params.actorDid,
    createdAt: audit ? new Date(audit.occurredAt) : (params.occurredAt ?? attestation.issuedAt),
  });
  await tx.insert(attestations).values(attestation);
}

export interface IssueGrantInput {
  /** Internal stable ID for an existing approval rail; public routes do not accept it. */
  grantId?: string;
  /** Authenticated issuer/countersigner; never sourced from a public request body. */
  actorDid?: string;
  delegatorDid: string;
  agentDid: string;
  capabilities: readonly string[];
  audience: unknown;
  onBehalfOf?: unknown;
  ttlMs?: number;
  connectionPins?: unknown;
}

/** Signing/history failure never restores authority; the row retains retry intent. */
export async function deliverGrantRevocationAudits(grantId: string): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      const [grant] = await tx.select({ pending: delegationGrants.pendingRevocationAudits })
        .from(delegationGrants).where(eq(delegationGrants.id, grantId)).limit(1).for('update');
      const pending = grant?.pending ?? [];
      if (pending.length === 0) return;
      // Preserve event order within this grant's transaction.
      await pending.reduce(
        (delivery, audit) => delivery.then(() => recordGrantEvent(tx, {
          grantId: audit.grantId, event: audit.event, delegatorDid: audit.delegatorDid,
          actorDid: audit.actorDid, ...(audit.capability ? { capability: audit.capability } : {}),
        }, audit)),
        Promise.resolve(),
      );
      await tx.update(delegationGrants).set({ pendingRevocationAudits: [] })
        .where(eq(delegationGrants.id, grantId));
    });
    return true;
  } catch {
    log.error({ grantId }, 'Grant revocation is effective; signed audit remains queued for retry');
    return false;
  }
}

/** Bounded restart-safe sweep; shared grant locks make concurrent retries idempotent. */
export async function retryGrantRevocationAudits() {
  const rows = await db.select({ id: delegationGrants.id }).from(delegationGrants)
    .where(sql`${delegationGrants.pendingRevocationAudits} <> '[]'::jsonb`).limit(100);
  const outcomes = await Promise.all(rows.map(row => deliverGrantRevocationAudits(row.id)));
  const delivered = outcomes.filter(Boolean).length;
  return { attempted: rows.length, delivered, failed: rows.length - delivered };
}

/**
 * Issue a new grant. `delegatorDid` MUST be sourced by the caller from a
 * directly authenticated principal session (#1882: "a grant is only ever
 * created by the delegator principal, never requested-and-auto-created by
 * the agent") — this function does not and cannot verify that on its own.
 */
export async function issueGrant(input: IssueGrantInput, executor: DbExecutor = db): Promise<{ grant: DelegationGrant } | LibError> {
  const { delegatorDid, agentDid } = input;
  if (!delegatorDid || !agentDid) {
    return { error: 'delegatorDid and agentDid are required', status: 400 };
  }
  if (agentDid === delegatorDid && !(input.capabilities ?? []).every(capability => capability.startsWith('cloudflare:'))) {
    return { error: 'agentDid must differ from delegatorDid — a grant delegates to someone else', status: 400 };
  }

  const requested = Array.from(new Set(input.capabilities ?? []));
  if (requested.length === 0) {
    return { error: 'capabilities must be a non-empty array', status: 400 };
  }
  const capabilityResult = await resolveGrantCapabilities(requested, agentDid);
  if ('error' in capabilityResult) {
    return capabilityResult;
  }
  const { valid } = capabilityResult;
  let connectionPins: ConnectionPins | null;
  try {
    connectionPins = await validateConnectionPins(delegatorDid, valid, input.connectionPins, executor);
  } catch (error) {
    if (error instanceof ConnectionPinError) return { error: error.message, status: error.status };
    throw error;
  }

  if (!isDelegationAudience(input.audience)) {
    return {
      error: 'audience must be { type: "all" } or { type: "dids", values: [...] } with plausible, non-wildcard DIDs',
      status: 400,
    };
  }
  const audience = input.audience;
  const pinError = githubGrantPinError(audience, connectionPins);
  if (pinError) return { error: pinError, status: 400 };
  if (valid.some(capability => capability.startsWith('cloudflare:')) && !isCloudflareZoneAudience(audience)) {
    return { error: 'Cloudflare capabilities require one exact zone DID audience', status: 400 };
  }

  const onBehalfOf = input.onBehalfOf ?? [];
  if (!isOnBehalfOfChain(onBehalfOf, delegatorDid, agentDid)) {
    return { error: 'onBehalfOf must be an array of distinct DIDs excluding delegatorDid and agentDid', status: 400 };
  }

  const ttlMs = clampTtlMs(input.ttlMs);
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + ttlMs);
  const grantId = input.grantId ?? generateId('grant');

  const persist = async (tx: DbExecutor) => {
    await tx.insert(delegationGrants).values({
      id: grantId,
      agentDid,
      delegatorDid,
      audience,
      onBehalfOf,
      issuedAt,
      expiresAt,
      status: 'active',
      connectionPins,
    });
    await tx.insert(delegationGrantCapabilities).values(
      valid.map((capability) => ({ id: generateId('gcap'), grantId, capability, status: 'active' as const })),
    );
    await recordGrantEvent(tx, { grantId, event: 'issued', delegatorDid, actorDid: input.actorDid ?? delegatorDid,
      ...connectionPinEvidence(connectionPins) });
  };
  if (executor === db) await db.transaction(persist);
  else await persist(executor);

  log.info({ grantId, delegatorDid, agentDid, capabilities: valid }, 'Delegation grant issued');

  return {
    grant: toGrantRecord({ id: grantId, agentDid, delegatorDid, audience, onBehalfOf, connectionPins, issuedAt, expiresAt, status: 'active', revokedAt: null }, valid),
  };
}

/**
 * Shared preamble for every grant-mutating function below: fetch the grant's
 * `{ delegatorDid, status }`, confirm it exists, and confirm `requestedBy` is
 * the delegator who issued it. `action` fills in the 403 message ("Only the
 * delegator may {action} this grant") so each caller's wording stays exact
 * without duplicating the lookup + check itself. Pass `requireActiveError`
 * to additionally fail closed (409) when the grant isn't `active` — callers
 * that don't touch an already-revoked grant (e.g. per-capability revoke)
 * omit it and rely on their own mutation's `WHERE status = 'active'` guard
 * instead.
 */
async function requireGrantDelegator(tx: DbExecutor, params: {
  grantId: string;
  requestedBy: string;
  action: string;
  requireActiveError?: string;
  actorDid?: string;
}): Promise<{ delegatorDid: string; agentDid: string; status: string; audience: unknown; connectionPins: ConnectionPins | null; issuedAt: Date; expiresAt: Date; pendingRevocationAudits: PendingGrantRevocationAudit[] } | LibError> {
  const [grant] = await tx
    .select({ delegatorDid: delegationGrants.delegatorDid, agentDid: delegationGrants.agentDid, status: delegationGrants.status, audience: delegationGrants.audience, connectionPins: delegationGrants.connectionPins, issuedAt: delegationGrants.issuedAt, expiresAt: delegationGrants.expiresAt, pendingRevocationAudits: delegationGrants.pendingRevocationAudits })
    .from(delegationGrants)
    .where(eq(delegationGrants.id, params.grantId))
    .limit(1)
    .for('update');

  if (!grant) return { error: 'Grant not found', status: 404 };
  const actorDid = params.actorDid ?? params.requestedBy;
  if (params.actorDid !== undefined && params.requestedBy !== grant.delegatorDid && !isCloudflareZoneAudience(grant.audience)) {
    return { error: `Only the delegator may ${params.action} this grant`, status: 403 };
  }
  if (grant.delegatorDid !== actorDid && !await controlsGrantOwner(actorDid, grant.delegatorDid, grant.audience, tx)) {
    return { error: `Only the delegator may ${params.action} this grant`, status: 403 };
  }
  if (params.requireActiveError && grant.status !== 'active') {
    return { error: params.requireActiveError, status: 409 };
  }
  return grant;
}

/** Revoke the entire grant. Only the issuing delegator may do this. */
export async function revokeGrant(params: { grantId: string; requestedBy: string; actorDid?: string }): Promise<{ revoked: boolean } | LibError> {
  const outcome = await db.transaction(async (tx) => {
    const grant = await requireGrantDelegator(tx, { grantId: params.grantId, requestedBy: params.requestedBy, actorDid: params.actorDid, action: 'revoke' });
    if ('error' in grant) return grant;

    const audit: PendingGrantRevocationAudit = {
      id: generateId('gevt'), grantId: params.grantId, delegatorDid: grant.delegatorDid,
      actorDid: params.actorDid ?? params.requestedBy, event: 'revoked',
      occurredAt: new Date().toISOString(),
    };
    const pendingRevocationAudits = [...(grant.pendingRevocationAudits ?? []), audit];
    const result = await tx
      .update(delegationGrants)
      .set({ status: 'revoked', revokedAt: new Date(audit.occurredAt), updatedAt: new Date(), pendingRevocationAudits })
      .where(and(eq(delegationGrants.id, params.grantId), eq(delegationGrants.status, 'active')))
      .returning({ id: delegationGrants.id });

    return { revoked: result.length > 0 };
  });
  if (!('error' in outcome)) await deliverGrantRevocationAudits(params.grantId);
  return outcome;
}

/**
 * Revoke exactly one capability, leaving the rest of the grant (and every
 * other capability on it) untouched (#1882 item 4).
 */
export async function revokeGrantCapability(params: {
  grantId: string;
  capability: string;
  requestedBy: string;
  actorDid?: string;
}): Promise<{ revoked: boolean } | LibError> {
  const outcome = await db.transaction(async (tx) => {
    const grant = await requireGrantDelegator(tx, { grantId: params.grantId, requestedBy: params.requestedBy, actorDid: params.actorDid, action: 'revoke' });
    if ('error' in grant) return grant;

    const audit: PendingGrantRevocationAudit = {
      id: generateId('gevt'), grantId: params.grantId, delegatorDid: grant.delegatorDid,
      actorDid: params.actorDid ?? params.requestedBy, event: 'capability_revoked',
      occurredAt: new Date().toISOString(), capability: params.capability,
    };
    const pendingRevocationAudits = [...(grant.pendingRevocationAudits ?? []), audit];
    const result = await tx
      .update(delegationGrantCapabilities)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(
        and(
          eq(delegationGrantCapabilities.grantId, params.grantId),
          inArray(delegationGrantCapabilities.capability, scopeSpellings(params.capability)),
          eq(delegationGrantCapabilities.status, 'active'),
        ),
      )
      .returning({ id: delegationGrantCapabilities.id });

    if (result.length > 0) {
      await tx.update(delegationGrants).set({ pendingRevocationAudits }).where(eq(delegationGrants.id, params.grantId));
    }

    return { revoked: result.length > 0 };
  });
  if (!('error' in outcome)) await deliverGrantRevocationAudits(params.grantId);
  return outcome;
}

function hasConflictingConnectionPins(existing: ConnectionPins | null, added: ConnectionPins | null): boolean {
  return Object.entries(added ?? {}).some(([provider, slot]) => existing?.[provider] && existing[provider] !== slot);
}

async function activateGrantCapability(tx: DbExecutor, grantId: string, capability: string, existingId?: string) {
  if (existingId) {
    await tx.update(delegationGrantCapabilities).set({ status: 'active', revokedAt: null })
      .where(eq(delegationGrantCapabilities.id, existingId));
  } else {
    await tx.insert(delegationGrantCapabilities).values({ id: generateId('gcap'), grantId, capability, status: 'active' });
  }
}

/**
 * Add exactly one capability to an existing, active grant (#2108), mirroring
 * `revokeGrantCapability`'s per-capability granularity in the other
 * direction. Only the issuing delegator may do this, and only against an
 * active grant — a revoked grant is a deliberate act and must be re-issued,
 * never resurrected via a capability add (mirrors `renewGrant`'s same rule).
 *
 * Idempotent unless a different connection pin is supplied: an active
 * capability's provider pin can be set or changed in this same signed
 * transaction without duplicating its row. Pins apply to every capability
 * of that provider on the grant. Re-adding a capability previously revoked on
 * this grant reactivates the same `delegation_grant_capabilities` row
 * (extending the existing grant, per #2108's "extending is the better UX"
 * decision) rather than leaving an orphaned duplicate around — the unique
 * (grantId, capability) index would reject a second insert anyway.
 */
export function addGrantCapability(params: {
  grantId: string;
  capability: string;
  requestedBy: string;
  actorDid?: string;
  connectionPins?: unknown;
}): Promise<{ added: boolean; connectionPins?: ConnectionPins } | LibError> {
  return db.transaction(async (tx) => {
    const grant = await requireGrantDelegator(tx, {
      grantId: params.grantId,
      requestedBy: params.requestedBy,
      actorDid: params.actorDid,
      action: 'modify',
      requireActiveError: 'Cannot add a capability to a revoked grant — issue a new one',
    });
    if ('error' in grant) return grant;

    if (params.capability.startsWith('cloudflare:') && !isCloudflareZoneAudience(grant.audience)) {
      return { error: 'Cloudflare capabilities require one exact zone DID audience', status: 400 };
    }
    const capabilityResult = await resolveGrantCapabilities([params.capability], grant.agentDid);
    if ('error' in capabilityResult) {
      return { error: `Unknown capability: ${params.capability}`, status: capabilityResult.status };
    }
    const [capability] = capabilityResult.valid;
    let addedPins: ConnectionPins | null;
    try {
      addedPins = await validateConnectionPins(grant.delegatorDid, [capability], params.connectionPins, tx);
    } catch (error) {
      if (error instanceof ConnectionPinError) return { error: error.message, status: error.status };
      throw error;
    }
    const connectionPins = { ...grant.connectionPins, ...addedPins };
    const pinError = githubGrantPinError(grant.audience, connectionPins);
    if (pinError) return { error: pinError, status: 400 };
    const [existing] = await tx
      .select({ id: delegationGrantCapabilities.id, status: delegationGrantCapabilities.status })
      .from(delegationGrantCapabilities)
      .where(and(eq(delegationGrantCapabilities.grantId, params.grantId), inArray(delegationGrantCapabilities.capability, scopeSpellings(capability))))
      .limit(1);

    const added = existing?.status !== 'active';
    const pinsChanged = Object.entries(addedPins ?? {}).some(([provider, slot]) => grant.connectionPins?.[provider] !== slot);
    if (!added && !pinsChanged) return { added: false };
    if (added && hasConflictingConnectionPins(grant.connectionPins, addedPins)) {
      return { error: 'Change the connection on an existing provider capability before adding another', status: 409 };
    }
    if (pinsChanged) {
      await tx.update(delegationGrants).set({ connectionPins, updatedAt: new Date() })
        .where(eq(delegationGrants.id, params.grantId));
    }

    if (added) {
      await activateGrantCapability(tx, params.grantId, capability, existing?.id);
    }

    log.info({ grantId: params.grantId, delegatorDid: params.requestedBy, capability, added, pinsChanged }, 'Delegation grant capability updated');
    await recordGrantEvent(tx, { grantId: params.grantId, event: 'capability_added', delegatorDid: grant.delegatorDid, actorDid: params.actorDid ?? params.requestedBy, capability,
      ...connectionPinEvidence(connectionPins) });

    return { added, ...(pinsChanged ? { connectionPins } : {}) };
  });
}

/**
 * Renew a grant's lease. Only the issuing delegator may renew, and only an
 * active (non-revoked) grant — a revoked grant is a deliberate act and must
 * be re-issued, never resurrected via renewal.
 */
export function renewGrant(params: {
  grantId: string;
  requestedBy: string;
  actorDid?: string;
  ttlMs?: number;
}): Promise<{ grantId: string; expiresAt: string } | LibError> {
  return db.transaction(async (tx) => {
    const grant = await requireGrantDelegator(tx, {
      grantId: params.grantId,
      requestedBy: params.requestedBy,
      actorDid: params.actorDid,
      action: 'renew',
      requireActiveError: 'A revoked grant cannot be renewed — issue a new one',
    });
    if ('error' in grant) return grant;

    const history = await tx.select({ event: delegationGrantEvents.event, createdAt: delegationGrantEvents.createdAt })
      .from(delegationGrantEvents)
      .where(and(eq(delegationGrantEvents.grantId, params.grantId), eq(delegationGrantEvents.event, 'renewed')));
    const ttlMs = params.ttlMs ?? previousGrantLeaseMs({
      issuedAt: grant.issuedAt.toISOString(),
      expiresAt: grant.expiresAt.toISOString(),
      history: history.map(entry => ({ event: entry.event, createdAt: entry.createdAt.toISOString() })),
    });
    const renewedAt = new Date();
    const expiresAt = new Date(renewedAt.getTime() + clampTtlMs(ttlMs));

    await tx
      .update(delegationGrants)
      .set({ expiresAt, updatedAt: renewedAt })
      .where(eq(delegationGrants.id, params.grantId));

    await recordGrantEvent(tx, { grantId: params.grantId, event: 'renewed', delegatorDid: grant.delegatorDid, actorDid: params.actorDid ?? params.requestedBy, occurredAt: renewedAt });

    return { grantId: params.grantId, expiresAt: expiresAt.toISOString() };
  });
}

export interface IntrospectionResult {
  authorized: boolean;
  grantId?: string;
  delegatorDid?: string;
  agentDid?: string;
  expiresAt?: string;
  reason?: string;
}

/**
 * Resolve whether `agentDid` currently holds `capability`, optionally scoped
 * to `targetDid` via the grant's audience and/or narrowed to grants issued
 * by a specific `delegatorDid` (#1895, #1897 — verifying a self-asserted
 * `delegator_did` on an attestation requires exactly this: does THIS
 * claimed delegator, not merely some delegator, currently grant the agent
 * this capability). This is the execution-time enforcement point (#1882
 * item 5): it re-reads current storage on every call rather than trusting
 * any caller-held cache, so a revocation or expiry is visible on the very
 * next check.
 *
 * Fails closed: any outcome other than a positive, active, unexpired,
 * audience-matching (and, when supplied, delegator-matching) row returns
 * `authorized: false`. A storage error is NOT caught here — it propagates
 * so the route layer can distinguish "denied" from "the lookup itself
 * failed" and refuse to treat the latter as an allow.
 */
export async function introspectGrant(params: {
  agentDid: string;
  capability: string;
  targetDid?: string;
  delegatorDid?: string;
  /** Select one bound credential grant; never combine its audience with another grant. */
  grantId?: string;
}): Promise<IntrospectionResult> {
  const { agentDid, capability, targetDid, delegatorDid } = params;
  if (!agentDid || !capability) {
    return { authorized: false, reason: 'agentDid and capability are required' };
  }

  const now = new Date();

  // Two narrow, single-table queries rather than a join: at grant-per-agent
  // scale this is simpler to reason about (and to test) than a join, and
  // still hits the (agent_did, status) and (grant_id, capability, status)
  // indexes directly.
  const activeGrants = await db
    .select({
      grantId: delegationGrants.id,
      delegatorDid: delegationGrants.delegatorDid,
      audience: delegationGrants.audience,
      expiresAt: delegationGrants.expiresAt,
    })
    .from(delegationGrants)
    .where(
      and(
        eq(delegationGrants.agentDid, agentDid),
        eq(delegationGrants.status, 'active'),
        // Even a separately issued grant cannot bypass employee consent or suspension.
        sql`NOT EXISTS (
          SELECT 1 FROM auth.agent_provisions p
          LEFT JOIN auth.identities agent ON agent.id = p.agent_did
          LEFT JOIN auth.identities employee ON employee.id = p.employee_did
          WHERE p.agent_did = ${agentDid} AND p.employee_did IS NOT NULL
            AND (p.binding_status <> 'accepted' OR p.revoked_at IS NOT NULL
              OR agent.id IS NULL OR agent.suspended_at IS NOT NULL
              OR employee.id IS NULL OR employee.suspended_at IS NOT NULL
              OR NOT EXISTS (SELECT 1 FROM auth.identity_members m
                WHERE m.identity_did = p.serving_did AND m.member_did = p.employee_did AND m.removed_at IS NULL))
        )`,
        gt(delegationGrants.expiresAt, now),
        ...(delegatorDid ? [eq(delegationGrants.delegatorDid, delegatorDid)] : []),
        ...(params.grantId ? [eq(delegationGrants.id, params.grantId)] : []),
      ),
    );

  if (activeGrants.length === 0) {
    return { authorized: false, reason: 'No active, unexpired grant covers this capability and audience' };
  }

  const grantIds = activeGrants.map((g: { grantId: string }) => g.grantId);
  const activeCapabilityRows = await db
    .select({ grantId: delegationGrantCapabilities.grantId })
    .from(delegationGrantCapabilities)
    .where(
      and(
        inArray(delegationGrantCapabilities.grantId, grantIds),
        inArray(delegationGrantCapabilities.capability, scopeSpellings(capability)),
        eq(delegationGrantCapabilities.status, 'active'),
      ),
    );
  const grantsWithCapability = new Set(activeCapabilityRows.map((row: { grantId: string }) => row.grantId));

  for (const grant of activeGrants) {
    if (!grantsWithCapability.has(grant.grantId)) continue;
    const audience = grant.audience as DelegationAudience;
    if (audience.type === 'dids' && (!targetDid || !audience.values.includes(targetDid))) continue;

    // Grants-view read surface (#1887): lastUsedAt is the honest "did this
    // grant actually do anything" signal. Best-effort — a logging failure
    // must never turn a real authorization into a denial.
    db.update(delegationGrants)
      .set({ lastUsedAt: new Date() })
      .where(eq(delegationGrants.id, grant.grantId))
      .catch((err: unknown) => log.error({ err: String(err), grantId: grant.grantId }, 'Failed to record grant lastUsedAt'));

    return {
      authorized: true,
      grantId: grant.grantId,
      delegatorDid: grant.delegatorDid,
      agentDid,
      expiresAt: grant.expiresAt.toISOString(),
    };
  }

  return { authorized: false, reason: 'No active, unexpired grant covers this capability and audience' };
}

/** List a delegator's own grants, most recently issued first. */
export async function listGrantsForDelegator(delegatorDid: string, reader: Pick<typeof db, 'select'> = db): Promise<(DelegationGrant & { status: GrantStatusLabel })[]> {
  const grantRows = await reader
    .select()
    .from(delegationGrants)
    .where(eq(delegationGrants.delegatorDid, delegatorDid));

  if (grantRows.length === 0) return [];

  const capabilityRows = await reader
    .select({
      grantId: delegationGrantCapabilities.grantId,
      capability: delegationGrantCapabilities.capability,
      status: delegationGrantCapabilities.status,
    })
    .from(delegationGrantCapabilities)
    .where(inArray(delegationGrantCapabilities.grantId, grantRows.map((row: { id: string }) => row.id)));

  const capabilitiesByGrant = new Map<string, string[]>();
  for (const row of capabilityRows) {
    if (row.status !== 'active') continue;
    const list = capabilitiesByGrant.get(row.grantId) ?? [];
    list.push(row.capability);
    capabilitiesByGrant.set(row.grantId, list);
  }

  return grantRows
    .map((row: Parameters<typeof toGrantRecord>[0]) => toGrantRecord(row, capabilitiesByGrant.get(row.id) ?? []))
    .sort((a: DelegationGrant, b: DelegationGrant) => b.issuedAt.localeCompare(a.issuedAt));
}

export interface AgentGrant {
  grantId: string;
  agentDid: string;
  delegatorDid: string;
  onBehalfOf: string[];
  capabilities: string[];
  audience: DelegationAudience;
  issuedAt: string;
  expiresAt: string;
  status: 'active' | 'expired' | 'revoked';
  revokedAt: string | null;
  /** Renewal requires the issuer's existing management rail, never this agent read. */
  renewable: boolean;
}

/** Fresh grantee-only metadata projection; never reads custody or writes lastUsedAt. */
export async function listGrantsForAgent(agentDid: string, includeExpired = false): Promise<AgentGrant[]> {
  const now = new Date();
  const rows = await db.select({
    id: delegationGrants.id,
    agentDid: delegationGrants.agentDid,
    delegatorDid: delegationGrants.delegatorDid,
    onBehalfOf: delegationGrants.onBehalfOf,
    audience: delegationGrants.audience,
    issuedAt: delegationGrants.issuedAt,
    expiresAt: delegationGrants.expiresAt,
    status: delegationGrants.status,
    revokedAt: delegationGrants.revokedAt,
  }).from(delegationGrants).where(and(
    eq(delegationGrants.agentDid, agentDid),
    ...(!includeExpired ? [
      eq(delegationGrants.status, 'active'),
      gt(delegationGrants.expiresAt, now),
    ] : []),
  ));
  if (rows.length === 0) return [];
  const capabilities = await db.select({
    grantId: delegationGrantCapabilities.grantId,
    capability: delegationGrantCapabilities.capability,
  }).from(delegationGrantCapabilities).where(and(
    inArray(delegationGrantCapabilities.grantId, rows.map(row => row.id)),
    eq(delegationGrantCapabilities.status, 'active'),
  ));
  const byGrant = new Map<string, string[]>();
  for (const row of capabilities) {
    const scopes = byGrant.get(row.grantId) ?? [];
    scopes.push(row.capability);
    byGrant.set(row.grantId, scopes);
  }
  return rows.map((row): AgentGrant => {
    const label = grantStatusLabel({ status: row.status, expiresAt: row.expiresAt.toISOString(), now });
    return {
      grantId: row.id,
      agentDid: row.agentDid,
      delegatorDid: row.delegatorDid,
      onBehalfOf: row.onBehalfOf,
      capabilities: (byGrant.get(row.id) ?? []).sort((a, b) => a.localeCompare(b)),
      audience: row.audience,
      issuedAt: row.issuedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      status: label === 'expiring' ? 'active' : label,
      revokedAt: row.revokedAt?.toISOString() ?? null,
      renewable: row.status === 'active',
    };
  }).sort((a, b) => b.issuedAt.localeCompare(a.issuedAt) || a.grantId.localeCompare(b.grantId));
}

export interface GrantCapabilityDetail {
  capability: string;
  status: 'active' | 'revoked';
  revokedAt: string | null;
}

export interface GrantEventDetail {
  event: 'issued' | 'renewed' | 'revoked' | 'capability_revoked' | 'capability_added';
  capability: string | null;
  actorDid: string;
  createdAt: string;
}

export interface DelegationGrantDetail {
  grantId: string;
  agentDid: string;
  delegatorDid: string;
  audience: DelegationAudience;
  onBehalfOf: string[];
  issuedAt: string;
  expiresAt: string;
  status: GrantStatusLabel;
  revokedAt: string | null;
  lastUsedAt: string | null;
  capabilities: GrantCapabilityDetail[];
  connectionPins?: ConnectionPins | null;
  history: GrantEventDetail[];
}

/**
 * List a delegator's grants with the full grants-view read-surface detail
 * (#1887 pinned comment): every capability regardless of status (so revoked
 * scopes still render as chips, not disappear), lastUsedAt, and lifecycle
 * history. Revoked/expired grants are included, not filtered out — "the
 * record doesn't disappear because the authority did".
 */
export async function listGrantDetailsForDelegator(delegatorDid: string): Promise<DelegationGrantDetail[]> {
  const grantRows = await db
    .select()
    .from(delegationGrants)
    .where(eq(delegationGrants.delegatorDid, delegatorDid));

  if (grantRows.length === 0) return [];

  const grantIds = grantRows.map((row: { id: string }) => row.id);

  const capabilityRows = await db
    .select({
      grantId: delegationGrantCapabilities.grantId,
      capability: delegationGrantCapabilities.capability,
      status: delegationGrantCapabilities.status,
      revokedAt: delegationGrantCapabilities.revokedAt,
    })
    .from(delegationGrantCapabilities)
    .where(inArray(delegationGrantCapabilities.grantId, grantIds));

  const capabilitiesByGrant = new Map<string, GrantCapabilityDetail[]>();
  for (const row of capabilityRows) {
    const list = capabilitiesByGrant.get(row.grantId) ?? [];
    list.push({
      capability: row.capability,
      status: row.status as 'active' | 'revoked',
      revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    });
    capabilitiesByGrant.set(row.grantId, list);
  }

  const eventRows = await db
    .select({
      grantId: delegationGrantEvents.grantId,
      event: delegationGrantEvents.event,
      capability: delegationGrantEvents.capability,
      actorDid: delegationGrantEvents.actorDid,
      createdAt: delegationGrantEvents.createdAt,
    })
    .from(delegationGrantEvents)
    .where(inArray(delegationGrantEvents.grantId, grantIds))
    .orderBy(desc(delegationGrantEvents.createdAt));

  const historyByGrant = new Map<string, GrantEventDetail[]>();
  for (const row of eventRows) {
    const list = historyByGrant.get(row.grantId) ?? [];
    list.push({
      event: row.event as GrantEventDetail['event'],
      capability: row.capability ?? null,
      actorDid: row.actorDid,
      createdAt: row.createdAt.toISOString(),
    });
    historyByGrant.set(row.grantId, list);
  }

  return grantRows
    .map((row: typeof grantRows[number]) => {
      const expiresAt = row.expiresAt.toISOString();
      return {
        grantId: row.id,
        agentDid: row.agentDid,
        delegatorDid: row.delegatorDid,
        audience: row.audience as DelegationAudience,
        onBehalfOf: Array.isArray(row.onBehalfOf) ? (row.onBehalfOf as string[]) : [],
        issuedAt: row.issuedAt.toISOString(),
        expiresAt,
        status: grantStatusLabel({ status: row.status, expiresAt }),
        revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
        lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
        capabilities: capabilitiesByGrant.get(row.id) ?? [],
        ...(row.connectionPins ? { connectionPins: row.connectionPins } : {}),
        history: historyByGrant.get(row.id) ?? [],
      };
    })
    .sort((a: DelegationGrantDetail, b: DelegationGrantDetail) => b.issuedAt.localeCompare(a.issuedAt));
}
