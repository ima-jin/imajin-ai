/**
 * Grants lane read projection (#2292) — "who acts for me with what
 * capabilities", normalized across every EXISTING standing-authority
 * source in the kernel. Zero new backend: every row here is read through
 * an already-shipped list surface (calling the same in-process functions
 * the source's own route/panel already uses — no self-HTTP call,
 * matching the precedent in `app/jin/api/vault-proposals/route.ts`), and
 * every one-tap revoke in the panel posts to the source's own EXISTING
 * revoke/DELETE route. This module only reads and normalizes; it never
 * mutates anything.
 *
 * Sources (see #2288's Inventory section for the full route survey):
 *   - `auth-grant`      — scoped delegation grants (#1882), one card per
 *                         `DelegationGrantDetail` from
 *                         `listGrantDetailsForDelegator` (already backs
 *                         `GET /auth/api/agents` and the `/auth/agents`
 *                         page). Revoke: `DELETE /auth/api/grants/:grantId`.
 *   - `auth-membership` — the coarse, pre-#1882 `identity_members`
 *                         role='owner'|'agent' bootstrap (#1881's Day-1
 *                         audit gap: no grant/revoke lifecycle, no
 *                         capabilities, no expiry). Queried here directly
 *                         since `GET /auth/api/agents`'s own query for this
 *                         half isn't exported as a reusable function.
 *                         Revoke: `DELETE /auth/api/agents/:did`.
 *   - `vault-delegation` — every ACTIVE grant a vault-minted key's field
 *                         currently carries (#2247/#2235/#2298), sourced
 *                         from `listVaultKeyCards()` (already backs
 *                         `GET /api/vault/mint/cards` / VaultKeysPanel) so
 *                         the subject direction matches "who has access to
 *                         MY vault keys" — the self-service
 *                         `GET /api/vault/delegation/grants` route lists
 *                         the opposite direction (grants where the CALLER
 *                         is the grantee), which is not this lane's
 *                         question. One card per active grant, not one per
 *                         key: `card.grant` (the mint-time grant, whatever
 *                         its status) is unioned with `card.grants` (every
 *                         currently active consumer grant for that field)
 *                         so a second/third consumer added later via
 *                         `grantExistingMintedKey` is never dropped.
 *                         Revoke: `POST /api/vault/delegation/revoke`.
 *   - `access-bearer`   — delegate-grant bearers (#2252), sourced from
 *                         `listDelegateGrantBearersForPrincipal` (already
 *                         backs `GET /auth/api/access/bearers` /
 *                         AccessBearersPanel). Revoke:
 *                         `POST /auth/api/access/bearers/:id/revoke`.
 *   - `app-authorization` — MCP/OAuth client authorizations, which project
 *                         into an `auth.channel_links` row per (owner, app)
 *                         (#1803's `app-authorization-grant.ts`). Queried
 *                         here directly, mirroring `GET /api/auth/apps`'s
 *                         own query (also not exported as a reusable
 *                         function). Revoke: `POST /api/auth/revoke`.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, identities, identityMembers, attestations, registryApps, oauthRefreshTokens, appAuthorizationUsage } from '@/src/db';
import { listGrantDetailsForDelegator } from '@/src/lib/auth/grants';
import { listVaultKeyCards } from '@/src/lib/vault';
import { mintedKeyField } from '@/src/lib/vault/mint';
import { listDelegateGrantBearersForPrincipal } from '@/src/lib/access/delegate-grant';
import { listImportOwners } from '@/src/lib/vault/import-authority';
import { isCloudflareZoneAudience } from '@/src/lib/cloudflare/contract';
import { APP_USAGE_RECORDING_STARTED_AT, sortGrantsByActivity } from './grant-activity';

export type GrantSourceKind =
  | 'auth-grant'
  | 'auth-membership'
  | 'vault-delegation'
  | 'access-bearer'
  | 'app-authorization';

export type DeferredAckState = 'used' | 'failed' | 'discarded' | 'pending';

export interface GrantAckEvidence {
  kind?: string;
  ref?: string;
  note?: string;
}

export interface RevokeAction {
  method: 'DELETE' | 'POST';
  path: string;
  body?: Record<string, unknown>;
}

export interface GrantCard {
  id: string;
  source: GrantSourceKind;
  delegatorDid?: string;
  history?: { event: string; actorDid: string; createdAt: string; capability: string | null }[];
  /** Agent DID / OAuth client label / bearer client label — never a secret value. */
  grantee: string;
  /** Stable app identity; labels are presentation only. */
  appDid?: string;
  /** Only live surplus attestations, never the surviving card's attestation. */
  surplusGrantIds?: string[];
  /** Non-secret capability/scope labels — a purpose string for vault, a coarse role for legacy membership. */
  capabilities: string[];
  issuedAt: string | null;
  expiresAt?: string;
  lastUsedAt: string | null;
  lastUsedNotRecordedBefore?: string;
  ackState: DeferredAckState | null;
  ackEvidence: GrantAckEvidence | null;
  status: string;
  revocable: boolean;
  revoke: RevokeAction | null;
}

