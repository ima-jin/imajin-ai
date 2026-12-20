/**
 * Static connector registry (#1354).
 *
 * Single source of truth for the connectors the platform supports. The
 * Connectors page (`/connections/connectors`) is registry-driven: adding a
 * new connector is a registry entry + its backend routes, NOT a page rewrite.
 *
 * IMPORTANT: this file must remain client-safe (no node: imports, no DB, no
 * vault) so it can be imported by both server routes and client components.
 *
 * Resolution from #1354 pre-implementation review:
 * - Registry shape: static TypeScript object (consistent with GITHUB_SCOPE_DESCRIPTORS)
 * - Ingestion patterns: 'oauth' (GitHub, QuickBooks) | 'token-paste' (Discord) | 'static-secret' (#1439, delegation-grant sealed API keys)
 * - statusEndpoint: null = backend not yet implemented (#1355, #1356)
 *
 * Scope lists are DERIVED (#1253): `scopes` on each entry is projected from the
 * declarative vocabulary in `packages/auth/src/scope-vocabulary.ts` by
 * `connectorUiScopes()`. Do NOT hand-write them here — that is precisely how
 * #1393 shipped `messages:*` to prod with no toggle to grant it: the scope was
 * declared everywhere else and missed in this file, which is the list the
 * toggles at /auth/connectors/<id> actually render from.
 *
 * Scope release classes (#1196 consent 2×2):
 *   silent     — freely projectable; materialises on manifest publish
 *   on-consent — materialises only when a consent_grants row exists
 *   owner-only — never released to a third party; the owner grants it explicitly
 *   never      — structural drop; never materialises (omitted from the UI list)
 */
import {
  connectorUiScopes,
  type ConnectorId,
  type ConnectorScope,
} from './scope-projections';

/** How the connector ingests credentials. */
export type IngestionPattern = 'oauth' | 'token-paste' | 'native' | 'static-secret';

// Release class and per-scope shape live in ./scope-projections alongside the
// derivation, and are re-exported here so existing importers (the connector
// card, ConnectorDetail) keep working unchanged. `ReleaseClass` has no local
// use, so it is re-exported directly via `export … from`; `ConnectorScope`
// is also used locally below (`ConnectorEntry.scopes`), so it comes from the
// value import above instead of a second `from './scope-projections'` import.
export type { ReleaseClass } from './scope-projections';
export type { ConnectorScope };

/**
 * Per-connector copy for the credential-paste step (#1604).
 *
 * The generic `CredentialPasteConnectorCard` renders identically for every
 * paste-style connector; only these strings differ ("Bot Token" vs "API key").
 * Declaring them here is what makes adding a paste-style connector a registry
 * entry rather than a new component plus a dispatcher line.
 */
export interface CredentialUiCopy {
  /** Structured OAuth client credentials need separate write-only fields, not a bearer-token input. */
  form?: 'tailscale-oauth';
  /** Step heading, e.g. `'Bot Token'`. Also used for the sealed-state label. */
  label: string;
  /** Input placeholder, e.g. `'Discord Bot Token'`. */
  placeholder: string;
  /** Help text under the input — say where the credential comes from. */
  hint: string;
  /** Optional signing-secret setup in the same credential card, independently updatable. */
  webhookSetup?: boolean;
  /** An additional write-only value submitted through the same credential seal route. */
  additionalField?: {
    key: string;
    sealedFlag: string;
    label: string;
    placeholder: string;
    hint: string;
    missingLabel: string;
    validation: 'stripe-key-pair';
  };
}

/**
 * One non-secret configuration value on a connector card (#1632).
 *
 * Distinct from `credentialUi`, which describes the *credential* step: a setting
 * is a plain preference that is safe to read back and display, so the card renders
 * it as a text input showing the current value rather than a write-only password
 * field.
 */
export interface ConnectorSettingField {
  /**
   * Field name, used verbatim as both the JSON key on the settings route and the
   * property read back from its GET response, e.g. `'environmentId'`.
   */
  key: string;
  /** Section heading, e.g. `'Default Environment'`. */
  label: string;
  /** Input placeholder — ideally an example value. */
  placeholder: string;
  /** Help text under the input: what this changes, and what unset means. */
  hint: string;
}

