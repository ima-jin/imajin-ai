/**
 * Declarative scope vocabulary — the single source of truth (#1253).
 *
 * Before this module, adding one connector scope meant editing five hand-synced
 * lists: `SCOPES`, `MCP_SCOPES`, the connector's `*_SCOPE_DESCRIPTORS`, the
 * `CONNECTOR_REGISTRY` UI list, and the connector's `*ScopeReleaseClass()`
 * copy. Miss one and it still typechecks, still ships, and fails silently in
 * prod — which is exactly what happened to `messages:*` in #1393: the scope
 * existed server-side but never rendered a toggle, so nobody could grant it.
 *
 * Everything is now a projection of the table below:
 *   SCOPES / validateScopes()          → ./scopes.ts
 *   MCP_SCOPES (OAuth ceiling)         → apps/kernel/src/lib/mcp/oauth-config.ts
 *   *_SCOPE_DESCRIPTORS, VALID_*_SCOPES→ apps/kernel/src/lib/kernel/scope-projections.ts
 *   CONNECTOR_REGISTRY[].scopes (UI)   → apps/kernel/src/lib/kernel/connector-registry.ts
 *
 * Adding a scope is ONE edit: append an entry here.
 *
 * IMPORTANT: this module must stay dependency-free and client-safe (no imports
 * at all, no `node:` builtins, no DB). It is imported by client components via
 * the `@imajin/auth/scope-vocabulary` subpath so they never pull the
 * server-heavy `@imajin/auth` index into a browser bundle.
 *
 * Refs: #1253 (this) · #1196 (consent 2×2) · #1184 (grantable ≠ granted) ·
 *       #1393 (the prod miss this prevents) · #517 (same idea, attestation types)
 */

// ── Identity ──────────────────────────────────────────────────────────────────

/** Connectors that can own scopes. */
export type ConnectorId = 'mcp' | 'github' | 'discord' | 'gemini' | 'anthropic' | 'xai' | 'openai' | 'moonshot' | 'zai' | 'local' | 'openrouter' | 'gcp' | 'quickbooks' | 'warp' | 'stripe' | 'google' | 'typesafe' | 'tailscale';

/**
 * Capability surfaces that can *carry* a scope in an access token.
 *
 * Distinct from ownership: `github:read` is owned by the GitHub connector but
 * is legitimately carried by MCP tokens, so it is `connector: 'github'` with
 * `surfaces: ['mcp']`.
 */
export type CapabilitySurface = 'mcp';

/** Connector app DIDs — the only place these strings are declared. */
export const CONNECTOR_DIDS: Readonly<Record<ConnectorId, string>> = {
  tailscale: 'did:imajin:tailscale-connector',
  mcp: 'did:imajin:mcp-connector',
  github: 'did:imajin:github-connector',
  discord: 'did:imajin:discord-connector',
  gemini: 'did:imajin:gemini-connector',
  anthropic: 'did:imajin:anthropic-connector',
  xai: 'did:imajin:xai-connector',
  openai: 'did:imajin:openai-connector',
  moonshot: 'did:imajin:moonshot-connector',
  zai: 'did:imajin:zai-connector',
  local: 'did:imajin:local-connector',
  openrouter: 'did:imajin:openrouter-connector',
  gcp: 'did:imajin:gcp-connector',
  quickbooks: 'did:imajin:quickbooks-connector',
  warp: 'did:imajin:warp-connector',
  stripe: 'did:imajin:stripe-connector',
  google: 'did:imajin:google-connector',
  typesafe: 'did:imajin:typesafe-connector',
};

/** Channel label used in `auth.channel_links`. Currently always the id. */
export const CONNECTOR_CHANNELS: Readonly<Record<ConnectorId, string>> = {
  tailscale: 'tailscale',
  mcp: 'mcp',
  github: 'github',
  discord: 'discord',
  gemini: 'gemini',
  anthropic: 'anthropic',
  xai: 'xai',
  openai: 'openai',
  moonshot: 'moonshot',
  zai: 'zai',
  local: 'local',
  openrouter: 'openrouter',
  gcp: 'gcp',
  quickbooks: 'quickbooks',
  warp: 'warp',
  stripe: 'stripe',
  google: 'google',
  typesafe: 'typesafe',
};

// ── Release tiers (#1196 consent 2×2) ─────────────────────────────────────────

/**
 * Release tier, mirroring `FairReleaseTier` in `@imajin/fair`.
 *
 *   silent     — freely projectable; materialises on manifest publish
 *   on-consent — materialises only when a consent_grants row exists
 *   owner-only — never released to a third party; the owner must grant it
 *   never      — structural drop; can never materialise
 */
export type ScopeReleaseTier = 'silent' | 'on-consent' | 'owner-only' | 'never';

/**
 * Tiers usable as an explicit override. `silent` is excluded on purpose: an
 * override may only ever *tighten* what the 2×2 derives, never loosen it.
 */
export type ScopeReleaseOverride = Exclude<ScopeReleaseTier, 'silent'>;

/** The two axes of the #1196 2×2. */
export interface ScopeClassification {
  /** True when exercising the scope exposes data about people other than the owner. */
  disclosesOthers: boolean;
  /** True when the scope touches credential-grade or otherwise sensitive material. */
  sensitive: boolean;
}

// ── Entry shapes ──────────────────────────────────────────────────────────────

interface BaseScopeEntry {
  /** The scope string, e.g. `media:read`. Unique across the vocabulary. */
  scope: string;
  /**
   * Consent-screen label — what `SCOPES` maps to, shown at /auth/authorize
   * and /auth/apps. Written from the *user's* point of view.
   */
  label: string;
  /** Capability surfaces whose tokens may carry this scope. */
  surfaces?: readonly CapabilitySurface[];
  /**
   * True when a session-less service token (`app-service+jwt`, minted via
   * `POST /auth/api/apps/token/service` — no user, no attestation, no
   * consent event behind it) may carry this scope (#1803).
   *
   * Defaults to `false` — fail-closed, the same pattern as `credentialFree`
   * below. A scope nobody has explicitly signed off on as service-eligible is
   * assumed to require a human consent event, and must never reach a service
   * token even when the app's own `requestedScopes` lists it.
   *
   * This shipped with the fence empty (#1803): no scope was marked
   * `serviceEligible` while the per-lot `channel_links` gate did not exist yet.
   * catalyst-power/xprize#70 flips `supply:read` on now that it does — a
   * service token may carry the scope, but `handleLotGet` still requires an
   * active `channel_links` grant of `supply:read` from the lot's originating
   * supplier before it will return a lot, and every read writes an audit row.
   * `supply:write` stays ineligible.
   */
  serviceEligible?: boolean;
}