// ── auth-membership (coarse identity_members bootstrap) ─────────────────────

export interface LegacyAgentMembership {
  agentDid: string;
  role: string;
  addedAt: string | null;
}

/**
 * The caller's coarse `identity_members` role='owner'|'agent' memberships —
 * the SAME query `GET /auth/api/agents` runs for its `ownedRows`, extracted
 * here rather than imported from that route (its logic isn't exported) so
 * this module can read it in-process. Read-only: revocation for these rows
 * is `DELETE /auth/api/agents/:did`, which this module never calls.
 */
export async function listLegacyAgentMemberships(actingDid: string): Promise<LegacyAgentMembership[]> {
  const rows = await db
    .select({
      agentDid: identities.id,
      role: identityMembers.role,
      addedAt: identityMembers.addedAt,
    })
    .from(identityMembers)
    .innerJoin(identities, eq(identityMembers.identityDid, identities.id))
    .where(
      and(
        eq(identityMembers.memberDid, actingDid),
        isNull(identityMembers.removedAt),
        eq(identities.subtype, 'agent'),
        eq(identities.scope, 'actor'),
      ),
    );

  type Row = (typeof rows)[number];
  return rows.map((row: Row) => ({
    agentDid: row.agentDid,
    role: row.role,
    addedAt: row.addedAt ? row.addedAt.toISOString() : null,
  }));
}

// ── app-authorization (MCP/OAuth clients projected into channel_links) ──────

export interface AppAuthorizationSummary {
  attestationId: string;
  appDid: string;
  appName: string;
  scopes: string[];
  authorizedAt: string;
  revokedAt: string | null;
  expiresAt: string | null;
  recordedLastUsedAt?: string | null;
  oauthLastUsedAt?: string | null;
}

/**
 * Every `app.authorized` attestation this owner has issued — the SAME query
 * `GET /api/auth/apps` runs, extracted here rather than imported from that
 * route (its logic isn't exported) so this module can read it in-process.
 * Includes revoked authorizations (revokedAt set) — the record doesn't
 * disappear because the authority did, same posture as the agent-grants
 * source above.
 */
export async function listAppAuthorizationsForOwner(ownerDid: string): Promise<AppAuthorizationSummary[]> {
  const authorizations = await db
    .select({
      attestationId: attestations.id,
      appDid: attestations.subjectDid,
      payload: attestations.payload,
      issuedAt: attestations.issuedAt,
      revokedAt: attestations.revokedAt,
      expiresAt: attestations.expiresAt,
      recordedLastUsedAt: sql<string | null>`(select ${appAuthorizationUsage.lastUsedAt}
        from ${appAuthorizationUsage} where ${appAuthorizationUsage.attestationId} = ${attestations.id})`,
      oauthLastUsedAt: sql<string | null>`(select max(${oauthRefreshTokens.createdAt})
        from ${oauthRefreshTokens} where ${oauthRefreshTokens.attestationId} = ${attestations.id})`,
    })
    .from(attestations)
    .where(and(eq(attestations.issuerDid, ownerDid), eq(attestations.type, 'app.authorized')));

  if (authorizations.length === 0) return [];

  type AuthorizationRow = (typeof authorizations)[number];
  const appDids = [...new Set(authorizations.map((row: AuthorizationRow) => row.appDid))];
  const appRecords = await db
    .select({ appDid: registryApps.appDid, name: registryApps.name })
    .from(registryApps)
    .where(inArray(registryApps.appDid, appDids));
  type AppRecordRow = (typeof appRecords)[number];
  const nameByAppDid = new Map(appRecords.map((row: AppRecordRow) => [row.appDid, row.name]));

  return authorizations.map((row: AuthorizationRow) => {
    const payload = row.payload as { scopes?: string[] } | null;
    return {
      attestationId: row.attestationId,
      appDid: row.appDid,
      appName: nameByAppDid.get(row.appDid) ?? row.appDid,
      scopes: Array.isArray(payload?.scopes) ? payload.scopes : [],
      authorizedAt: row.issuedAt.toISOString(),
      revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
      expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
      recordedLastUsedAt: row.recordedLastUsedAt ? new Date(row.recordedLastUsedAt).toISOString() : null,
      oauthLastUsedAt: row.oauthLastUsedAt ? new Date(row.oauthLastUsedAt).toISOString() : null,
    };
  });
}

