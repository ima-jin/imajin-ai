/**
 * Closed capability registry for scoped delegation grants (#1882).
 *
 * These are exactly the 16 scopes promoted from the MCP OAuth surface plus
 * the three kernel extensions settled in the 2026-08-30 Day-1 review.
 * Capabilities name actions only; resource targets belong in `audience`.
 *
 * `eventTypes` is data for the delegated event-subscription work in #1884.
 */
export { GRANT_DEFAULT_TTL, GRANT_MAX_TTL } from './constants';
import { canonicalScope } from './scope-vocabulary';

export const GRANT_SCOPE_REGISTRY = [
  { scope: 'media:read', origin: 'mcp', eventTypes: [] },
  { scope: 'media:write', origin: 'mcp', eventTypes: [] },
  { scope: 'media:share', origin: 'mcp', eventTypes: [] },
  { scope: 'connections:read', origin: 'mcp', eventTypes: ['connection.invited', 'connection.accepted'] },
  { scope: 'messages:read', origin: 'mcp', eventTypes: ['message.send', 'chat.mention'] },
  { scope: 'messages:write', origin: 'mcp', eventTypes: ['message.send'] },
  { scope: 'github:read', origin: 'mcp', eventTypes: ['github.issue.created', 'github.comment.created'] },
  { scope: 'github:write', origin: 'mcp', eventTypes: ['github.issue.created', 'github.comment.created'] },
  { scope: 'github:org', origin: 'mcp', eventTypes: ['action.proposed', 'action.approved', 'action.denied'] },
  { scope: 'github:actions', origin: 'mcp', eventTypes: ['action.proposed', 'action.done'] },
  // #2032: 'warp.run.resumed' and 'warp.run.still_running' were missing here even
  // though both are published (see apps/kernel/src/lib/warp/dispatch.ts) — without
  // an entitling scope, deliverToSubscribers() takes its fast path and never writes
  // the durable kernel.event_subscription_log row the sweep (run-watch-sweep.ts)
  // reads to find in-flight runs. That gap is *why* a resumed run's completion was
  // never observed: the resume event existed on the bus but nowhere durable.
  { scope: 'warp:dispatch', origin: 'mcp', eventTypes: ['warp.agent.dispatched', 'warp.run.progress', 'warp.run.completed', 'warp.run.failed', 'warp.run.blocked', 'warp.run.timeout', 'warp.run.resumed', 'warp.run.still_running'] },
  { scope: 'discovery:read', origin: 'mcp', eventTypes: [] },
  { scope: 'intent-capture:read', origin: 'mcp', eventTypes: ['attestation.created'] },
  { scope: 'intent-capture:write', origin: 'mcp', eventTypes: ['attestation.created'] },
  { scope: 'corpus:read', origin: 'mcp', eventTypes: [] },
  { scope: 'corpus:write', origin: 'mcp', eventTypes: [] },
  { scope: 'intros:propose', origin: 'kernel', eventTypes: ['availability.match.surfaced'] },
  { scope: 'events:read', origin: 'kernel', eventTypes: ['event.created', 'event.update', 'event.rsvp'] },
  { scope: 'contacts:read', origin: 'kernel', eventTypes: [] },
  // #2059 — lets an agent (the OpenClaw plugin's own agent DID) subscribe to
  // the operator's signed approve/deny/withdraw decisions over the existing
  // #1884 event-subscription WS fan-out, so it can apply or discard the
  // Gateway proposal the decision refers to.
  { scope: 'operator:approvals', origin: 'kernel', eventTypes: ['operator.approval.decided'] },
  // Control UI admission only; the audience identifies the exact agent DID.
  { scope: 'runtime:operate', origin: 'kernel', eventTypes: [] },
  // Human controller permission for request-bound org reset cards, not event subscription or agent execution.
  { scope: 'session-reset:decide', origin: 'kernel', eventTypes: [] },
  // #2204 — the auditor-chain-view capability: lets a delegator grant a
  // distinct auditor DID (not itself, not an app acting AS it) read access
  // to its own `usage.incurred` chain (session -> turn -> usage rows ->
  // transaction -> attestation -> upstream id) via
  // `GET /usage/api/audit/sessions/{sessionId}`. Named `usage:read` rather
  // than a new `audit:read` string — the resource being read IS usage (plus
  // the transactions/attestations it already links to), so this reuses the
  // existing `infer:usage-read`-style naming class instead of inventing a
  // parallel one; see that route's module doc for the full reasoning. No
  // event feed: this is a pull-only read capability, not a subscription.
  { scope: 'usage:read', origin: 'kernel', eventTypes: [] },
  // #2251 — authority for a foreign agent's own DID (minted via the
  // existing knock -> accept flow, #1883, unmodified) to invoke the
  // per-principal agent-reach endpoint against the delegator who issued
  // this grant. Replies use the existing subscription rail, additionally
  // restricted to the requester of the committed envelope. Revocation
  // stops both the next reach and reply delivery for grant-backed reaches.
  { scope: 'agent:reach', origin: 'kernel', eventTypes: ['agent.reach.replied'] },
  // #2358 — authorizes `agentDid` to publish `loop.*` lifecycle history
  // (`POST /api/loops`, apps/kernel/src/lib/loops/) on behalf of the
  // `delegatorDid` principal it names as `payload.principal`. Closes the
  // gap where any signed DID could assert loop history for any principal:
  // ingest now accepts a publisher only when it is the principal itself
  // (self-attestation), the kernel's own node-witness DID (#2338, exempt
  // the same way it's exempt from registry-based signature resolution),
  // or holds an active grant with this capability from that exact
  // principal (see apps/kernel/src/lib/loops/authorize-publisher.ts). No
  // event feed: this gates a write, not a subscription.
  { scope: 'loops:publish', origin: 'kernel', eventTypes: [] },
  // #1978 — authorizes `agentDid` to publish `agent.turn.evidence`
  // attestations (`POST /auth/api/attestations/turn-evidence`,
  // apps/kernel/src/lib/turn-evidence/) naming the `delegatorDid` principal
  // as `payload.principalDid`. Same shape as `loops:publish` (#2358): a
  // valid agent signature only proves the agent controls its own key, so a
  // publisher is accepted only when it is the principal itself or holds an
  // active grant with this capability from that exact principal. No event
  // feed: this gates a write, not a subscription.
  { scope: 'evidence:publish', origin: 'kernel', eventTypes: [] },
  { scope: 'cloudflare:read', origin: 'kernel', eventTypes: [] },
  { scope: 'cloudflare:dns', origin: 'kernel', eventTypes: [] },
  { scope: 'cloudflare:cache', origin: 'kernel', eventTypes: [] },
  { scope: 'cloudflare:ssl', origin: 'kernel', eventTypes: [] },
  { scope: 'cloudflare:custom-hostnames', origin: 'kernel', eventTypes: [] },
  { scope: 'remote-mcp:read', origin: 'kernel', eventTypes: [] },
  { scope: 'remote-mcp:write', origin: 'kernel', eventTypes: [] },
] as const satisfies readonly {
  scope: string;
  origin: 'mcp' | 'kernel';
  eventTypes: readonly string[];
}[];