/**
 * A platform scope with no owning connector: granted to registered apps through
 * the OAuth consent screen, never through a connector scope-manifest.
 */
export interface PlatformScopeEntry extends BaseScopeEntry {
  connector: null;
}

/**
 * A connector-owned scope. Appears in that connector's signed scope-manifest,
 * in its POST validator, and as a toggle on its connector card.
 */
export interface ConnectorScopeEntry extends BaseScopeEntry {
  connector: ConnectorId;
  /** Manifest descriptor `verb`, e.g. `read` / `write` / `execute`. */
  verb: string;
  /** Manifest descriptor `surface`, e.g. `media` / `repos`. */
  surface: string;
  /**
   * Label written into the signed scope-manifest asset. Defaults to `label`.
   *
   * Kept separate because manifest bytes are signed: changing this text
   * rewrites every existing owner's manifest on their next publish.
   */
  manifestLabel?: string;
  /** Label on the connector card. Defaults to `manifestLabel ?? label`. */
  uiLabel?: string;
  /** The #1196 2×2 inputs. */
  classification: ScopeClassification;
  /**
   * Explicit tier that overrides the 2×2 derivation. Only ever used to
   * *tighten* — e.g. `media:write` is not disclosing and not sensitive (so the
   * 2×2 says `silent`) but we still demand explicit consent.
   */
  releaseOverride?: ScopeReleaseOverride;
  /**
   * True when exercising this scope consumes NO sealed credential (#1679).
   *
   * Independent of the 2×2, which says what releasing the scope discloses, not
   * what exercising it spends. `github:read` is `silent` and still needs the
   * owner's GitHub token; `discovery:read` is `silent` and needs nothing at all.
   *
   * The distinction is load-bearing on a connector that ingests a credential:
   * its card gates every toggle behind the credential step, so a credential-free
   * scope parked there is ungrantable until the owner seals a key they will
   * never use. That is exactly how #1679 stranded `discovery:read` on the Warp
   * card. Marking a scope here lets the card grant it on its own terms.
   *
   * Omit it (the default) for anything that reads or writes through a sealed
   * credential — fail-closed, so a forgotten flag costs a toggle, not a leak.
   */
  credentialFree?: boolean;
}

export type ScopeVocabularyEntry = PlatformScopeEntry | ConnectorScopeEntry;

// ── The four #1196 quadrants, named ────────────────────────────────────────
//
// Naming the quadrants means a reader sees the *meaning* of a classification
// rather than having to apply the 2×2 to a pair of booleans. The derived tier is
// noted on each; `deriveScopeReleaseTier` is what actually computes it.

/** Owner's own data, nothing sensitive → `silent`. */
const SELF_ONLY: ScopeClassification = { disclosesOthers: false, sensitive: false };
/** Exposes other people → `on-consent`. */
const TOUCHES_OTHERS: ScopeClassification = { disclosesOthers: true, sensitive: false };
/** Owner's own credential-grade material → `owner-only`. */
const SELF_SENSITIVE: ScopeClassification = { disclosesOthers: false, sensitive: true };
/** Both axes → `never`: a structural drop, hidden from the UI. */
const TOUCHES_OTHERS_SENSITIVE: ScopeClassification = { disclosesOthers: true, sensitive: true };

/** Carried by MCP access tokens (the capability ceiling, not a grant). */
const MCP_TOKENS: readonly CapabilitySurface[] = ['mcp'];

/**
 * Shared shape for the `*:infer` "brain" scopes (Gemini, Anthropic, xAI,
 * OpenAI, Moonshot, …): each lets a DID seal one inference provider's own API
 * key, spent on every call and never released to a third party → SELF_SENSITIVE
 * → owner-only under the #1196 2×2. Every one of these entries used to be a
 * hand-copied object literal differing only in the connector id, surface, and
 * label — structurally identical enough that SonarCloud's duplication
 * detector flagged the copies (#1930). Extracting the shape once here is the
 * `SCOPE_VOCABULARY` counterpart to `brainConnectorEntry()` in
 * connector-registry.ts: the Nth brain becomes one call, not another entry
 * for CPD to match against the last four.
 *
 * `C extends ConnectorId` keeps `scope` a template-literal type (`` `${C}:infer` ``)
 * rather than widening to `string`, so `Scope` (derived from
 * `SCOPE_VOCABULARY[number]['scope']`) still carries each exact scope string.
 */
function brainInferScope<C extends ConnectorId>(
  connector: C,
  surface: string,
  label: string,
): { scope: `${C}:infer`; connector: C; verb: 'infer'; surface: string; classification: ScopeClassification; label: string } {
  return { scope: `${connector}:infer`, connector, verb: 'infer', surface, classification: SELF_SENSITIVE, label };
}

/**
 * Shared shape for the `*:billing` scopes (#1076 Stage 1): a provider's ADMIN
 * or org-billing API key, distinct from its `*:infer` inference key, sealed
 * so the daily ingestion job can pull the counterparty's own usage/cost
 * statement into `usage.billed` for reconciliation against `usage.incurred`.
 * Never released to a third party — same SELF_SENSITIVE → owner-only
 * quadrant as `brainInferScope`, and the same duplication-avoidance reason
 * for extracting the shape once rather than hand-copying it per provider.
 */
function connectorBillingScope<C extends ConnectorId>(
  connector: C,
  surface: string,
  label: string,
): { scope: `${C}:billing`; connector: C; verb: 'billing'; surface: string; classification: ScopeClassification; label: string } {
  return { scope: `${connector}:billing`, connector, verb: 'billing', surface, classification: SELF_SENSITIVE, label };
}

// ── The vocabulary ────────────────────────────────────────────────────────