/**
 * A connector's non-secret settings section, if it has one (#1632).
 *
 * Declared here rather than branched on in the card for the same reason the rest
 * of this registry exists: #1604 shipped two connectors whose backends were live
 * but whose UI said "Coming soon", because rendering was keyed off connector id
 * instead of derived from data. A settings section any connector can opt into by
 * adding a registry entry cannot repeat that.
 */
export interface ConnectorSettingsUi {
  /**
   * Route serving `GET` (read current values), `PUT` (store one), and `DELETE`
   * (clear one). Deliberately separate from `tokenRoute`: settings are not
   * credentials, and overloading the seal route's `DELETE` would make it
   * ambiguous between revoking a credential and clearing a preference.
   */
  route: string;
  /** Settings to render, in display order. */
  fields: readonly ConnectorSettingField[];
}

/**
 * A single connector in the registry. All fields are optional-friendly to let
 * entries with `backendPending: true` omit routes they don't have yet.
 */
export interface ConnectorEntry {
  /** Stable lowercase id, e.g. `'github'`. */
  id: string;
  /** Display name shown in the UI. */
  name: string;
  /** Short description of what this connector enables. */
  description: string;
  /** Emoji icon for the connector card. */
  icon: string;
  /** Credential ingestion pattern declared by this connector. */
  ingestionPattern: IngestionPattern;
  /** Channel label used in `auth.channel_links`, e.g. `'github'`. */
  channel: string;
  /** Connector app DID, e.g. `'did:imajin:github-connector'`. */
  connectorDid: string;
  /**
   * Grantable scopes, in display order. Derived via `connectorUiScopes()`, which
   * drops `never`-class scopes (e.g. `github:actions`) since they can never
   * materialise and a permanently-dead toggle only confuses people.
   */
  scopes: ConnectorScope[];
  /**
   * Route for the scope-manifest status GET endpoint.
   * `null` for future connectors whose backend is not yet implemented.
   */
  statusEndpoint: string | null;
  /**
   * True when the backend for this connector (scope-manifest route + credential
   * ingestion) is not yet implemented. The Connectors page renders these rows
   * as "backend pending" without making API calls.
   */
  backendPending: boolean;
  /**
   * For OAuth connectors: the route that starts the OAuth2 authorize redirect.
   * The UI navigates (GET) to this URL in the browser.
   */
  connectRoute: string | null;
  /**
   * For OAuth connectors: the POST route for sealing the OAuth App config
   * (clientId, clientSecret, redirectUri).
   */
  configureRoute: string | null;
  /**
   * For token-paste connectors (Pattern B): the POST route for sealing the
   * credential token in-app. `null` for OAuth connectors.
   */
  tokenRoute: string | null;
  /**
   * POST route that disconnects the connector — purges sealed credentials,
   * revokes the channel_links grant, and publishes a bus event.
   * `null` for connectors that do not yet implement disconnect (e.g. pending).
   *
   * Static-secret connectors serve seal and revoke from one route, so theirs
   * equals `tokenRoute` and is called with DELETE (see `disconnectMethod`).
   *
   * Native connectors have no credential to purge, so theirs is a revoke-all
   * (#1592): it republishes the scope-manifest empty, which withdraws every
   * grant through the same rail a toggle uses.
   */
  disconnectRoute: string | null;
  /**
   * Credential-step copy for paste-style connectors (`token-paste`,
   * `static-secret`). `null` for patterns with no paste step — native connectors
   * have no credential, and OAuth connectors collect theirs via redirect.
   */
  credentialUi: CredentialUiCopy | null;
  /** Independent admin-key custody on the same connector, never an inference key. */
  billingCredential?: { route: string; scope: string; hint: string };
  /**
   * Non-secret configuration the card lets the owner edit, or `null` when the
   * connector has nothing to configure beyond its credential and scopes.
   */
  settings: ConnectorSettingsUi | null;
  /**
   * Route backing a dynamic model picker (#1769): `GET` returns
   * `{ models: [{ id, name }], currentModelId }`; `PUT` seals `{ modelId }`.
   * `null` for connectors with no model choice (most of them).
   *
   * Distinct from `settings`, whose fields are plain text inputs the card
   * already knows the shape of — a model list is fetched live from the
   * provider using the owner's own sealed credential, so it needs its own
   * route rather than a `ConnectorSettingField`.
   */
  modelsRoute: string | null;
  /**
   * Verbatim custody disclosure shown on the card when present (#2144).
   *
   * Most connectors' custody story is implicit in "you seal a credential and
   * we use it" and needs no separate callout. This exists for connectors
   * whose credential lets the kernel act while the owner is away in a way
   * that is worth saying plainly rather than leaving implicit — e.g. holding
   * a Gmail/Calendar refresh token. `undefined` (the default) renders nothing.
   */
  custodyNotice?: string;
}