// ── normalization ────────────────────────────────────────────────────────────

function normalizeAuthGrants(grants: Awaited<ReturnType<typeof listGrantDetailsForDelegator>>): GrantCard[] {
  return grants.map((grant) => {
    const activeCapabilities = grant.capabilities.filter((c) => c.status === 'active').map((c) => c.capability);
    return {
      id: `auth-grant:${grant.grantId}`,
      source: 'auth-grant',
      delegatorDid: grant.delegatorDid,
      history: grant.history,
      grantee: grant.agentDid,
      capabilities: activeCapabilities.length > 0 ? activeCapabilities : ['(no active capabilities)'],
      issuedAt: grant.issuedAt,
      expiresAt: grant.expiresAt,
      lastUsedAt: grant.lastUsedAt,
      ackState: null,
      ackEvidence: null,
      status: grant.status,
      revocable: grant.status !== 'revoked',
      revoke: grant.status === 'revoked' ? null : { method: 'DELETE', path: `/auth/api/grants/${encodeURIComponent(grant.grantId)}` },
    };
  });
}

/** Org controllers may read their org's auth grants, never node-operator vault/app sources. */
export async function listAuthGrantsForDelegator(delegatorDid: string): Promise<GrantCard[]> {
  const grants = await listGrantDetailsForDelegator(delegatorDid);
  return sortGrantsByActivity(normalizeAuthGrants(grants));
}

function normalizeLegacyMemberships(memberships: LegacyAgentMembership[]): GrantCard[] {
  return memberships.map((membership) => ({
    id: `auth-membership:${membership.agentDid}`,
    source: 'auth-membership',
    grantee: membership.agentDid,
    capabilities: [membership.role],
    issuedAt: membership.addedAt,
    lastUsedAt: null,
    ackState: null,
    ackEvidence: null,
    status: 'active',
    revocable: true,
    revoke: { method: 'DELETE', path: `/auth/api/agents/${encodeURIComponent(membership.agentDid)}` },
  }));
}

function vaultAckState(ackOutcome: string | null, lastFetchedAt: string | null, purpose: string | null): DeferredAckState | null {
  if (ackOutcome === 'used' || ackOutcome === 'failed' || ackOutcome === 'discarded') return ackOutcome;
  // External apps do not ack signing-key use. Delivery is not consumer use
  // (#2257), so keep the fetch timestamp without inventing an ack obligation.
  if (purpose === 'app-signing-key') return null;
  return lastFetchedAt ? 'pending' : null;
}

type VaultKeyCardEntry = Awaited<ReturnType<typeof listVaultKeyCards>>[number];
type VaultKeyCardGrant = NonNullable<VaultKeyCardEntry['grant']>;

/**
 * Every grant this card's field currently carries, deduplicated by
 * `grantId` — the mint-time grant (`card.grant`, whatever its status)
 * unioned with every currently ACTIVE consumer grant (`card.grants`,
 * #2298), so a second/third consumer added later via
 * `grantExistingMintedKey` is never dropped from this lane.
 */
function fieldGrantsForCard(card: VaultKeyCardEntry): VaultKeyCardGrant[] {
  const byGrantId = new Map<string, VaultKeyCardGrant>();
  if (card.grant) byGrantId.set(card.grant.grantId, card.grant);
  for (const grant of card.grants ?? []) {
    byGrantId.set(grant.grantId, grant);
  }
  return [...byGrantId.values()];
}

function normalizeVaultDelegationGrants(cards: Awaited<ReturnType<typeof listVaultKeyCards>>): GrantCard[] {
  const result: GrantCard[] = [];
  for (const card of cards) {
    for (const grant of fieldGrantsForCard(card)) {
      result.push({
        id: `vault-delegation:${grant.grantId}`,
        source: 'vault-delegation',
        grantee: grant.grantedTo,
        capabilities: [grant.purpose ?? card.purpose],
        issuedAt: grant.createdAt,
        lastUsedAt: grant.lastFetchedAt,
        ackState: vaultAckState(grant.ackOutcome, grant.lastFetchedAt, grant.purpose),
        ackEvidence: grant.ackEvidence,
        status: grant.status,
        revocable: grant.status === 'active',
        revoke: grant.status === 'active'
          ? { method: 'POST', path: '/api/vault/delegation/revoke', body: { field: mintedKeyField(card.did) } }
          : null,
      });
    }
  }
  return result;
}