/**
 * THE source of truth — one row per scope.
 *
 * Order matters: it determines consent-screen ordering, `scopes_supported` in
 * the OAuth discovery docs, and connector-card toggle order. Append rather than
 * reorder unless you mean to change those.
 *
 * Rows are deliberately dense so the table reads as a table. Connector rows put
 * machine-readable facts on the first line and human-facing prose on the second:
 *   line 1 — scope, owning connector, manifest verb/surface, classification, surfaces
 *   line 2 — consent label, and the manifest/UI labels where they differ
 */
export const SCOPE_VOCABULARY = [
  // ── Platform scopes — no owning connector, granted via the OAuth consent screen
  { scope: 'profile:read', connector: null, label: 'Read your profile information' },
  // Personal email is never self-granted via serviceEligible/requestedScopes.
  // Service callers require live operator approval AND a per-person relationship.
  { scope: 'profile:email:read', connector: null, label: 'Read contact email for people related to this app' },
  { scope: 'profile:contact:backfill', connector: null, label: 'Fill missing contact email for people related to this app' },
  { scope: 'identity:read', connector: null, label: 'Read your identity and DID' },
  { scope: 'identity:write', connector: null, label: 'Resolve or mint soft identities on your behalf (registry get-or-create)' },
  // Operator approval AND resource-owner authority are checked live; never self-granted.
  { scope: 'onboard:send', connector: null, label: 'Ask the node to email onboarding links for your app-owned orders' },
  { scope: 'connectors:read-status', connector: null, label: 'Read your connector connection status' },
  // App services also need live member consent and operator approval on every call.
  { scope: 'connectors:mcp:read', connector: null, label: 'Read collections, saved requests and environments through your personal external MCP connection' },
  // Service use requires live operator approval AND the member's per-app consent.
  { scope: 'connectors:upstream:read', connector: null, label: 'Read declared upstream APIs using your kernel-held personal connection' },
  { scope: 'connectors:upstream:write', connector: null, label: 'Mutate declared upstream APIs using your kernel-held personal connection' },
  // #1799: powers the per-connector usage rollup (attestations + signed connector
  // actions, scoped to the connector's registered scope(s)) — distinct from
  // connectors:read-status, which only ever answers connected/not-connected.
  { scope: 'connectors:read-telemetry', connector: null, label: 'Read your connector usage telemetry' },
  // #1677: telemetry ingestion pattern — a registered app (Delegated App
  // Sessions, #244) reports structured usage events from an external tool,
  // attributed to the delegating DID via the app's own consent grant.
  // Platform scopes (no owning connector) rather than a `CONNECTOR_REGISTRY`
  // entry: attribution is anchored to the app's delegated-app grant, not a
  // per-DID sealed credential, so there is no card/credential step to model —
  // the same shape `connections:write` already uses for POST
  // /connections/api/invites. `telemetry:write` gates the ingestion endpoint;
  // `telemetry:read` gates the caller's own usage projection on the same route.
  { scope: 'telemetry:write', connector: null, label: 'Report structured usage telemetry on your behalf' },
  { scope: 'telemetry:read', connector: null, label: 'Read your usage telemetry' },

  // ── MCP / Claude connector
  { scope: 'media:read', connector: 'mcp', verb: 'read', surface: 'media', classification: SELF_ONLY, surfaces: MCP_TOKENS,
    label: 'Read your media library (files, folders, and metadata)', manifestLabel: 'Read your media assets' },
  // Tightened: writing on someone's behalf always warrants explicit consent.
  { scope: 'media:write', connector: 'mcp', verb: 'write', surface: 'media', classification: SELF_ONLY, surfaces: MCP_TOKENS, releaseOverride: 'on-consent',
    label: 'Create and upload media on your behalf', manifestLabel: 'Create and update your media assets' },
  // Crosses the sovereignty boundary — distinct from media:write.
  { scope: 'media:share', connector: 'mcp', verb: 'write', surface: 'media-access', classification: TOUCHES_OTHERS, surfaces: MCP_TOKENS,
    label: 'Share your media with other people', manifestLabel: "Grant or revoke other people's access to your assets" },

  { scope: 'wallet:read', connector: null, label: 'View your wallet balance and transaction history' },
  { scope: 'wallet:write', connector: null, label: 'Create payments and transfers on your behalf' },
  // #2642: gates POST /pay/api/settle's registered-app path — an app settles a payment
  // it created (and bound to its own DID at checkout) with its own app-service token.
  // Deliberately NOT serviceEligible: it moves money, so no app gets it from its own
  // `requestedScopes`. The operator approves it per app through the countersigned
  // `apps:service-scopes` card (#2711), and the kernel re-checks that approval live on
  // every settle. Same `<domain>:<verb>` grammar as the scopes around it.
  { scope: 'pay:settle', connector: null, label: 'Settle payments this app created on its own behalf' },
  // #2540: read only app-bound checkout payments; live operator approval required.
  { scope: 'pay:read', connector: null, label: 'Read checkout payment IDs and safe order metadata belonging to this app' },
  // Money-moving scopes are operator-approved only, never self-request serviceEligible.
  { scope: 'pay:refund', connector: null, label: 'Refund payments this app created on its own behalf' },
  { scope: 'pay:charge-pledges', connector: null, label: 'Charge pledges this app created on its own behalf' },
  // Operator-approved only: a registered app may save/verify a pledge card on
  // the seller's sealed BYO account. Never self-granted via requestedScopes.
  { scope: 'pay:setup-intent', connector: null, label: 'Create and verify pledge payment methods bound to this app' },
  // #2798: available to service tokens only through per-app operator approval
  // (#2711), never self-granted through requestedScopes alone.
  { scope: 'notify:send', connector: null, label: 'Send notifications as this registered app' },
  { scope: 'notify:broadcast', connector: null, label: 'Broadcast notifications as this registered app' },
  { scope: 'notify:interest', connector: null, label: 'Record interest signals as this registered app' },

  { scope: 'connections:read', connector: 'mcp', verb: 'read', surface: 'connections', classification: SELF_ONLY, surfaces: MCP_TOKENS,
    label: 'View your connections and member lists of all pods you own (including other people)',
    manifestLabel: 'Read your trust-graph connections and member lists of all pods you own (including other people)' },
  // Platform scope (#1793): consumed directly via requireAppAuth() on
  // POST /connections/api/invites, the same way wallet:write gates
  // POST /pay/api/checkout — not an MCP tool surface, so no owning connector.
  { scope: 'connections:write', connector: null, label: 'Create invites on your behalf' },

  // Platform scope (#1823): same shape as connections:write — a registered
  // app creates conversations / sends messages on the delegating user's
  // behalf (e.g. a counterparty delivery notification), not through an MCP
  // tool surface, so no owning connector. Distinct from the MCP-owned
  // `messages:write` below, which gates the MCP send-message tool.
  { scope: 'chat:write', connector: null, label: 'Create conversations and send messages on your behalf' },

  { scope: 'events:read', connector: null, label: 'View events you attend or have created' },
  { scope: 'events:write', connector: null, label: 'Create and manage events on your behalf' },
  // #1803 shipped this ineligible; catalyst-power/xprize#70 flips it on now that
  // the per-lot gate is live: even service-eligible, every app-token lot read
  // still requires an active channel_links grant of supply:read from the lot's
  // originating supplier (`handleLotGet` in apps/kernel/src/lib/supply.ts), and
  // every read writes a DID-attributed audit row. supply:write stays ineligible.
  { scope: 'supply:read', connector: null, label: 'View your supply-chain lots and their stage history', serviceEligible: true },
  { scope: 'supply:write', connector: null, label: 'Record supply-chain stages (declare, collect, process, list) on your behalf' },

  { scope: 'messages:read', connector: 'mcp', verb: 'read', surface: 'messages', classification: SELF_ONLY, surfaces: MCP_TOKENS,
    label: 'Read messages in your conversations', manifestLabel: 'List your conversations and read their messages' },
  // Tightened: sends onBehalfOf the human.
  { scope: 'messages:write', connector: 'mcp', verb: 'write', surface: 'messages', classification: SELF_ONLY, surfaces: MCP_TOKENS, releaseOverride: 'on-consent',
    label: 'Send messages on your behalf', manifestLabel: 'Send messages in your conversations on your behalf' },

  { scope: 'attestations:read', connector: null, label: 'View your attestations and reputation' },
  // #2764: also gates POST /auth/api/attestations for an app's own `app-service+jwt`
  // (#2747) — an app issues attestations as its app DID only with this scope.
  // Deliberately NOT serviceEligible: no app gets it from its own `requestedScopes`;
  // the operator approves it per app through the countersigned `apps:service-scopes`
  // card (#2711). The delegated paths (user session, session-app+jwt) are not gated by it.
  { scope: 'attestations:write', connector: null, label: 'Issue attestations on your behalf' },
  { scope: 'availability:read', connector: null, label: 'View your availability and coordination intents' },
  { scope: 'availability:write', connector: null, label: 'Set and cancel availability intents on your behalf' },
  { scope: 'infer:provide', connector: null, label: 'Provide app-owned inference credentials for delegated inference' },
  // #1925: gates POST /infer/v1/chat/completions, the OpenAI-compatible
  // completions passthrough. Distinct from `infer:provide` (which lets an app
  // supply its OWN credential for delegated inference): this scope lets an
  // app call the passthrough onBehalfOf a principal whose sealed connector
  // card (BRAIN_CONNECTORS) supplies the model. Platform scope — the
  // passthrough is a kernel route, not a connector card, so there is no
  // owning connector to gate a manifest toggle on.
  { scope: 'infer:completions', connector: null, label: 'Use the completions passthrough for inference on your behalf' },
  // #1923: gates the per-connector spend burn-down dashboard read
  // (`GET /connections/api/connectors/:id/spend`) — distinct from
  // `connectors:read-telemetry` (attestation/signed-action counts), since
  // this reads token/cost figures out of `inference.usage` instead.
  { scope: 'infer:usage-read', connector: null, label: 'Read your inference spend and usage burn-down' },

  // #1151: gates POST /usage/api/incurred, the emitter-registry ingest door
  // external adapters (Claude Code, Warp, ...) use to write into the shared
  // usage.incurred stream (#1147). Platform scope — ingestion is a kernel
  // route, not a connector card. serviceEligible: true because the reference
  // Claude Code adapter authenticates as itself via an app-service token
  // (docs/guide/service-credentials.md), with no delegating human session in
  // the loop when it tails a local log unattended.
  { scope: 'usage:emit', connector: null, label: 'Emit usage/spend records on behalf of a registered emitter', serviceEligible: true },
  // #1151: gates GET/PUT /usage/api/emitters, the emitter registry itself.
  // Owner-only by construction — the route only ever lets a caller list or
  // upsert rows whose issuer_did equals their own effective DID — so there is
  // no classification axis to derive a release tier from (same shape as
  // infer:usage-read: platform scope, nothing released to a third party).
  { scope: 'usage:emitters-manage', connector: null, label: 'Register and manage your usage emitters' },

  // ── QuickBooks connector — invoices are sent to customers, hence write touches others
  { scope: 'quickbooks:read', connector: 'quickbooks', verb: 'read', surface: 'invoices', classification: SELF_ONLY,
    label: 'Read your QuickBooks invoices as supply-chain settlement signals', manifestLabel: 'Read your QuickBooks invoices' },
  { scope: 'quickbooks:write', connector: 'quickbooks', verb: 'write', surface: 'invoices', classification: TOUCHES_OTHERS,
    label: 'Create QuickBooks invoices on your behalf (supply-chain settlement)', manifestLabel: 'Create QuickBooks invoices' },

  // ── GitHub connector
  { scope: 'github:read', connector: 'github', verb: 'read', surface: 'repos', classification: SELF_ONLY, surfaces: MCP_TOKENS,
    label: 'Read your repos, issues and PRs on GitHub', manifestLabel: 'Read your own repos, issues and PRs', uiLabel: 'Read your repos, issues and PRs' },
  { scope: 'github:write', connector: 'github', verb: 'write', surface: 'issues', classification: SELF_ONLY, surfaces: MCP_TOKENS, releaseOverride: 'on-consent',
    label: 'Open and comment on issues & PRs on your GitHub repos', manifestLabel: 'Open and comment on issues & PRs on your repos', uiLabel: 'Create issues and comments on your repos' },
  { scope: 'github:org', connector: 'github', verb: 'write', surface: 'org', classification: TOUCHES_OTHERS, surfaces: MCP_TOKENS,
    label: 'Act on repos owned by an org or other people on GitHub', manifestLabel: 'Act on repos owned by an org or other people' },
  { scope: 'github:actions', connector: 'github', verb: 'execute', surface: 'actions', classification: TOUCHES_OTHERS_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Trigger GitHub Actions / deploy / spend CI minutes', manifestLabel: 'Trigger Actions / deploy / spend CI minutes' },

  // ── Discord connector — both scopes act on shared channels, so both touch others
  { scope: 'discord:post', connector: 'discord', verb: 'post', surface: 'channels', classification: TOUCHES_OTHERS,
    label: 'Post messages to Discord channels on your behalf', manifestLabel: 'Post messages to Discord channels' },
  { scope: 'discord:read', connector: 'discord', verb: 'read', surface: 'channels', classification: TOUCHES_OTHERS,
    label: 'Read messages from Discord channels on your behalf', manifestLabel: 'Read messages from Discord channels' },

  // ── Brain connectors — sealed inference-provider API keys, one call each
  // via `brainInferScope` (see its doc comment). Order is the ONLY thing that
  // still needs stating per entry: Gemini (#1432) was first and is why
  // gemini:infer predates the #1253 vocabulary; Anthropic (#1621) is second;
  // xAI (#1924) is third — the net-new provider the #1922 passthrough is
  // validated on first (Grok → OpenAI → Gemini, Anthropic last); OpenAI
  // (#1927) is fourth, and the reference dialect for the OpenAI-compatible
  // passthrough (#1925); Moonshot AI/Kimi (#1930) is fifth, OpenAI-compatible
  // and pointed at api.moonshot.ai — Kimi is OpenClaw's live coding-agent
  // workhorse today, the connector this recurring spend moves onto a sealed
  // credential first; Z.ai/GLM (#1931) is sixth, capability-completion with
  // no current spend (lowest priority of the provider entries); OpenRouter
  // (#2188) is eighth (after `local`, #1957) — a router rather than a single
  // provider, so one sealed key gives passthrough reach into every model it
  // fronts, including the #2187 Jev spike's target model.
  brainInferScope('gemini', 'gemini-api', 'Use your Gemini API key for inference'),
  brainInferScope('anthropic', 'anthropic-api', 'Use your Anthropic API key for inference'),
  brainInferScope('xai', 'xai-api', 'Use your xAI API key for inference'),
  brainInferScope('openai', 'openai-api', 'Use your OpenAI API key for inference'),
  brainInferScope('moonshot', 'moonshot-api', 'Use your Moonshot API key for inference'),
  brainInferScope('zai', 'zai-api', 'Use your Z.ai API key for inference'),
  // #1957. Appended rather than slotted in, same reasoning as every other
  // brain connector above: this table's order IS resolution priority.
  // Unlike its siblings, `local` needs no sealed key at all (an optional
  // bearer token) — the classification is unchanged (SELF_SENSITIVE →
  // owner-only) because the owner-configured `baseUrl` is itself the
  // resource being spent and must never be released to a third party,
  // whether or not a bearer token backs it.
  brainInferScope('local', 'local-api', 'Use your local inference endpoint for inference'),
  // #2188. Appended rather than slotted in, same reasoning as every other
  // brain connector above. OpenRouter's own sealed key is spent on every
  // call and never released to a third party, same SELF_SENSITIVE →
  // owner-only quadrant as every other `*:infer` scope.
  brainInferScope('openrouter', 'openrouter-api', 'Use your OpenRouter API key for inference'),

  // ── Provider billing/admin keys (#1076 Stage 1) — distinct from the
  // `*:infer` key above: this is the ADMIN/org-billing credential the daily
  // reconciliation job uses to pull the provider's own usage/cost statement
  // into `usage.billed`. Anthropic and OpenAI only for Stage 1; the
  // remaining brain connectors are left for a later pass.
  connectorBillingScope('anthropic', 'anthropic-billing-api', 'Use your Anthropic Admin API key for usage/cost reconciliation'),
  connectorBillingScope('openai', 'openai-billing-api', 'Use your OpenAI org admin API key for usage/cost reconciliation'),

  // ── Google Cloud connector (#1317) — a sealed service-account key, not an
  // inference-only brain. The key is the owner's own credential and is consumed
  // server-side on every call, never handed to a third party → SELF_SENSITIVE →
  // owner-only, same quadrant as gemini:infer.
  //
  // These are the only three scopes Stage 1 opens, deliberately: a service
  // account key is broad, so the grant that unseals it must not be. Each names
  // one GCP surface (`iam`, `vertex`, `project`) in the verb, which is why these
  // scope strings carry a third segment where every other connector's carry two.
  { scope: 'gcp:iam:read', connector: 'gcp', verb: 'iam:read', surface: 'gcp-api', classification: SELF_SENSITIVE,
    label: 'Read IAM policies and service accounts' },
  { scope: 'gcp:vertex:invoke', connector: 'gcp', verb: 'vertex:invoke', surface: 'gcp-api', classification: SELF_SENSITIVE,
    label: 'Invoke Vertex AI / Gemini models' },
  { scope: 'gcp:project:read', connector: 'gcp', verb: 'project:read', surface: 'gcp-api', classification: SELF_SENSITIVE,
    label: 'Read GCP project metadata' },

  // ── Warp connector (#1428) — per-DID Warp Cloud Agent key.
  // Consumes the owner's own sealed Agent key to spawn cloud agents under their
  // service-account identity → SELF_SENSITIVE → owner-only. Carried by MCP
  // tokens so a `{username}-jin` speaking MCP can dispatch (Wire B), which is
  // the whole point: the credential individuates the dispatch.
  { scope: 'warp:dispatch', connector: 'warp', verb: 'dispatch', surface: 'cloud-agents', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Dispatch Warp cloud agents using your sealed Warp Agent key', manifestLabel: 'Dispatch Warp cloud agents under your own credential' },

  // ── Stripe connector (#1785) — BYO restricted-key, Connect deliberately
  // bypassed. The owner's own sealed restricted key self-provisions a webhook
  // endpoint and is consumed to verify and republish their own Stripe events
  // onto the bus. Never released to a third party → SELF_SENSITIVE →
  // owner-only, same quadrant as gemini:infer / warp:dispatch.
  { scope: 'stripe:events', connector: 'stripe', verb: 'events', surface: 'payments', classification: SELF_SENSITIVE,
    label: 'Publish your Stripe payment events (payments, invoices, payouts) to your reactor chains',
    manifestLabel: 'Publish your own Stripe payment events onto the bus' },

  // ── Google Workspace connector (#2144) — Gmail/Calendar/Drive/Meet via
  // OAuth2 authorization-code with offline access. One consent screen issues
  // one sealed refresh token that every google:* scope below gates use of;
  // the token is consumed server-side on every call and never released to a
  // third party → SELF_SENSITIVE → owner-only, same quadrant as gcp:* /
  // warp:dispatch. `surfaces: MCP_TOKENS` because google_* tools ride MCP
  // access tokens the same way github:* does.
  //
  // v1 (Artifact day one) began with six scopes. #2894 adds incremental
  // Search Console and operator-gated Business Profile reads. v2 — deliberately
  // NOT declared here yet — adds `google:contacts:read` (claimable-stub
  // candidates), `google:admin:reports` (Admin audit-log ingestion +
  // proactive revocation propagation), and `google:sheets:write` (only if a
  // consumer needs it). See #2144 for the split.
  { scope: 'google:gmail:read', connector: 'google', verb: 'gmail:read', surface: 'google-api', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Read your Gmail threads, labels, and search results' },
  { scope: 'google:gmail:send', connector: 'google', verb: 'gmail:send', surface: 'google-api', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Send and draft Gmail messages on your behalf' },
  { scope: 'google:calendar:read', connector: 'google', verb: 'calendar:read', surface: 'google-api', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Read your Google Calendar events and free/busy' },
  { scope: 'google:calendar:write', connector: 'google', verb: 'calendar:write', surface: 'google-api', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Create and update Google Calendar events (with Meet links) on your behalf' },
  { scope: 'google:drive:read', connector: 'google', verb: 'drive:read', surface: 'google-api', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Read your Google Drive file metadata and content' },
  { scope: 'google:meet:records', connector: 'google', verb: 'meet:records', surface: 'google-api', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Read your Google Meet conference records, recordings, and transcripts' },
  { scope: 'google:search-console:read', connector: 'google', verb: 'search-console:read', surface: 'google-api', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Read your Google Search Console sites, search analytics, and URL inspections' },
  { scope: 'google:business-profile:read', connector: 'google', verb: 'business-profile:read', surface: 'google-api', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Read your Google Business Profile locations and reviews' },

  // ── TypeSafe.ai (Jev) connector (#2197) — a SERVICE connector, not an
  // inference connector: the sealed key buys the `/v1/systemone` calibrated
  // decision primitive (a typed answer with a probability distribution
  // attached), not a chat brain — so it is declared here with its own scope
  // family (`typesafe:decide`), NOT folded into the `brainInferScope` /
  // `*:infer` cluster above, and it is never added to `BRAIN_CONNECTORS` or
  // reachable via `/infer/*`. Same shape as `quickbooks:read` — the owner's
  // own sealed key, consumed server-side on every call, never released to a
  // third party → SELF_ONLY → silent under the #1196 2×2 (mirroring
  // QuickBooks' read scope exactly, per the issue's design revision).
  { scope: 'typesafe:decide', connector: 'typesafe', verb: 'decide', surface: 'systemone', classification: SELF_ONLY,
    label: 'Use your TypeSafe.ai API key to run calibrated decisions (probability-scored answers)' },

  // ── Discovery (#1636, re-homed onto `mcp` by #1679)
  //
  // Read-only self-description of the node: the OpenAPI specs it serves, the
  // scope vocabulary itself, and the caller's OWN connector grant state. An
  // agent that can read these starts from what the system actually exposes
  // instead of grepping source and guessing, which is where the stale
  // assumptions — and the failed PRs — come from.
  //
  // SELF_ONLY → `silent`: every byte is either already public (the specs) or the
  // owner's own connector state, and nothing here is credential-grade. Reads
  // only; there is no write counterpart, by design (writes go through git/PR).
  //
  // #1636 put it on the Warp connector because a dispatched cloud agent was the
  // caller that needed it. That coupled a credential-free scope to a
  // credential-ingesting card: the Warp card only publishes a manifest once the
  // owner seals an Agent key, so a `silent` scope that needs no key at all could
  // not materialise without one. #1679 moves it to the native `mcp` connector —
  // which has no credential step — and marks it `credentialFree` so the coupling
  // cannot silently come back. Ownership moved; the read surface did not: it is
  // still reached over MCP, by the same MCP tools, under the same scope string.
  { scope: 'discovery:read', connector: 'mcp', verb: 'read', surface: 'discovery', classification: SELF_ONLY, surfaces: MCP_TOKENS, credentialFree: true,
    label: 'Read Imajin API specs, the scope vocabulary, and your connector status',
    manifestLabel: 'Read the node API specs, scope vocabulary, and your connector status',
    uiLabel: 'Read API specs, scope vocabulary, and your connector status' },

  // ── MCP inference capture (#1298, #3321) — distinct from infer:* passthrough
  //
  // The inference MCP tools used to gate on `media:write` / `media:read`, so any
  // agent that could upload a file could also run the intention-inference
  // pipeline and have a supply attestation signed on the owner's behalf. These
  // are MCP-surface scopes, not provider scopes: `gemini:infer` /
  // `anthropic:infer` stay where they are, since those name whose API key gets
  // spent, not who may drive the pipeline.
  //
  // Appended rather than slotted into the MCP block above so the externally
  // visible `scopes_supported` ordering only grows at the tail.
  { scope: 'intent-capture:read', connector: 'mcp', verb: 'read', surface: 'inference', classification: SELF_ONLY, surfaces: MCP_TOKENS,
    label: 'Read intent-capture session results', manifestLabel: 'Read intent-capture session status and attestations' },
  // Signs attestations on the owner's behalf — same quadrant as `gemini:infer`
  // (SELF_SENSITIVE), so the 2×2 derives `owner-only` and publishing it writes a
  // consent row. Deliberately stricter than `media:write`'s on-consent override.
  { scope: 'intent-capture:write', connector: 'mcp', verb: 'write', surface: 'inference', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Capture intent and sign attestations', manifestLabel: 'Run intent capture and sign attestations on your behalf' },

  // ── Corpus proxy tools (#1730)
  //
  // The kernel MCP surface auth-gates these scopes, then proxies to the
  // out-of-process corpus engine. The corpus stores and searches only the
  // owner's own indexed threads for the effective DID; it consumes no sealed
  // external credential, so it is owned by the native MCP connector.
  { scope: 'corpus:read', connector: 'mcp', verb: 'read', surface: 'corpus', classification: SELF_ONLY, surfaces: MCP_TOKENS, credentialFree: true,
    label: 'Read and search the corpus', manifestLabel: 'Read and search your corpus' },
  { scope: 'corpus:write', connector: 'mcp', verb: 'write', surface: 'corpus', classification: SELF_ONLY, surfaces: MCP_TOKENS, releaseOverride: 'on-consent', credentialFree: true,
    label: 'Load and sync corpus sources', manifestLabel: 'Load and sync your corpus sources' },

  // ── Loop registry reads (#2295 rail, #2297 MCP tools)
  //
  // `loops_list` / `loops_get` are thin per-principal readers over the
  // `kernel.loops` projection (`GET /api/loops` serves the same query) — an
  // orchestrating agent's own runs/blockers/finished-since-T view. Every
  // query is unconditionally scoped to `ctx.did`; there is no cross-DID
  // surface here to grant separately — same shape as `corpus:read` — and no
  // sealed external credential is spent, so it is `credentialFree` too.
  { scope: 'loops:read', connector: 'mcp', verb: 'read', surface: 'loops', classification: SELF_ONLY, surfaces: MCP_TOKENS, credentialFree: true,
    label: 'Read your loop registry (running, blocked, and recently finished orchestration loops)',
    manifestLabel: 'Read your loop registry' },

  // ── Sprint cycle trigger (#2316) — `cycle_run` / `cycle_status`.
  //
  // `cycle_run` registers a `cycle` loop (#2314's `kind: 'cycle'` on the same
  // #2295 rail `loops:read` covers) on the caller's own behalf and previews
  // or drives its five fixed phases (merge-sweep, raise, provision, review,
  // report); `cycle_status` reads it back. One scope gates both, same shape
  // as `warp:dispatch` covering warp_dispatch_agent + every warp_get_*/
  // warp_list_runs read tool — there is no cross-DID surface here to grant
  // separately, since every cycle is unconditionally scoped to `ctx.did`.
  //
  // SELF_SENSITIVE → owner-only (not `loops:read`'s SELF_ONLY): starting a
  // cycle is a WRITE that stands up a whole automation loop tied to the
  // caller's own authority, even though today's phase runner is a stub
  // (#2316 is the MCP tool surface only — see apps/kernel/src/lib/mcp/
  // tools/cycle.ts). `credentialFree` because this scope itself unseals no
  // external credential: it only writes `loop.*` rail events and
  // `decision:card` approvals rows, both native to the kernel. Any sealed
  // credential a future phase-runner spends (e.g. `warp:dispatch` to
  // provision, `github:write` to merge) is that action's OWN scope, checked
  // per-action when that engine is built — this scope never widens what the
  // caller may do, per #2316's own "authority evaluation lives in the card"
  // constraint.
  { scope: 'cycle:run', connector: 'mcp', verb: 'run', surface: 'cycle', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS, credentialFree: true,
    label: 'Run and observe your own sprint cycle (merge-sweep, hot-issue-raise, brief+provision, review-rounds, report)',
    manifestLabel: 'Trigger and read your own sprint cycle loop' },

  // ── Generic consent-request primitive (#1817) — platform scope, no owning
  // connector. Generalizes the inference confirm gate (#1782/#1784/#1791) for
  // any app-authed requester: gates raising a consent.requested bus event that
  // renders as a confirm card on /jin for an explicit approver DID. Holding
  // this scope only authorizes RAISING a request — the approver's own signed
  // decision (approval.decision) is the sole path to an approve/reject outcome;
  // there is deliberately no auto-approval or standing-approval policy here.
  { scope: 'consent:write', connector: null, label: 'Raise consent requests for another identity to approve on your behalf' },
  // #2905: the cascade sees private-app repository lineage, so this is NOT
  // serviceEligible. Grant via the countersigned apps:service-scopes card.
  { scope: 'registry:template-read', connector: null, label: 'Discover registered apps and join readiness for template update cascades' },
  // App-token scope is only a transport fence. The connector independently
  // checks the verified zone owner's live zone-DID delegation on every call.
  // No serviceEligible flag: requests alone cannot mint these service scopes.
  { scope: 'cloudflare:read', connector: null, label: 'Read Cloudflare zones delegated to this app DID' },
  { scope: 'cloudflare:dns', connector: null, label: 'Edit DNS and proxy records in delegated Cloudflare zones' },
  { scope: 'cloudflare:cache', connector: null, label: 'Propose cache rules for delegated Cloudflare zones' },
  { scope: 'cloudflare:ssl', connector: null, label: 'Read SSL mode in delegated Cloudflare zones' },
  { scope: 'cloudflare:custom-hostnames', connector: null, label: 'Manage custom hostnames in delegated Cloudflare zones' },
  connectorBillingScope('warp', 'warp-billing-api', 'Use your Warp enterprise admin key for credit reconciliation'),
  connectorBillingScope('moonshot', 'moonshot-billing-api', 'Use your Kimi Admin API key for billed usage reconciliation'),
  { scope: 'tailscale:read', connector: 'tailscale', verb: 'read', surface: 'tailnet-inventory', classification: SELF_SENSITIVE, surfaces: MCP_TOKENS,
    label: 'Sync and read only your explicitly opted-in tagged Tailscale devices' },
] as const satisfies readonly ScopeVocabularyEntry[];

/** Every scope string in the vocabulary, as a literal union. */
export type Scope = (typeof SCOPE_VOCABULARY)[number]['scope'];

/** Browser-safe scope labels; the server root re-exports this same projection. */
export const SCOPES: Readonly<Record<Scope, string>> = Object.fromEntries(
  SCOPE_VOCABULARY.map((entry) => [entry.scope, entry.label]),
) as Record<Scope, string>;

/** Widened view for runtime iteration and narrowing. */
const ENTRIES: readonly ScopeVocabularyEntry[] = SCOPE_VOCABULARY;

// ── Derivation ────────────────────────────────────────────────────────────────

/** True for entries owned by a connector (narrows the union). */
export function isConnectorScope(entry: ScopeVocabularyEntry): entry is ConnectorScopeEntry {
  return entry.connector !== null;
}

/**
 * Resolve a scope's release tier from the #1196 2×2, honouring an explicit
 * override. Semantics match `deriveReleaseTier` in `@imajin/fair`; a
 * conformance test pins the two together across all four quadrants.
 */
export function deriveScopeReleaseTier(entry: ConnectorScopeEntry): ScopeReleaseTier {
  if (entry.releaseOverride) return entry.releaseOverride;
  const { disclosesOthers, sensitive } = entry.classification;
  if (!disclosesOthers && !sensitive) return 'silent';
  if (disclosesOthers && !sensitive) return 'on-consent';
  if (!disclosesOthers && sensitive) return 'owner-only';
  return 'never';
}

/**
 * The `viewer` recorded in the manifest release block, or undefined.
 *
 * Derived rather than declared: a viewer is meaningful exactly when the scope
 * is released to the connector under a consent barrier. `silent` scopes need no
 * named viewer, and `never` scopes are never released to anyone.
 */
export function viewerForScope(entry: ConnectorScopeEntry): string | undefined {
  const tier = deriveScopeReleaseTier(entry);
  if (tier === 'on-consent' || tier === 'owner-only') return CONNECTOR_DIDS[entry.connector];
  return undefined;
}

/** Label shown on the connector card. */
export function uiLabelForScope(entry: ConnectorScopeEntry): string {
  return entry.uiLabel ?? entry.manifestLabel ?? entry.label;
}

/** Label written into the signed scope-manifest asset. */
export function manifestLabelForScope(entry: ConnectorScopeEntry): string {
  return entry.manifestLabel ?? entry.label;
}

/**
 * True when exercising this scope consumes no sealed credential (#1679).
 *
 * Defaults to false, which is the fail-closed reading: a scope nobody has
 * thought about is assumed to spend the connector's credential.
 */
export function isCredentialFreeScope(entry: ConnectorScopeEntry): boolean {
  return entry.credentialFree === true;
}

/**
 * True when a session-less service token may carry this scope (#1803).
 *
 * Defaults to false — fail-closed. See `BaseScopeEntry.serviceEligible` for
 * the full rationale.
 */
export function isServiceEligibleScope(entry: ScopeVocabularyEntry): boolean {
  return entry.serviceEligible === true;
}

/**
 * Every scope string a session-less service token (`app-service+jwt`) may
 * carry, in vocabulary order (#1803). This is the fence
 * `POST /auth/api/apps/token/service` clamps against — the intersection of
 * this set and an app's own `requestedScopes` is what actually gets minted.
 *
 * `supply:read` is the first (and, as of catalyst-power/xprize#70, only)
 * scope signed off on as service-eligible; every other scope stays fenced
 * out until explicitly flipped.
 */
export function serviceEligibleScopes(): readonly string[] {
  return ENTRIES.filter(isServiceEligibleScope).map((e) => e.scope);
}

// ── Lookups ───────────────────────────────────────────────────────────────────

// One-release compatibility (#3321): retain through v0.9.5; remove in v0.9.6
// (#3670, parent #1922). If landing shifts, remove in the following release.
// Do not infer aliases from prefixes: infer:* is a separate passthrough family.
const SCOPE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['inference:read', 'intent-capture:read'],
  ['inference:write', 'intent-capture:write'],
]);

/** Canonical spelling only; does not validate or grant a scope. */
export function canonicalScope(scope: string): string {
  return SCOPE_ALIASES.get(scope) ?? scope;
}

/** Exact equivalent spellings for querying retained grants without rewriting history. */
export function scopeSpellings(scope: string): string[] {
  const canonical = canonicalScope(scope);
  return [canonical, ...[...SCOPE_ALIASES].filter(([, value]) => value === canonical).map(([key]) => key)];
}

/** Read/write stay independent; unknown strings receive no alias treatment. */
export function hasScope(scopes: Iterable<string>, required: string): boolean {
  const canonical = canonicalScope(required);
  return [...scopes].some((scope) => canonicalScope(scope) === canonical);
}

const BY_SCOPE = new Map<string, ScopeVocabularyEntry>(ENTRIES.map((e) => [e.scope, e]));

/** Look up one entry, or undefined for an unknown scope string. */
export function scopeEntry(scope: string): ScopeVocabularyEntry | undefined {
  return BY_SCOPE.get(canonicalScope(scope));
}

/** True iff the scope exists in the vocabulary. */
export function isKnownScope(scope: string): scope is Scope {
  return BY_SCOPE.has(scope);
}

/** Every entry owned by `connector`, in vocabulary order. */
export function scopesForConnector(connector: ConnectorId): readonly ConnectorScopeEntry[] {
  return ENTRIES.filter(isConnectorScope).filter((e) => e.connector === connector);
}

/**
 * Every scope string a token for `surface` may carry, in vocabulary order.
 * This is the capability ceiling — not a grant.
 */
export function scopesForSurface(surface: CapabilitySurface): readonly string[] {
  return ENTRIES.filter((e) => e.surfaces?.includes(surface) ?? false).map((e) => e.scope);
}

/** All scope strings, in vocabulary order. */
export function allScopes(): readonly Scope[] {
  return ENTRIES.map((e) => e.scope as Scope);
}