// ── Registry ──────────────────────────────────────────────────────────────────

/**
 * Shared shape for the token-paste "brain" connectors — the ones whose sealed
 * API key is spent on inference (Gemini, xAI; #1928). They share every field
 * except identity, credential-step copy, and whether they have a model
 * picker: no OAuth step, the identical spend-cap settings section (#1923),
 * and a disconnect that revokes the delegation grant (#1720) and sweeps
 * channel_links (#1733). Declaring that shape once here is what keeps the
 * next brain connector's registry entry (#1927 OpenAI, #1930 Moonshot, #1931
 * Z.ai) a same-shape call instead of a ~30-line clone. Z.ai's own entry is
 * {@link ZAI_ENTRY} below.
 */
function brainConnectorEntry(opts: {
  id: ConnectorId;
  name: string;
  description: string;
  icon: string;
  credentialUi: CredentialUiCopy;
  /** `null` for connectors with no dynamic model picker (#1769). */
  modelsRoute: string | null;
}): ConnectorEntry {
  return {
    id: opts.id,
    name: opts.name,
    description: opts.description,
    icon: opts.icon,
    ingestionPattern: 'token-paste',
    channel: opts.id,
    connectorDid: `did:imajin:${opts.id}-connector`,
    scopes: connectorUiScopes(opts.id),
    statusEndpoint: `/${opts.id}/api/scope-manifest`,
    backendPending: false,
    connectRoute: null,
    configureRoute: null,
    tokenRoute: `/${opts.id}/api/token`,
    disconnectRoute: `/${opts.id}/api/disconnect`,
    credentialUi: opts.credentialUi,
    // #1923: declared spend ceiling, enforced kernel-side at passthrough
    // time. Every brain connector gets the identical shared settings route
    // (`createConnectorSpendCapRoute`) — see its header for the field format.
    settings: {
      route: `/${opts.id}/api/spend-cap`,
      fields: [
        {
          key: 'spendCap',
          label: 'Spend cap',
          placeholder: '50:daily',
          hint: 'Format: amount:period — period is one of daily, monthly, total. The kernel refuses further calls once this connector\u2019s spend reaches the cap. Leave blank for no limit.',
        },
      ],
    },
    modelsRoute: opts.modelsRoute,
  };
}

/**
 * Gemini's registry entry (#1928): declared once here, referenced by name
 * below, so the array itself keeps the exact literal shape every other
 * entry uses — nothing about `CONNECTOR_REGISTRY`'s own structure changes.
 */
const GEMINI_ENTRY = brainConnectorEntry({
  id: 'gemini',
  name: 'Google Gemini',
  description: 'Seal your own Gemini API key per-DID so inference uses your credential instead of the global env var.',
  icon: '✨',
  credentialUi: {
    label: 'API Key',
    placeholder: 'Gemini API Key',
    hint: 'Key is sealed server-side and never returned. Create one in Google AI Studio → Get API key.',
  },
  // #1769: dynamic model picker — GET lists live models for the sealed key,
  // PUT seals the choice. Replaces the hardcoded `defaultModelId` that went
  // stale when Google retired gemini-2.0-flash (#1764).
  modelsRoute: '/gemini/api/models',
});

/**
 * Anthropic's registry entry (#1621), moved into the inference cluster and
 * given a model picker by #1953 — see {@link GEMINI_ENTRY}.
 *
 * Predates `brainConnectorEntry` (#1928): its shape was hand-written before
 * that factory existed, and folding it in now would also flip `settings`
 * from `null` to the same spend-cap section every other brain connector
 * renders — a real product change #1953 does not ask for. Left as its own
 * literal so this entry's move touches only what the issue scopes:
 * `modelsRoute` and position.
 */