function normalizeAccessBearers(bearers: Awaited<ReturnType<typeof listDelegateGrantBearersForPrincipal>>): GrantCard[] {
  return bearers.map((bearer) => ({
    id: `access-bearer:${bearer.bearerId}`,
    source: 'access-bearer',
    grantee: bearer.clientLabel,
    capabilities: bearer.scopes,
    issuedAt: bearer.issuedAt,
    lastUsedAt: bearer.lastUsedAt,
    ackState: null,
    ackEvidence: null,
    status: bearer.status,
    revocable: bearer.status === 'active',
    revoke: bearer.status === 'active'
      ? { method: 'POST', path: `/auth/api/access/bearers/${encodeURIComponent(bearer.bearerId)}/revoke` }
      : null,
  }));
}

/** One live card per app DID; historical and expired grants remain individual records. */
export function normalizeAppAuthorizations(apps: AppAuthorizationSummary[], now = Date.now()): GrantCard[] {
  const cards: GrantCard[] = [];
  const liveByAppDid = new Map<string, AppAuthorizationSummary[]>();
  const sorted = [...apps].sort((a, b) => {
    const issuedOrder = Date.parse(b.authorizedAt) - Date.parse(a.authorizedAt);
    if (issuedOrder) return issuedOrder;
    if (a.attestationId === b.attestationId) return 0;
    return a.attestationId < b.attestationId ? 1 : -1;
  });

  for (const app of sorted) {
    const expired = app.expiresAt !== null && Date.parse(app.expiresAt) <= now;
    if (app.revokedAt || expired) {
      cards.push(appAuthorizationCard(app, app.revokedAt ? 'revoked' : 'expired'));
      continue;
    }
    const group = liveByAppDid.get(app.appDid) ?? [];
    group.push(app);
    liveByAppDid.set(app.appDid, group);
  }

  for (const group of liveByAppDid.values()) {
    const card = appAuthorizationCard(group[0], 'active');
    if (group.length > 1) card.surplusGrantIds = group.slice(1).map(app => app.attestationId);
    cards.push(card);
  }
  return cards;
}

function appAuthorizationCard(app: AppAuthorizationSummary, status: string): GrantCard {
  const usage = [app.recordedLastUsedAt, app.oauthLastUsedAt]
    .filter((value): value is string => Boolean(value))
    .sort((a, b) => Date.parse(b) - Date.parse(a));
  const lastUsedAt = usage[0] ?? null;
  return {
    id: `app-authorization:${app.attestationId}`,
    source: 'app-authorization',
    grantee: app.appName,
    appDid: app.appDid,
    capabilities: app.scopes,
    issuedAt: app.authorizedAt,
    lastUsedAt,
    ...(lastUsedAt === null && Date.parse(app.authorizedAt) < Date.parse(APP_USAGE_RECORDING_STARTED_AT)
      ? { lastUsedNotRecordedBefore: APP_USAGE_RECORDING_STARTED_AT.slice(0, 10) } : {}),
    ackState: null,
    ackEvidence: null,
    status,
    revocable: status === 'active',
    revoke: status === 'active' ? { method: 'POST', path: '/api/auth/revoke', body: { attestationId: app.attestationId } } : null,
  };
}

/**
 * Aggregate every standing-authority source into one normalized card list
 * for the operator, sorted newest-issued first. Callers are responsible for
 * the operator-identity gate (see `app/jin/api/grants/route.ts`) — this
 * function does no authorization of its own, matching every other /jin/api
 * service function's split of "gate at the route, read in the service".
 */
async function ownedZoneGrants(operatorDid: string) {
  const owners = await listImportOwners(operatorDid);
  const groups = await Promise.all(owners.map(async owner => {
    const grants = await listGrantDetailsForDelegator(owner.did);
    return owner.did === operatorDid ? grants : grants.filter(grant => isCloudflareZoneAudience(grant.audience));
  }));
  return groups.flat();
}

export async function listGrantsForOperator(operatorDid: string): Promise<GrantCard[]> {
  const [authGrants, legacyMemberships, vaultKeyCards, accessBearers, appAuthorizations] = await Promise.all([
    ownedZoneGrants(operatorDid),
    listLegacyAgentMemberships(operatorDid),
    listVaultKeyCards(),
    listDelegateGrantBearersForPrincipal(operatorDid),
    listAppAuthorizationsForOwner(operatorDid),
  ]);

  const cards = [
    ...normalizeAuthGrants(authGrants),
    ...normalizeLegacyMemberships(legacyMemberships),
    ...normalizeVaultDelegationGrants(vaultKeyCards),
    ...normalizeAccessBearers(accessBearers),
    ...normalizeAppAuthorizations(appAuthorizations),
  ];

  return sortGrantsByActivity(cards);
}