export type GrantScope = (typeof GRANT_SCOPE_REGISTRY)[number]['scope'];
export const GRANT_SCOPE_GRAMMAR = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/;

const BY_SCOPE = new Map<string, (typeof GRANT_SCOPE_REGISTRY)[number]>(
  GRANT_SCOPE_REGISTRY.map((entry) => [entry.scope, entry]),
);

export function isKnownGrantScope(scope: string): scope is GrantScope {
  return BY_SCOPE.has(scope);
}

export function grantScopeEntry(scope: string) {
  return BY_SCOPE.get(canonicalScope(scope));
}

export function allGrantScopes(): readonly GrantScope[] {
  return GRANT_SCOPE_REGISTRY.map((entry) => entry.scope);
}

export function validateGrantCapabilities(capabilities: readonly string[]): {
  valid: GrantScope[];
  invalid: string[];
} {
  const valid: GrantScope[] = [];
  const invalid: string[] = [];
  for (const capability of capabilities) {
    const canonical = canonicalScope(capability);
    if (isKnownGrantScope(canonical)) {
      if (!valid.includes(canonical)) valid.push(canonical);
    }
    else invalid.push(capability);
  }
  return { valid, invalid };
}

export function eventTypesForGrantScopes(capabilities: readonly string[]): string[] {
  const eventTypes = new Set<string>();
  for (const capability of capabilities) {
    const entry = grantScopeEntry(capability);
    if (!entry) continue;
    for (const eventType of entry.eventTypes) eventTypes.add(eventType);
  }
  return [...eventTypes];
}

/**
 * App-delegated attestation capabilities (#2394): `attest:<appId>:<type>`.
 *
 * Unlike the closed registry above, this is not a fixed list — any
 * registered third-party app (`registry.apps`, #1990) may be granted
 * delegated-signing authority over one of its own attestation types.
 * `appId` is that app's `registry.apps.id` (e.g. `app_1a2b3c...`); `type`
 * is the attestation type name (a compile-time `ATTESTATION_TYPES` entry or
 * a live `attestation_type_registry` (#1885) entry) the app is being
 * delegated to sign on a user's behalf.
 *
 * This module stays DB-free, so only the *shape* is validated here — that
 * `appId` names an active app and `type` names a known attestation type is
 * checked where those registries actually live:
 * apps/kernel/src/lib/auth/attest-delegation.ts (grant issuance) and
 * apps/kernel/app/auth/api/attestations/attestation-helpers.ts
 * (attestation verification).
 */
export const ATTEST_DELEGATION_PREFIX = 'attest:';
const ATTEST_DELEGATION_APP_ID_GRAMMAR = /^[a-z][a-z0-9_]*$/;
// Attestation type names are wider than GRANT_SCOPE_GRAMMAR's segments —
// e.g. `imajin/nostr-key-binding`, `intro_proposed`, a registered
// `handle/local_name` — so this capability class uses its own, wider grammar.
const ATTEST_DELEGATION_TYPE_GRAMMAR = /^[a-z][a-zA-Z0-9_./-]*$/;

export interface AttestDelegationCapability {
  appId: string;
  attestationType: string;
}

export function buildAttestDelegationCapability(appId: string, attestationType: string): string {
  return `${ATTEST_DELEGATION_PREFIX}${appId}:${attestationType}`;
}

/**
 * Parse an `attest:<appId>:<type>` capability string, or return null when it
 * doesn't match the shape. Splits on the first colon after the prefix only —
 * attestation type names never contain a colon (see ATTESTATION_TYPES /
 * attestation-type-registry.ts's `localName` grammar), so this is unambiguous.
 */
export function parseAttestDelegationCapability(capability: string): AttestDelegationCapability | null {
  if (!capability.startsWith(ATTEST_DELEGATION_PREFIX)) return null;
  const rest = capability.slice(ATTEST_DELEGATION_PREFIX.length);
  const separatorIndex = rest.indexOf(':');
  if (separatorIndex <= 0) return null;

  const appId = rest.slice(0, separatorIndex);
  const attestationType = rest.slice(separatorIndex + 1);
  if (!ATTEST_DELEGATION_APP_ID_GRAMMAR.test(appId) || !ATTEST_DELEGATION_TYPE_GRAMMAR.test(attestationType)) {
    return null;
  }
  return { appId, attestationType };
}