const ANTHROPIC_ENTRY: ConnectorEntry = {
  id: 'anthropic',
  name: 'Anthropic Claude',
  description: 'Seal your own Anthropic API key per-DID so inference runs on your credential, not a shared env var.',
  icon: '🧠',
  ingestionPattern: 'token-paste',
  channel: 'anthropic',
  connectorDid: 'did:imajin:anthropic-connector',
  scopes: connectorUiScopes('anthropic'),
  statusEndpoint: '/anthropic/api/scope-manifest',
  backendPending: false,
  connectRoute: null,
  configureRoute: null,
  tokenRoute: '/anthropic/api/token',
  // #1720: revokes the sealed key's delegation grant (kernel.vault_delegation_grants).
  disconnectRoute: '/anthropic/api/disconnect',
  credentialUi: {
    label: 'API Key',
    placeholder: 'Anthropic API Key',
    hint: 'Key is sealed server-side and never returned. Create one in the Anthropic Console → API keys.',
  },
  settings: null,
  // #1953, following #1769: no hardcoded default model. Anthropic was the
  // last inference connector still carrying one (`claude-sonnet-4-20250514`
  // in brain.ts) — a dated snapshot that goes stale the same way
  // gemini-2.0-flash did (#1764). The owner picks a live model from GET
  // /anthropic/api/models and it is sealed as `modelId`.
  modelsRoute: '/anthropic/api/models',
  billingCredential: {
    route: '/anthropic/api/billing-key',
    scope: 'anthropic:billing',
    hint: 'Use an Admin API key from Anthropic Console → Settings → Admin keys, not your inference key.',
  },
};

/** xAI's registry entry (#1928) — see {@link GEMINI_ENTRY}. */
const XAI_ENTRY = brainConnectorEntry({
  id: 'xai',
  name: 'xAI Grok',
  description: 'Seal your own xAI API key per-DID so Grok inference runs on your credential, not a shared env var.',
  icon: '🚀',
  credentialUi: {
    label: 'API Key',
    placeholder: 'xAI API Key (xai-...)',
    hint: 'Key is sealed server-side and never returned. Create one at console.x.ai → API Keys.',
  },
  // #1924, following #1769: no hardcoded default model. Grok ids turn over
  // fast enough that a baked-in string would go stale the same way
  // gemini-2.0-flash did (#1764), so the owner picks a live one here and it
  // is sealed as `modelId`.
  modelsRoute: '/xai/api/models',
});

/** OpenAI's registry entry (#1927) — see {@link GEMINI_ENTRY}. */
const OPENAI_ENTRY = brainConnectorEntry({
  id: 'openai',
  name: 'OpenAI',
  description: 'Seal your own OpenAI API key per-DID so inference runs on your credential, not a shared env var.',
  icon: '🧩',
  credentialUi: {
    label: 'API Key',
    placeholder: 'OpenAI API Key (sk-...)',
    hint: 'Key is sealed server-side and never returned. Create one at platform.openai.com → API keys.',
  },
  // #1927, following #1769: no hardcoded default model. OpenAI ids turn over
  // at least as fast as Gemini's, so the owner picks a live one here and it
  // is sealed as `modelId`.
  modelsRoute: '/openai/api/models',
});
OPENAI_ENTRY.billingCredential = {
  route: '/openai/api/billing-key',
  scope: 'openai:billing',
  hint: 'Use an organization Admin API key from OpenAI → Organization settings → Admin keys, not a project inference key.',
};

/** Moonshot's registry entry (#1930) — see {@link GEMINI_ENTRY}. */
const MOONSHOT_ENTRY = brainConnectorEntry({
  id: 'moonshot',
  name: 'Moonshot AI',
  description: 'Seal your own Moonshot (Kimi) API key per-DID so inference runs on your credential, not a shared env var.',
  icon: '🌙',
  credentialUi: {
    label: 'API Key',
    placeholder: 'Moonshot API Key (sk-...)',
    hint: 'Key is sealed server-side and never returned. Create one at platform.moonshot.ai → API keys.',
  },
  // #1930, following #1769: no hardcoded default model. Kimi model ids turn
  // over at least as fast as the other providers', so the owner picks a live
  // one here and it is sealed as `modelId`.
  modelsRoute: '/moonshot/api/models',
});

/** Z.ai's registry entry (#1931) — see {@link GEMINI_ENTRY}. */
const ZAI_ENTRY = brainConnectorEntry({
  id: 'zai',
  name: 'Z.ai',
  description: 'Seal your own Z.ai (GLM) API key per-DID so inference runs on your credential, not a shared env var.',
  icon: '🌐',
  credentialUi: {
    label: 'API Key',
    placeholder: 'Z.ai API Key',
    hint: 'Key is sealed server-side and never returned. Create one at z.ai → API Keys.',
  },
  // #1931, following #1769: no hardcoded default model. GLM model ids turn
  // over at least as fast as the other providers', so the owner picks a live
  // one here and it is sealed as `modelId`.
  modelsRoute: '/zai/api/models',
});

/**
 * The local inference connector's registry entry (#1957) — the ONE brain
 * connector with no required credential, so it does NOT go through
 * `brainConnectorEntry()` above (that shape assumes a mandatory API key and
 * the identical spend-cap settings section every hosted-provider connector
 * shares; `local` has neither — costUsd is always 0, see `pricing.ts`).
 *
 * `settings` carries the one thing this connector actually needs — the
 * owner-configured `baseUrl` — through the same `ConnectorSettingsUi`
 * mechanism the Warp connector's `environmentId` already uses: a plain,
 * safe-to-echo text field, distinct from `credentialUi`'s write-only bearer
 * token. `settings` renders on the card regardless of whether a bearer
 * token has ever been sealed, so the owner can configure `baseUrl` with no
 * credential step at all.
 */
const LOCAL_ENTRY: ConnectorEntry = {
  id: 'local',
  name: 'Local Inference',
  description: 'Point the kernel at your own OpenAI-compatible endpoint (Ollama, vLLM) on your LAN — no sealed key required.',
  icon: '🏠',
  ingestionPattern: 'token-paste',
  channel: 'local',
  connectorDid: 'did:imajin:local-connector',
  scopes: connectorUiScopes('local'),
  statusEndpoint: '/local/api/scope-manifest',
  backendPending: false,
  connectRoute: null,
  configureRoute: null,
  tokenRoute: '/local/api/token',
  disconnectRoute: '/local/api/disconnect',
  credentialUi: {
    label: 'Bearer Token (optional)',
    placeholder: 'Leave blank if your endpoint requires no auth',
    hint: 'Only needed if your endpoint is configured to require one. Sealed server-side and never returned. ' +
      'Configure the endpoint URL itself below — no token is required to use this connector.',
  },
  settings: {
    route: '/local/api/settings',
    fields: [
      {
        key: 'baseUrl',
        label: 'Endpoint URL',
        // http is the correct, expected scheme for a LAN inference box
        // (Ollama/vLLM's own defaults); this is an example placeholder, not
        // a URL the kernel itself calls.
        placeholder: 'http://ollama.lan:11434', // NOSONAR(typescript:S5332)
        hint: 'Your OpenAI-compatible endpoint (Ollama, vLLM). Validated and pinned to the address it resolves to ' +
          'on save — re-save to point it at a different host. LAN (RFC1918/fc00::/7) addresses require this node’s ' +
          'operator to allowlist them (LOCAL_INFER_PRIVATE_ALLOWLIST); loopback, link-local, cloud-metadata, and ' +
          'other reserved addresses are always refused.',
      },
    ],
  },
  modelsRoute: '/local/api/models',
};

/**
 * OpenRouter's registry entry (#2188) — see {@link GEMINI_ENTRY}.
 *
 * OpenRouter has no OAuth, so this uses the same static-secret/token-paste
 * shape every other brain connector uses. Unlike `local`, a sealed key IS
 * required — OpenRouter is a hosted router, not a BYO-endpoint connector —
 * so this goes through `brainConnectorEntry()` like Gemini/xAI/OpenAI/
 * Moonshot/Z.ai above.
 */
const OPENROUTER_ENTRY = brainConnectorEntry({
  id: 'openrouter',
  name: 'OpenRouter',
  description: 'Seal your own OpenRouter API key per-DID for sealed passthrough reach into every model OpenRouter fronts, billed on your own OpenRouter account.',
  icon: '🔀',
  credentialUi: {
    label: 'API Key',
    placeholder: 'OpenRouter API Key (sk-or-...)',
    hint: 'Key is sealed server-side and never returned. Create one at openrouter.ai → Keys.',
  },
  // #2188, following #1769: no hardcoded default model. OpenRouter's own
  // catalog turns over even faster than a single provider's, so the owner
  // picks a live `provider/model` id here (e.g. `typesafe/jev-1.13`) and it
  // is sealed as `modelId`.
  modelsRoute: '/openrouter/api/models',
});

export const CONNECTOR_REGISTRY: readonly ConnectorEntry[] = [
  {
    id: 'tailscale', name: 'Tailscale', icon: '🔌',
    description: 'Read-only inventory of explicitly opted-in tagged machines. Personal and untagged devices are excluded.',
    ingestionPattern: 'static-secret', channel: 'tailscale', connectorDid: 'did:imajin:tailscale-connector',
    scopes: connectorUiScopes('tailscale'), statusEndpoint: '/tailscale/api/scope-manifest',
    backendPending: false, connectRoute: null, configureRoute: null,
    tokenRoute: '/tailscale/api/seal', disconnectRoute: '/tailscale/api/seal',
    credentialUi: {
      form: 'tailscale-oauth', label: 'OAuth client', placeholder: 'Read-only devices OAuth client',
      hint: 'Create a devices:core:read OAuth client in Tailscale. No personal API tokens. Credentials are sealed and never returned.',
    },
    settings: null, modelsRoute: null,
  },
  {
    id: 'mcp',
    name: 'Imajin MCP',
    // #1679: the card now also carries `discovery:read`, the credential-free read
    // of the node's own API specs and your connector status. It lives here because
    // this connector needs no credential at all — the toggle is the whole grant.
    description: 'Grant any MCP client access to your media, connections, API specs, and other Imajin capabilities.',
    icon: '🤖',
    ingestionPattern: 'native',
    channel: 'mcp',
    connectorDid: 'did:imajin:mcp-connector',
    scopes: connectorUiScopes('mcp'),
    statusEndpoint: '/mcp/api/scope-manifest',
    backendPending: false,
    connectRoute: null,
    configureRoute: null,
    tokenRoute: null,
    // #1592: native revoke-all. No credential exists to purge, so this route
    // republishes the scope-manifest with an empty scope set — every mcp
    // channel_links row for the caller's DID flips to `revoked`. Without it the
    // only way off MCP was untoggling scopes one at a time.
    disconnectRoute: '/mcp/api/disconnect',
    credentialUi: null,
    settings: null,
    modelsRoute: null,
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Read and write GitHub issues, PRs, and comments on your behalf.',
    icon: '🐙',
    ingestionPattern: 'oauth',
    channel: 'github',
    connectorDid: 'did:imajin:github-connector',
    scopes: connectorUiScopes('github'),
    statusEndpoint: '/github/api/scope-manifest',
    backendPending: false,
    connectRoute: '/github/api/connect',
    configureRoute: '/github/api/configure',
    tokenRoute: null,
    disconnectRoute: '/github/api/disconnect',
    credentialUi: null,
    settings: null,
    modelsRoute: null,
  },
  {
    id: 'discord',
    name: 'Discord',
    description: 'Post messages and read channels via a Discord Bot Token.',
    icon: '🎮',
    ingestionPattern: 'token-paste',
    channel: 'discord',
    connectorDid: 'did:imajin:discord-connector',
    scopes: connectorUiScopes('discord'),
    statusEndpoint: '/discord/api/scope-manifest',
    backendPending: false,
    connectRoute: null,
    configureRoute: null,
    tokenRoute: '/discord/api/token',
    disconnectRoute: '/discord/api/disconnect',
    credentialUi: {
      label: 'Bot Token',
      placeholder: 'Discord Bot Token',
      hint: 'Token is sealed server-side and never returned. Found in Discord Developer Portal → Bot → Token.',
    },
    settings: null,
    modelsRoute: null,
  },
  ANTHROPIC_ENTRY,
  GEMINI_ENTRY,
  XAI_ENTRY,
  OPENAI_ENTRY,
  MOONSHOT_ENTRY,
  ZAI_ENTRY,
  LOCAL_ENTRY,
  OPENROUTER_ENTRY,
  {
    id: 'gcp',
    name: 'Google Cloud',
    description: 'Connect your GCP service account for Vertex AI inference and cloud operations.',
    icon: '☁️',
    ingestionPattern: 'token-paste',
    channel: 'gcp',
    connectorDid: 'did:imajin:gcp-connector',
    scopes: connectorUiScopes('gcp'),
    statusEndpoint: '/gcp/api/scope-manifest',
    backendPending: false,
    connectRoute: null,
    configureRoute: null,
    tokenRoute: '/gcp/api/token',
    // #1720: revokes the sealed key's delegation grant (kernel.vault_delegation_grants).
    disconnectRoute: '/gcp/api/disconnect',
    // The credential is a whole service-account key JSON rather than an opaque
    // key string, so the copy has to say so — a card labelled "API Key" would have
    // people pasting the client_email and wondering why nothing worked.
    credentialUi: {
      label: 'Service Account Key',
      placeholder: 'GCP service account key JSON',
      hint: 'Paste the whole key JSON. It is sealed server-side and never returned. Create one in Google Cloud Console → IAM & Admin → Service Accounts → Keys.',
    },
    settings: null,
    modelsRoute: null,
  },
  {
    id: 'quickbooks',
    name: 'QuickBooks',
    description: 'Read and write QuickBooks Online invoices via OAuth2.',
    icon: '📒',
    ingestionPattern: 'oauth',
    channel: 'quickbooks',
    connectorDid: 'did:imajin:quickbooks-connector',
    scopes: connectorUiScopes('quickbooks'),
    statusEndpoint: '/quickbooks/api/scope-manifest',
    backendPending: false,
    connectRoute: '/quickbooks/api/connect',
    configureRoute: '/quickbooks/api/configure',
    tokenRoute: null,
    disconnectRoute: '/quickbooks/api/disconnect',
    credentialUi: null,
    settings: null,
    modelsRoute: null,
  },
  {
    id: 'google',
    name: 'Google Workspace',
    description: 'Connect Gmail, Calendar, Drive, Meet and Search Console on your behalf; Business Profile reads require project approval and operator enablement.',
    icon: '📨',
    ingestionPattern: 'oauth',
    channel: 'google',
    connectorDid: 'did:imajin:google-connector',
    scopes: connectorUiScopes('google'),
    statusEndpoint: '/google/api/scope-manifest',
    backendPending: false,
    connectRoute: '/google/api/connect',
    configureRoute: '/google/api/configure',
    tokenRoute: null,
    disconnectRoute: '/google/api/disconnect',
    credentialUi: null,
    settings: null,
    modelsRoute: null,
    // #2144 — verbatim from the issue's "Custody — say it plainly" section.
    custodyNotice:
      'Kernel holds the refresh token = "Imajin can act on your mailbox while you are away." ' +
      'Law of custody; disclose, don\u2019t pretend zero-custody.',
  },
  {
    id: 'warp',
    name: 'Warp Cloud Agents',
    // #1679: `discovery:read` moved to the MCP connector, so this card is back to
    // describing exactly one thing — what the sealed Agent key buys. Naming a read
    // surface it no longer grants would send people here for a toggle that is not.
    description: 'Seal your own Warp Agent key per-DID so cloud agents you dispatch run under your credential, not a shared one.',
    icon: '🛰️',
    ingestionPattern: 'static-secret',
    channel: 'warp',
    connectorDid: 'did:imajin:warp-connector',
    scopes: connectorUiScopes('warp'),
    statusEndpoint: '/warp/api/scope-manifest',
    backendPending: false,
    connectRoute: null,
    configureRoute: null,
    tokenRoute: '/warp/api/seal',
    // Same endpoint as tokenRoute: the static-secret factory serves POST (seal)
    // and DELETE (revoke the delegation grant) from one route.
    disconnectRoute: '/warp/api/seal',
    credentialUi: {
      label: 'Agent Key',
      placeholder: 'Warp Agent Key',
      hint: 'Key is sealed server-side and never returned. Revoking here kills dispatch immediately without rotating the key.',
    },
    // #1632: the environment default is stored per-DID, not in an env var, so the
    // card is where it is set. Unset falls back to the node DID's default.
    settings: {
      route: '/warp/api/environment',
      fields: [
        {
          key: 'environmentId',
          label: 'Default Environment',
          placeholder: 'e.g. L2DO7swtN7Ku3G7gVPwziI',
          hint: 'Cloud environment your dispatches use when they name none — a persistent workspace with the repo cloned and dependencies installed. Leave unset to inherit the node default, or run in a bare sandbox if there is none.',
        },
      ],
    },
    modelsRoute: null,
  },
  {
    id: 'stripe',
    name: 'Stripe',
    description: 'Bring your own Stripe restricted key so reactors can act on your payment events and your invoices can be paid by card straight into your own Stripe account — no Stripe Connect, no shared platform account.',
    icon: '💳',
    ingestionPattern: 'token-paste',
    channel: 'stripe',
    connectorDid: 'did:imajin:stripe-connector',
    scopes: connectorUiScopes('stripe'),
    statusEndpoint: '/stripe/api/scope-manifest',
    backendPending: false,
    connectRoute: null,
    configureRoute: null,
    tokenRoute: '/stripe/api/token',
    // Revokes local credentials and routing; owner-managed endpoints stay in Stripe.
    disconnectRoute: '/stripe/api/disconnect',
    credentialUi: {
      label: 'Restricted Key',
      webhookSetup: true,
      placeholder: 'Stripe Restricted Key (rk_...)',
      hint: 'Key is sealed server-side and never returned. Create a RESTRICTED key (not your full secret key) in the ' +
        'Stripe Dashboard → Developers → API keys → Create restricted key, and grant only: Checkout Sessions = Write ' +
        '(card payment on your invoices), Payments = Write, Customers = Write, Setup Intents = Write, ' +
        'Payment Methods = Read, and Refunds = Write. A key without Checkout Sessions = Write ' +
        'is refused when you paste it. Leave unused resources — especially Account — at None. Also approve the ' +
        '"Publish your Stripe payment events" scope below: that is how a paid invoice flips to Paid without manual ' +
        'marking. After sealing the keys, create a webhook endpoint in your Stripe Dashboard using the URL below ' +
        'and paste its signing secret here. No endpoint or signing secret is generated by Imajin. ' +
        'Rotating your key? Replace the key pair; the webhook URL stays the same. Remove manually created endpoints in Stripe when disconnecting.',
      additionalField: {
        key: 'publishableKey',
        sealedFlag: 'publishableKeySealed',
        label: 'Publishable Key',
        placeholder: 'Stripe Publishable Key (pk_live_… or pk_test_…)',
        hint: 'Paste the publishable key from the same Stripe account and mode as your restricted key. Both keys are sealed together; neither is read from node environment variables.',
        missingLabel: 'Publishable key missing',
        validation: 'stripe-key-pair',
      },
    },
    settings: null,
    modelsRoute: null,
  },
  {
    id: 'typesafe',
    name: 'TypeSafe.ai',
    description: 'Bring your own TypeSafe.ai (Jev) API key to run calibrated decisions \u2014 typed answers with a probability distribution attached, not a chat brain.',
    icon: '\u2696\ufe0f',
    ingestionPattern: 'token-paste',
    channel: 'typesafe',
    connectorDid: 'did:imajin:typesafe-connector',
    scopes: connectorUiScopes('typesafe'),
    statusEndpoint: '/typesafe/api/scope-manifest',
    backendPending: false,
    connectRoute: null,
    configureRoute: null,
    tokenRoute: '/typesafe/api/connect',
    disconnectRoute: '/typesafe/api/disconnect',
    credentialUi: {
      label: 'API Key',
      placeholder: 'TypeSafe.ai API Key',
      hint: 'Key is sealed server-side and never returned. This is a SERVICE connector (calibrated decisions via ' +
        '/typesafe/api/decide), not an inference brain \u2014 it is never reachable via /infer/*.',
    },
    settings: null,
    // No dynamic model picker: TypeSafe callers choose jev-latest / jev-1.13.0
    // / jev-preview PER CALL on POST /typesafe/api/decide (default jev-latest),
    // not as a sealed per-DID choice the way the brain connectors' pickers work
    // \u2014 GET /typesafe/api/models exists for connect-time key validation and
    // card status, but does not speak the { models, currentModelId } / PUT
    // contract this field's picker UI expects.
    modelsRoute: null,
  },
];

/** Look up a connector entry by its id. Returns undefined for unknown ids. */
export function getConnector(id: string): ConnectorEntry | undefined {
  return CONNECTOR_REGISTRY.find((c) => c.id === id);
}
