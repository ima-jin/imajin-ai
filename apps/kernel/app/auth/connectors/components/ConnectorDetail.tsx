'use client';

/**
 * ConnectorDetail — the per-connector configure/scope/disconnect view.
 *
 * Extracted from the old monolithic /auth/connectors page (#1494) so the
 * connectors landing can become a registry-driven grid that links into this
 * detail view at /auth/connectors/[id].
 *
 * Routing is a projection of `ingestionPattern` (#1604 — see
 * `connector-card-kind.ts`), not a per-id list:
 *   'native'                        → NativeConnectorCard (scope toggles + revoke-all)
 *   'oauth'                         → per-connector OAuth card
 *   'token-paste' | 'static-secret' → CredentialPasteConnectorCard
 * All on-consent scopes use grant-by-edit — toggling in the UI writes the
 * consent_grants row automatically.
 */

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  type ConnectorEntry,
  type ConnectorScope,
  type ConnectorSettingsUi,
  type CredentialUiCopy,
  type ReleaseClass,
} from '@/src/lib/kernel/connector-registry';
import {
  connectorCardKind,
  credentialBodyKey,
  credentialSealed,
  disconnectMethod,
  type CredentialSealedFlags,
} from '@/src/lib/kernel/connector-card-kind';
import { buildConnectHref, readConnectOutcome } from '@/src/lib/kernel/connect-outcome';
import { validateStripeCredentialPair, validateStripeWebhookSecret } from '@/src/lib/stripe/credential-pair';
import { ConnectionSlots, slotRoute, useConnectionSlot, useRefreshConnections } from './ConnectionSlots';
import { useSlotConfirmation } from './SlotGrants';
import { GoogleSetupChecklist } from './GoogleSetupChecklist';
import { GitHubSetupChecklist, GitHubOrgAccessNote } from './GitHubSetupChecklist';
import { BillingCredentialSection } from './BillingCredentialSection';
import { ConnectorModeContext, ORG_PROVIDER_PARITY_URL, ProviderSectionNotice, sectionHeaders, useConnectorMode, useProviderSection, type ConnectorMode } from './ConnectorMode';
import { OrgCredentialSection } from './OrgCredentialSection';
import type { GoogleSetupView } from '@/src/lib/google/setup-content';
import { OfferedModels } from './OfferedModels';
import { TailscaleConnectorCard } from './TailscaleConnectorCard';

// ── Types ─────────────────────────────────────────────────────

/**
 * Shared status shape for every Pattern A (OAuth) connector card:
 * GitHub, QuickBooks, and Google Workspace all seal a per-DID OAuth app config
 * plus a per-DID token bundle, and all three report the identical five fields
 * back from their `GET .../scope-manifest` route. GitHub's extra `flow` field
 * (#1391 BYO device-vs-authorization-code discriminator) is the only
 * connector-specific addition, so it stays on `GitHubStatus` rather than
 * widening the shared shape for one connector.
 */
interface OAuthConnectorStatus {
  manifestAssetId: string | null;
  activeScopes: string[];
  validScopes: string[];
  configSealed: boolean;
  tokenSealed: boolean;
  /** Sealed but awaiting owner grant approval (Tier 1, #1521) — not the same as "not configured". */
  credentialPending?: boolean;
}

/** The two BYO GitHub auth paths (#1391). Both use the owner's own OAuth App. */
type GitHubAuthFlow = 'device' | 'authorization_code';

interface GitHubStatus extends OAuthConnectorStatus {
  /** GitHub-granted token permission, separate from imajin scope grants. */
  oauthWorkflowPermission?: 'granted' | 'missing' | 'unknown' | null;
  /** Public app identifier from this connection's sealed config; never a secret or token. */
  clientId?: string | null;
  /**
   * Which BYO auth path the sealed config is for (#1391), or null when nothing
   * is sealed yet. Non-secret — the discriminator only.
   */
  flow?: GitHubAuthFlow | null;
  /**
   * Count of external MCP/OAuth clients (Claude, MCP Inspector, ...) holding
   * their OWN active grant of a github:* scope (#2308) — never this card's
   * own scope-manifest grantee. Powers a one-line pointer toward #2288's
   * Grants lane; those grants are never listed on this card.
   */
  externalGrantClientCount?: number;
}

/**
 * Status shape for paste-a-credential connectors (Discord, Gemini, Warp).
 *
 * The sealed-credential boolean arrives under a different name per connector
 * (`tokenSealed` / `keySealed` / `secretSealed`) because each backend named it
 * before it was ever read generically. `credentialSealed()` normalises them.
 */
interface CredentialPasteStatus extends CredentialSealedFlags {
  [field: string]: unknown;
  manifestAssetId: string | null;
  activeScopes: string[];
  validScopes: string[];
  credentialPending?: boolean;
}

/**
 * Native connector status — no credential booleans.
 * The connector is credential-free; enabling it is purely scope toggles.
 */
interface NativeStatus {
  manifestAssetId: string | null;
  activeScopes: string[];
  validScopes: string[];
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const RELEASE_CLASS_LABEL: Record<ReleaseClass, string> = {
  silent: 'auto-grant',
  'on-consent': 'requires consent',
  // owner-only (#1253): behind the same consent barrier as on-consent, but it is
  // never released to a third party — only the owner can ever exercise it.
  'owner-only': 'owner only',
  never: 'never active',
};

const RELEASE_CLASS_COLOR: Record<ReleaseClass, string> = {
  silent: 'text-green-400',
  'on-consent': 'text-amber-400',
  'owner-only': 'text-amber-400',
  never: 'text-gray-600',
};

function StatusDot({ ok, label }: Readonly<{ ok: boolean; label: string }>) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`inline-block w-2 h-2 rounded-full ${ok ? 'bg-green-400' : 'bg-gray-600'}`} />
      <span className={ok ? 'text-white' : 'text-gray-500'}>{label}</span>
    </span>
  );
}

function Badge({ children, variant }: Readonly<{ children: React.ReactNode; variant: 'pending' | 'active' | 'inactive' | 'info' }>) {
  const styles = {
    pending: 'bg-yellow-500/10 text-yellow-400 border border-yellow-500/30',
    active: 'bg-green-500/10 text-green-400 border border-green-500/30',
    inactive: 'bg-white/5 text-gray-500 border border-white/10',
    info: 'bg-blue-500/10 text-blue-400 border border-blue-500/20',
  };
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${styles[variant]}`}>
      {children}
    </span>
  );
}

// ── Shared helpers ───────────────────────────────────────────────────────────

/**
 * POST a scope-delta to a connector scope-manifest endpoint and return the new
 * activeScopes list from the response.
 *
 * Pure function — no React state side effects. Extracted to eliminate the
 * four-way duplication of this pattern across GitHub, Discord, QuickBooks, and
 * Native connector cards (Sonar dedup fix, #1408).
 *
 * NOTE: applies the toggle locally (add/remove from currentActiveScopes) before
 * POSTing so the request always reflects the full desired scope set, not just
 * the changed scope. Returns the server-confirmed activeScopes from the response.
 */
async function postScopeToggle(
  statusEndpoint: string,
  currentActiveScopes: string[],
  scopeName: string,
  enable: boolean,
  orgDid: string | null,
): Promise<string[]> {
  const next = new Set(currentActiveScopes);
  if (enable) next.add(scopeName);
  else next.delete(scopeName);

  const r = await fetch(statusEndpoint, {
    method: 'POST',
    headers: sectionHeaders(orgDid),
    body: JSON.stringify({ scopes: [...next] }),
  });
  // Read body once regardless of status — needed for both the error message and
  // the activeScopes on success.
  const data = await r.json().catch(() => ({})) as { error?: string; activeScopes?: string[] };
  if (!r.ok) throw new Error(data.error ?? `${r.status} ${r.statusText}`);
  // Prefer the server-confirmed list; fall back to the locally-computed set so
  // the UI stays optimistic on connectors that omit activeScopes in the response.
  return Array.isArray(data.activeScopes) ? data.activeScopes : [...next];
}

/** Connect/reconnect href for a connector, carrying `returnTo` (#1529). */
function connectHref(entry: ConnectorEntry): string {
  const url = new URL(entry.connectRoute!, 'http://localhost');
  const slot = url.searchParams.get('slot');
  if (slot) {
    url.searchParams.set('returnTo', slotRoute(`/auth/connectors/${entry.id}`, slot));
    return `${url.pathname}${url.search}`;
  }
  return buildConnectHref(entry.connectRoute!, entry.id);
}

/**
 * Encapsulates the scope-toggle state + handler shared by all connector cards.
 * Deduplicated from the near-identical inline copies that previously lived in
 * each card (Sonar S4144 dedup fix, #2074) — mirrors the `useDisconnect` hook
 * below, which dedup'd the same pattern for disconnect handling (#1490).
 *
 * @param statusEndpoint  The `entry.statusEndpoint` used to POST the toggle.
 * @param getActiveScopes Reads the card's current `status?.activeScopes ?? []`
 *                         at call time, so the toggle always starts from the
 *                         latest server-confirmed set.
 * @param setStatus       Setter for the card's status state; only
 *                         `activeScopes` is patched, other fields carry over.
 */
function useScopeToggle<T extends { activeScopes: string[] }>(
  statusEndpoint: string | null | undefined,
  getActiveScopes: () => string[],
  setStatus: Dispatch<SetStateAction<T | null>>,
  orgDid: string | null = null,
) {
  const [grantingScope, setGrantingScope] = useState<string | null>(null);
  const [grantError, setGrantError] = useState<string | null>(null);

  async function handleToggleScope(scopeName: string, enable: boolean) {
    setGrantingScope(scopeName);
    setGrantError(null);
    try {
      const newScopes = await postScopeToggle(statusEndpoint!, getActiveScopes(), scopeName, enable, orgDid);
      setStatus((prev) => (prev ? { ...prev, activeScopes: newScopes } : prev));
    } catch (err: unknown) {
      setGrantError(String(err));
    } finally {
      setGrantingScope(null);
    }
  }

  return { grantingScope, grantError, setGrantError, handleToggleScope };
}

/** Save/update label for an OAuth-app configure button — shared by the GitHub and QuickBooks cards. */
function configSaveButtonLabel(configSealed: boolean): string {
  return configSealed ? 'Update config' : 'Save config';
}

/** `count` noun–matched singular/plural, e.g. `pluralize(1, 'client', 'clients')` → `'client'`. */
function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

/**
 * One-line pointer (#2308) toward #2288's Grants lane: MCP/OAuth clients that
 * hold their own grant of one of this connector's scopes are a DIFFERENT
 * direction of grant (client → Imajin) from this card's own (Imajin →
 * external service) scope-manifest grant, so they are never listed here —
 * only counted. Renders nothing when there are none.
 */
function ExternalGrantPointer({ count, channel }: Readonly<{ count: number | undefined; channel: string }>) {
  if (!count) return null;
  return (
    <p className="text-xs text-gray-600">
      {count} MCP {pluralize(count, 'client holds', 'clients hold')} {channel}:* capabilities → Grants
    </p>
  );
}

// ── Shared subcomponents ──────────────────────────────────────────────────────

/** Header badge for connector cards — eliminates nested ternary duplication. */
function ConnectorStatusBadge({ loading, error, ready, pending, incomplete }: Readonly<{
  loading: boolean; error: boolean; ready: boolean; pending?: boolean; incomplete?: boolean;
}>) {
  if (loading) return <Badge variant="info">Checking…</Badge>;
  if (error) return <Badge variant="inactive">Unavailable</Badge>;
  if (ready) return <Badge variant="active">● Connected</Badge>;
  if (incomplete) return <Badge variant="pending">Incomplete — webhook consent required</Badge>;
  // Sealed but not yet granted by the owner agent (Tier 1) — distinct from
  // "not configured", which would tell the user to redo work they already did.
  if (pending) return <Badge variant="pending">⏳ Waiting for owner approval</Badge>;
  return <Badge variant="inactive">○ Not configured</Badge>;
}

/**
 * Renders the outcome of a just-completed OAuth round-trip, read from the query
 * string the callback redirected us back with (#1529).
 *
 * The interpretation lives in `readConnectOutcome` — this component only wires
 * it to the URL and renders the result. On success it also nudges the card to
 * re-fetch status, since the credential was sealed server-side while the
 * browser was away at the provider.
 */
function ConnectOutcomeBannerInner({ connectorId, onConnected }: Readonly<{
  connectorId: string;
  onConnected: () => void;
}>) {
  const searchParams = useSearchParams();
  const { connected, errorMessage } = readConnectOutcome(searchParams, connectorId);

  useEffect(() => {
    if (connected) onConnected();
  }, [connected, onConnected]);

  if (connected) {
    return (
      <output className="block mb-4 px-4 py-3 rounded-lg bg-green-500/10 border border-green-500/30 text-sm text-green-300">
        ✅ Connected. Your credentials are sealed — grant the scopes you need below.
      </output>
    );
  }

  if (errorMessage) {
    return (
      <output className="block mb-4 px-4 py-3 rounded-lg bg-red-500/10 border border-red-500/30 text-sm text-red-300">
        {errorMessage}
      </output>
    );
  }

  return null;
}

/**
 * Suspense wrapper — `useSearchParams` needs a boundary above it or the client
 * build bails out of static rendering for the whole route.
 */
function ConnectOutcomeBanner(props: Readonly<{ connectorId: string; onConnected: () => void }>) {
  return (
    <Suspense fallback={null}>
      <ConnectOutcomeBannerInner {...props} />
    </Suspense>
  );
}

/** One scope row inside a ScopeGrantSection. */
function ScopeRow({ scope, isActive, isGranting, isAnyGranting, tokenSealed, onToggle, blocked }: Readonly<{
  scope: ConnectorScope; isActive: boolean; isGranting: boolean;
  isAnyGranting: boolean; tokenSealed: boolean;
  onToggle: (name: string, enable: boolean) => void;
  blocked?: boolean;
}>) {
  const isLocked = scope.releaseClass === 'never';
  // #1679: the credential step gates the scopes that SPEND the credential, not
  // the whole card. A read-only scope that unseals nothing stays grantable with
  // no key in place — otherwise it is structurally hostage to a credential its
  // holder may never want, which is how `discovery:read` ended up ungrantable.
  const credentialBlocked = !tokenSealed && !scope.credentialFree && !isActive;
  let badge: React.ReactNode;
  if (isGranting) badge = <Badge variant="info">Saving…</Badge>;
  else if (isLocked) badge = <Badge variant="inactive">N/A</Badge>;
  else if (isActive) badge = <Badge variant="active">Active</Badge>;
  else badge = (
    <Badge variant="inactive">
      <span className={RELEASE_CLASS_COLOR[scope.releaseClass]}>
        {RELEASE_CLASS_LABEL[scope.releaseClass]}
      </span>
    </Badge>
  );
  return (
    <div className="flex items-center justify-between py-2.5 border-b border-white/5 last:border-0">
      <label
        className={`flex items-center gap-3 min-w-0 ${isLocked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
        aria-label={scope.label}
      >
        <input
          type="checkbox"
          checked={isActive}
          disabled={isLocked || credentialBlocked || isGranting || isAnyGranting || blocked}
          onChange={(e) => { onToggle(scope.name, e.target.checked); }}
          className="w-4 h-4 rounded accent-amber-500 cursor-pointer disabled:cursor-not-allowed"
        />
        <div className="min-w-0">
          <span className={`text-sm font-mono break-all block ${isActive ? 'text-white' : 'text-gray-400'}`}>
            {scope.name}
          </span>
          <span className="text-xs text-gray-600 truncate block">{scope.label}</span>
        </div>
      </label>
      <div className="flex items-center gap-2 shrink-0 ml-2">{badge}</div>
    </div>
  );
}

/** Shared scope-grant section — used by GitHub, Discord, and QuickBooks. */
function ScopeGrantSection({ entry, activeSet, stepNumber, grantingScope, grantError, tokenSealed, noTokenHint, onToggle, requiredScope, blockedScopes, credentialReadyScopes }: Readonly<{
  entry: ConnectorEntry; activeSet: Set<string>; stepNumber: string | number;
  grantingScope: string | null; grantError: string | null;
  tokenSealed: boolean; noTokenHint: string;
  onToggle: (name: string, enable: boolean) => void;
  requiredScope?: string;
  blockedScopes?: ReadonlySet<string>;
  credentialReadyScopes?: ReadonlyMap<string, boolean>;
}>) {
  const hasActive = requiredScope ? activeSet.has(requiredScope) : activeSet.size > 0;
  // Only worth saying when the credential actually blocks something: on a card
  // whose scopes are all credential-free the hint would be a lie (#1679).
  const showNoTokenHint = !tokenSealed && entry.scopes.some((scope) => !scope.credentialFree);
  return (
    <div>
      <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2 mb-3">
        <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-bold ${
          hasActive ? 'bg-green-500/20 text-green-400' : 'bg-amber-500/20 text-amber-400'
        }`}>
          {hasActive ? '✓' : stepNumber}
        </span>
        {'  '}Scope grants
      </h3>
      {grantError && <p className="text-red-400 text-xs mb-2">{grantError}</p>}
      <div className="space-y-1">
        {entry.scopes.map((scope) => (
          <ScopeRow
            key={scope.name}
            scope={scope}
            isActive={activeSet.has(scope.name)}
            isGranting={grantingScope === scope.name}
            isAnyGranting={grantingScope !== null}
            tokenSealed={credentialReadyScopes?.get(scope.name) ?? tokenSealed}
            onToggle={onToggle}
            blocked={blockedScopes?.has(scope.name) && !activeSet.has(scope.name)}
          />
        ))}
      </div>
      {showNoTokenHint && <p className="text-xs text-gray-600 mt-2">{noTokenHint}</p>}
    </div>
  );
}

// ── Non-secret settings section (#1632) ──────────────────────────────────────

/**
 * Editable non-secret settings for a connector, driven entirely by
 * `entry.settings` (#1632).
 *
 * The caller renders it only when `entry.settings` is non-null, so a connector
 * opts in by adding a registry entry — the alternative, an `entry.id === 'warp'`
 * branch, is the exact shape of the bug #1604 removed from this file.
 *
 * Values are read back and shown in plain `type="text"` inputs, which is the
 * whole reason this is separate from the credential step: a setting is a
 * preference the owner needs to *see* to change confidently, while a credential
 * must stay write-only.
 *
 * `onSaved` (#1969) fires after a *successful* save or clear so the parent
 * connector card can re-fetch its own status — without it, a card's model
 * picker / scope toggles that gate on a setting (e.g. the `local` connector's
 * `baseUrl`, #1957) only unlocked after a manual reload. Never called on a
 * failed save: `error` above is the only signal for that case.
 */
function ConnectorSettingsSection({ settings, stepNumber, onSaved, provider }: Readonly<{
  settings: ConnectorSettingsUi;
  stepNumber: string | number;
  onSaved?: () => void;
  provider: string;
}>) {
  // Draft values keyed by field key. Empty string means "no value set".
  const [values, setValues] = useState<Record<string, string>>({});
  // Server-confirmed values, so Save/Clear can tell a real edit from a no-op.
  const [saved, setSaved] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { fields } = settings;
  const { route, disabled, note, orgDid, followUp, showControls } = useProviderSection(provider, 'settings', settings.route);

  const load = useCallback(async () => {
    if (disabled) { setLoading(false); return; }
    setLoading(true);
    try {
      const r = await fetch(route, { headers: sectionHeaders(orgDid), cache: 'no-store' });
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      const data = await r.json() as Record<string, unknown>;
      const next: Record<string, string> = {};
      for (const field of fields) {
        const value = data[field.key];
        next[field.key] = typeof value === 'string' ? value : '';
      }
      setValues(next);
      setSaved(next);
      setError(null);
    } catch (err: unknown) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [route, fields, disabled, orgDid]);

  useEffect(() => { void load(); }, [load]);

  /**
   * Persist one field. An emptied input is a clear (DELETE) rather than a write
   * of the empty string, so "select all, delete, save" does what it looks like.
   */
  async function save(key: string) {
    if (disabled) return;
    const value = (values[key] ?? '').trim();
    setBusyKey(key);
    setError(null);
    try {
      const r = await fetch(route, {
        method: value.length === 0 ? 'DELETE' : 'PUT',
        headers: sectionHeaders(orgDid),
        ...(value.length === 0 ? {} : { body: JSON.stringify({ [key]: value }) }),
      });
      if (!r.ok) {
        const data = await r.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `${r.status} ${r.statusText}`);
      }
      setValues((prev) => ({ ...prev, [key]: value }));
      setSaved((prev) => ({ ...prev, [key]: value }));
      onSaved?.();
    } catch (err: unknown) {
      setError(String(err));
    } finally {
      setBusyKey(null);
    }
  }

  const anySaved = fields.some((field) => (saved[field.key] ?? '').length > 0);

  return (
    <div>
      <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2 mb-3">
        <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-bold ${
          anySaved ? 'bg-green-500/20 text-green-400' : 'bg-white/10 text-gray-500'
        }`}>
          {anySaved ? '✓' : stepNumber}
        </span>
        {' '}Settings
      </h3>

      {loading && <p className="text-gray-500 text-xs">Loading settings…</p>}
      {error && <p className="text-red-400 text-xs mb-2">{error}</p>}
      <ProviderSectionNotice note={note} followUp={followUp} />

      {!loading && (
        <fieldset disabled={disabled} className="space-y-4">
          {fields.map((field) => {
            const value = values[field.key] ?? '';
            const dirty = value.trim() !== (saved[field.key] ?? '');
            return (
              <div key={field.key} className="space-y-2">
                <label htmlFor={`setting-${field.key}`} className="text-sm text-gray-300 block">
                  {field.label}
                </label>
                <input
                  id={`setting-${field.key}`}
                  type="text"
                  value={value}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  placeholder={field.placeholder}
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-amber-500/50 font-mono"
                />
                <p className="text-xs text-gray-700">{field.hint}</p>
                {showControls && <button
                  type="button"
                  onClick={() => { void save(field.key); }}
                  disabled={busyKey !== null || !dirty}
                  className="px-4 py-1.5 bg-white/10 hover:bg-white/20 disabled:opacity-40 text-gray-200 text-sm rounded-lg transition"
                >
                  {busyKey === field.key ? 'Saving…' : 'Save'}
                </button>}
              </div>
            );
          })}
        </fieldset>
      )}
    </div>
  );
}

// ── Dynamic model picker (#1769) ─────────────────────────────────────────────

/** One selectable model, as returned by a connector's `modelsRoute` GET. */
interface ModelOption {
  id: string;
  name: string;
}

/**
 * Dropdown model picker for connectors that declare `entry.modelsRoute`
 * (#1769) — currently Gemini, whose model ids Google retires/renames often
 * enough that a hardcoded default silently went stale (#1764).
 *
 * Distinct from `ConnectorSettingsSection`: the choices come from a live
 * provider call using the owner's own sealed key (`GET modelsRoute`), not a
 * static field the card already knows how to render as a text input.
 */
function ModelPickerSection({ route: personalRoute, stepNumber, provider }: Readonly<{
  route: string;
  stepNumber: string | number;
  provider: string;
}>) {
  const { route, disabled, note, orgDid, followUp, showControls } = useProviderSection(provider, 'models', personalRoute);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [offered, setOffered] = useState<string[]>([]);
  const [canEditOffered, setCanEditOffered] = useState(false);
  const [selected, setSelected] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (disabled) { setLoading(false); return; }
    setLoading(true);
    setError(null);
    try {
      const r = await fetch(route, { headers: sectionHeaders(orgDid), cache: 'no-store' });
      if (!r.ok) {
        const data = await r.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `${r.status} ${r.statusText}`);
      }
      const data = await r.json() as { models?: ModelOption[]; currentModelId?: string | null;
        offeredModelIds?: string[]; canEditOfferedModels?: boolean };
      setModels(Array.isArray(data.models) ? data.models : []);
      setSelected(data.currentModelId ?? '');
      setOffered(data.offeredModelIds ?? []);
      setCanEditOffered(data.canEditOfferedModels === true);
    } catch (err: unknown) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [route, disabled, orgDid]);

  useEffect(() => { void load(); }, [load]);

  async function handleSelect(modelId: string) {
    if (disabled) return;
    setSelected(modelId);
    setSaving(true);
    setError(null);
    try {
      const r = await fetch(route, {
        method: 'PUT',
        headers: sectionHeaders(orgDid),
        body: JSON.stringify({ modelId }),
      });
      if (!r.ok) {
        const data = await r.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `${r.status} ${r.statusText}`);
      }
    } catch (err: unknown) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2 mb-3">
        <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-bold ${
          selected ? 'bg-green-500/20 text-green-400' : 'bg-amber-500/20 text-amber-400'
        }`}>
          {selected ? '✓' : stepNumber}
        </span>
        {' '}Model
      </h3>
      {loading && <p className="text-gray-500 text-xs">Loading models…</p>}
      {error && <p className="text-red-400 text-xs mb-2">{error}</p>}
      <ProviderSectionNotice note={note} followUp={followUp} />
      {!loading && (
        <select
          aria-label="Default model"
          value={selected}
          onChange={(e) => { void handleSelect(e.target.value); }}
          disabled={disabled || saving || !!error || models.length === 0}
          className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-amber-500/50"
        >
          <option value="" disabled>Choose a model…</option>
          {models.map((m) => (
            <option key={m.id} value={m.id}>{m.name}</option>
          ))}
        </select>
      )}
      {!disabled && !loading && !error && models.length === 0 && (
        <p className="text-xs text-gray-600 mt-2">No models available for this key yet.</p>
      )}
      {showControls && <button type="button" disabled={disabled || loading || saving} onClick={() => { void load(); }}
        className="mt-2 text-xs text-gray-400 disabled:opacity-50">Test connection / refresh models</button>}
      {showControls && canEditOffered && !disabled && !loading && !error && <OfferedModels
        models={models} offered={offered} route={route} orgDid={orgDid} onSaved={setOffered} />}
    </div>
  );
}

// ── Shared disconnect hook + component ──────────────────────────────────────────────

/**
 * Encapsulates the disconnect state + handler shared by all connector cards.
 * Deduplicated from the near-identical inline copies that previously lived in
 * each card (#1490 Sonar fix).
 *
 * @param disconnectRoute  The `entry.disconnectRoute` URL, or null when the
 *                         connector has no disconnect route yet (e.g. Gemini).
 *                         Null makes the handler a no-op so the hook can still
 *                         be called unconditionally.
 * @param confirmMessage   Text shown in the browser confirm dialog.
 * @param onSuccess        Called (synchronously) after a successful disconnect;
 *                         typically `() => { void fetchStatus(); }`.
 * @param method           Verb the route expects. Static-secret connectors serve
 *                         seal and revoke from one route, so theirs is DELETE.
 */
function useDisconnect(
  disconnectRoute: string | null,
  confirmMessage: string,
  onSuccess: () => void,
  method: 'POST' | 'DELETE' = 'POST',
  requestOptions?: RequestInit,
) {
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const confirmSlot = useSlotConfirmation();

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function handleDisconnect() {
    if (!disconnectRoute) return;
    setDisconnecting(true);
    setDisconnectError(null);
    try {
      if (!await confirmSlot(confirmMessage)) return;
      const r = await fetch(disconnectRoute, { ...requestOptions, method });
      if (!r.ok) {
        const data = await r.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `${r.status} ${r.statusText}`);
      }
      if (mounted.current) onSuccess();
    } catch (err: unknown) {
      setDisconnectError(String(err));
    } finally {
      setDisconnecting(false);
    }
  }

  return { disconnecting, disconnectError, handleDisconnect };
}

/**
 * Danger-styled disconnect button + error message. Rendered at the bottom of
 * each connector card when credentials are sealed. Shared across all three
 * connector cards to eliminate JSX duplication (#1490 Sonar fix).
 */
function DisconnectSection({ label, disconnecting, disconnectError, onDisconnect }: Readonly<{
  label: string;
  disconnecting: boolean;
  disconnectError: string | null;
  onDisconnect: () => void;
}>) {
  return (
    <div className="pt-3 border-t border-white/5">
      {disconnectError && <p className="text-red-400 text-xs mb-2">{disconnectError}</p>}
      <button
        type="button"
        onClick={onDisconnect}
        disabled={disconnecting}
        className="px-4 py-1.5 bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-400 text-sm rounded-lg transition disabled:opacity-50"
      >
        {disconnecting ? 'Disconnecting…' : label}
      </button>
    </div>
  );
}

// ── GitHub device flow (#1391) ──────────────────────────────────────────

/** Server response from POST /github/api/device/start. */
interface DeviceGrant {
  /** Opaque, DID-bound handle for the pending authorization. Not the device code. */
  ticket: string;
  /** Short code the human types at `verificationUri`. */
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  interval: number;
}

/** Poll states mirrored from the server route (RFC 8628). */
type DevicePollStatus = 'authorized' | 'pending' | 'slow_down' | 'expired' | 'denied';

/** Where the card is in the device round-trip. */
type DeviceStage = 'idle' | 'starting' | 'awaiting' | 'connected' | 'error';

/** Extra pacing added on a `slow_down`, matching the server-side loop. */
const DEVICE_SLOW_DOWN_INCREMENT_MS = 5_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** POST JSON and throw the server's `error` string on a non-2xx. */
async function postJson<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({})) as T & { error?: string };
  if (!r.ok) throw new Error(data.error ?? `${r.status} ${r.statusText}`);
  return data;
}

/**
 * Drive a GitHub device flow from the browser (#1391).
 *
 * The poll loop lives here rather than on the server because a device code can
 * take fifteen minutes to be authorized, and a route handler that blocks that
 * long is not a request. The server exposes one quick tick
 * (`/github/api/device/poll`) and this hook paces the ticks, honouring the
 * provider-supplied `interval` and backing off on `slow_down`.
 *
 * The access token never reaches this code: an `authorized` tick means the
 * server already sealed the bundle, so all the UI does is refresh status.
 */
function useGitHubDeviceConnect(onConnected: () => void) {
  const slot = useConnectionSlot();
  const [stage, setStage] = useState<DeviceStage>('idle');
  const [grant, setGrant] = useState<DeviceGrant | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Flipped on unmount so a loop already in flight stops setting state on a
  // card that is no longer mounted.
  const abandoned = useRef(false);
  useEffect(() => () => { abandoned.current = true; }, []);

  const pollUntilSettled = useCallback(async (ticket: string, intervalSeconds: number) => {
    let waitMs = Math.max(intervalSeconds, 1) * 1000;
    for (;;) {
      await delay(waitMs);
      if (abandoned.current) return;
      const { status } = await postJson<{ status: DevicePollStatus }>(
        slotRoute('/github/api/device/poll', slot), { ticket },
      );
      if (abandoned.current) return;
      if (status === 'authorized') {
        setGrant(null);
        setStage('connected');
        onConnected();
        return;
      }
      if (status === 'expired') {
        throw new Error('That code expired before it was authorized. Start again.');
      }
      if (status === 'denied') {
        throw new Error('Authorization was declined on GitHub.');
      }
      if (status === 'slow_down') waitMs += DEVICE_SLOW_DOWN_INCREMENT_MS;
    }
  }, [onConnected, slot]);

  const start = useCallback(async () => {
    setStage('starting');
    setError(null);
    setGrant(null);
    try {
      const next = await postJson<DeviceGrant>(slotRoute('/github/api/device/start', slot), {});
      if (abandoned.current) return;
      setGrant(next);
      setStage('awaiting');
      await pollUntilSettled(next.ticket, next.interval);
    } catch (err: unknown) {
      if (abandoned.current) return;
      setError(err instanceof Error ? err.message : String(err));
      setStage('error');
    }
  }, [pollUntilSettled, slot]);

  return { stage, grant, error, start };
}

/**
 * Step 2 for device mode: the button that starts the flow, then the user code
 * the human types at github.com/login/device while the card polls.
 */
function GitHubDeviceConnect({ configSealed, onConnected }: Readonly<{
  configSealed: boolean;
  onConnected: () => void;
}>) {
  const { stage, grant, error, start } = useGitHubDeviceConnect(onConnected);
  const busy = stage === 'starting' || stage === 'awaiting';

  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={() => { void start(); }}
        disabled={!configSealed || busy}
        className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition bg-amber-500 hover:bg-amber-600 text-black disabled:bg-white/5 disabled:text-gray-600 disabled:cursor-not-allowed"
      >
        {stage === 'starting' && 'Requesting code…'}
        {stage === 'awaiting' && 'Waiting for authorization…'}
        {stage !== 'starting' && stage !== 'awaiting' && 'Connect with device flow →'}
      </button>

      {!configSealed && <p className="text-xs text-gray-600">Complete step 1 first.</p>}

      {grant && (
        <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3">
          <p className="text-xs text-gray-400">Enter this code at GitHub:</p>
          <p className="text-2xl font-mono tracking-[0.3em] text-white" data-testid="device-user-code">
            {grant.userCode}
          </p>
          <a
            href={grant.verificationUriComplete ?? grant.verificationUri}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-amber-400 hover:text-amber-300 underline break-all"
          >
            {grant.verificationUri}
          </a>
          <p className="text-xs text-gray-600">
            Leave this page open — it finishes on its own once you approve.
          </p>
        </div>
      )}

      {error && <p className="text-red-400 text-xs">{error}</p>}
    </div>
  );
}

/**
 * Step-1 mode picker: which BYO auth path to configure (#1391).
 *
 * Both options are bring-your-own OAuth App — the choice is only about how the
 * owner's app authorizes, never about whose credential is used. Device is
 * marked recommended because it needs no client secret or callback round-trip.
 * GitHub still requires a callback URL when registering either kind of app.
 */
function GitHubFlowSelector({ value, onChange }: Readonly<{
  value: GitHubAuthFlow;
  onChange: (next: GitHubAuthFlow) => void;
}>) {
  const options: ReadonlyArray<{ flow: GitHubAuthFlow; title: string; hint: string }> = [
    {
      flow: 'device',
      title: 'Device flow (recommended)',
      hint: 'Client ID only — no client secret. GitHub still requires a callback URL and “Enable Device Flow” in your OAuth App.',
    },
    {
      flow: 'authorization_code',
      title: 'Manual (client ID + secret + callback)',
      hint: 'Browser redirect to your registered callback URL.',
    },
  ];

  return (
    <fieldset className="space-y-2 pb-1">
      <legend className="text-xs text-gray-500 mb-1">Auth mode</legend>
      {options.map((option) => (
        <label
          key={option.flow}
          htmlFor={`github-auth-flow-${option.flow}`}
          className={`flex gap-3 items-start px-3 py-2 rounded-lg border cursor-pointer transition ${
            value === option.flow
              ? 'border-amber-500/50 bg-amber-500/5'
              : 'border-white/10 hover:border-white/20'
          }`}
        >
          <input
            id={`github-auth-flow-${option.flow}`}
            type="radio"
            name="github-auth-flow"
            aria-label={option.title}
            value={option.flow}
            checked={value === option.flow}
            onChange={() => onChange(option.flow)}
            className="mt-1 accent-amber-500"
          />
          <span className="min-w-0">
            <span className="text-sm text-white block">{option.title}</span>
            <span className="text-xs text-gray-600 block">{option.hint}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/**
 * Step 2 of the GitHub card: whichever connect affordance the configured flow
 * calls for. Device mode polls in place; authorization-code mode leaves for the
 * provider and comes back through /github/api/callback.
 */
function GitHubConnectStep({ entry, flowMode, configSealed, tokenSealed, onConnected }: Readonly<{
  entry: ConnectorEntry;
  flowMode: GitHubAuthFlow;
  configSealed: boolean;
  tokenSealed: boolean;
  onConnected: () => void;
}>) {
  if (tokenSealed) {
    return (
      <div className="flex items-center justify-between text-sm">
        <StatusDot ok={true} label="Account connected" />
        {flowMode === 'device' ? (
          <GitHubDeviceReconnect onConnected={onConnected} />
        ) : (
          <a
            href={connectHref(entry)}
            className="text-xs text-gray-600 hover:text-gray-400 transition"
          >
            Reconnect
          </a>
        )}
      </div>
    );
  }

  if (flowMode === 'device') {
    return <GitHubDeviceConnect configSealed={configSealed} onConnected={onConnected} />;
  }

  return (
    <div className="space-y-2">
      <a
        href={connectHref(entry)}
        className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition ${
          configSealed
            ? 'bg-amber-500 hover:bg-amber-600 text-black'
            : 'bg-white/5 text-gray-600 cursor-not-allowed pointer-events-none'
        }`}
        aria-disabled={!configSealed}
      >
        Connect GitHub Account →
      </a>
      {!configSealed && <p className="text-xs text-gray-600">Complete step 1 first.</p>}
    </div>
  );
}

/**
 * Reconnect affordance for an already-connected device-flow account. Same hook
 * as the first connect — re-authorizing simply re-seals the bundle.
 */
function GitHubDeviceReconnect({ onConnected }: Readonly<{ onConnected: () => void }>) {
  const { stage, grant, error, start } = useGitHubDeviceConnect(onConnected);
  const busy = stage === 'starting' || stage === 'awaiting';

  return (
    <span className="flex items-center gap-2 text-xs">
      {grant && <span className="font-mono text-amber-400">{grant.userCode}</span>}
      {error && <span className="text-red-400">{error}</span>}
      <button
        type="button"
        onClick={() => { void start(); }}
        disabled={busy}
        className="text-xs text-gray-600 hover:text-gray-400 transition disabled:opacity-50"
      >
        {busy ? 'Waiting…' : 'Reconnect'}
      </button>
    </span>
  );
}

// ── GitHub card (interactive: configure → connect → grant) — #1352 ─────────

function GitHubConnectorCard({ entry }: Readonly<{ entry: ConnectorEntry }>) {
  const slot = useConnectionSlot();
  const refreshConnections = useRefreshConnections();
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);

  // Configure form state
  const [showConfigure, setShowConfigure] = useState(false);
  // Device flow is the default: no client secret or callback round-trip.
  // GitHub's app registration still requires a callback URL for either mode.
  const [flowMode, setFlowMode] = useState<GitHubAuthFlow>('device');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [redirectUri, setRedirectUri] = useState('');
  const [callbackUrl, setCallbackUrl] = useState('');
  const [configuring, setConfiguring] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const clientIdRef = useRef<HTMLInputElement>(null);

  // Scope grant state
  const { grantingScope, grantError, handleToggleScope } = useScopeToggle(
    entry.statusEndpoint,
    () => status?.activeScopes ?? [],
    setStatus,
  );

  // Prefill redirectUri from current origin (only in browser)
  useEffect(() => {
    const callback = `${window.location.origin}/github/api/callback`;
    setRedirectUri(callback);
    setCallbackUrl(callback);
  }, []);

  // Adopt the flow the owner already sealed, so a returning auth-code user is
  // not shown the device selector as though they had chosen it.
  const sealedFlow = status?.flow ?? null;
  useEffect(() => {
    if (sealedFlow) setFlowMode(sealedFlow);
  }, [sealedFlow]);

  // Focus first field when form opens
  useEffect(() => {
    if (showConfigure) clientIdRef.current?.focus();
  }, [showConfigure]);

  const fetchStatus = useCallback(async () => {
    setStatusLoading(true);
    setStatusError(null);
    try {
      const r = await fetch(entry.statusEndpoint!);
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      setStatus(await r.json() as GitHubStatus);
    } catch (err: unknown) {
      setStatusError(String(err));
    } finally {
      setStatusLoading(false);
    }
  }, [entry.statusEndpoint]);

  // Background refresh — does not blank the card (no statusLoading = true).
  const refreshStatus = useCallback(async () => {
    try {
      const r = await fetch(entry.statusEndpoint!);
      if (!r.ok) return;
      setStatus(await r.json() as GitHubStatus);
      refreshConnections();
      setStatusError(null);
    } catch { /* non-fatal */ }
  }, [entry.statusEndpoint, refreshConnections]);

  useEffect(() => { fetchStatus(); }, [fetchStatus]);

  const { disconnecting, disconnectError, handleDisconnect } = useDisconnect(
    entry.disconnectRoute!,
    'Disconnect GitHub? This will revoke the grant and delete all sealed credentials.',
    () => { void fetchStatus(); refreshConnections(); },
  );

  const activeSet = new Set(status?.activeScopes ?? []);
  const readyForRead =
    status !== null && status.configSealed && status.tokenSealed && activeSet.has('github:read');

  // ── Step 1: Configure OAuth App ───────────────────────────────────────

  /**
   * Device mode posts `clientId` and nothing else — the route rejects a secret
   * or redirect URI in that mode rather than sealing credentials the flow will
   * never use (#1391).
   */
  function configureBody(): Record<string, string> {
    if (flowMode === 'device') {
      return { flow: 'device', clientId: clientId.trim() };
    }
    return {
      flow: 'authorization_code',
      clientId: clientId.trim(),
      clientSecret: clientSecret.trim(),
      redirectUri: redirectUri.trim(),
    };
  }

  /** Whether the step-1 form has everything the selected mode requires. */
  function configureReady(): boolean {
    if (!clientId.trim()) return false;
    return flowMode === 'device' || Boolean(clientSecret.trim() && redirectUri.trim());
  }

  async function handleConfigure(e: React.FormEvent) {
    e.preventDefault();
    setConfiguring(true);
    setConfigError(null);
    try {
      const r = await fetch(slotRoute('/github/api/configure', slot), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(configureBody()),
      });
      if (!r.ok) {
        const data = await r.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `${r.status} ${r.statusText}`);
      }
      setShowConfigure(false);
      setClientId('');
      setClientSecret('');
      void refreshStatus();
    } catch (err: unknown) {
      setConfigError(String(err));
    } finally {
      setConfiguring(false);
    }
  }

  return (
    <div className="bg-white/5 border border-white/10 rounded-xl p-4 sm:p-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 mb-6">
        <div className="flex items-center gap-3">
          <span className="text-3xl">{entry.icon}</span>
          <div>
            <h2 className="text-lg font-semibold text-white">{entry.name}</h2>
            <p className="text-sm text-gray-400">{entry.description}</p>
          </div>
        </div>
        <ConnectorStatusBadge
          loading={statusLoading}
          error={!!statusError}
          ready={readyForRead}
          pending={status?.credentialPending}
        />
      </div>

      <ConnectOutcomeBanner connectorId={entry.id} onConnected={refreshStatus} />

      {statusLoading && <p className="text-gray-500 text-sm">Loading status…</p>}
      {statusError && <p className="text-red-400 text-sm">Could not load status: {statusError}</p>}

      {!statusLoading && !statusError && status && (
        <div className="space-y-6">

          {/* ── Step 1: Configure OAuth App ── */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2">
                <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-bold ${
                  status.configSealed ? 'bg-green-500/20 text-green-400' : 'bg-amber-500/20 text-amber-400'
                }`}>
                  {status.configSealed ? '✓' : '1'}
                </span>
                {' '}OAuth App
              </h3>
              {status.configSealed && !showConfigure && (
                <button
                  type="button"
                  onClick={() => setShowConfigure(true)}
                  className="text-xs text-gray-600 hover:text-gray-400 transition"
                >
                  Update
                </button>
              )}
            </div>

            {!status.configSealed || showConfigure ? (
              <form onSubmit={(e) => { void handleConfigure(e); }} className="space-y-2">
                <GitHubFlowSelector value={flowMode} onChange={setFlowMode} />
                <GitHubSetupChecklist key={flowMode} flow={flowMode} callbackUrl={callbackUrl} />
                <input
                  ref={clientIdRef}
                  type="text"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder="OAuth App Client ID"
                  required
                  className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-amber-500/50"
                />
                {flowMode === 'authorization_code' && (
                  <>
                    <input
                      type="password"
                      value={clientSecret}
                      onChange={(e) => setClientSecret(e.target.value)}
                      placeholder="Client Secret"
                      required
                      className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-amber-500/50"
                    />
                    <input
                      type="url"
                      value={redirectUri}
                      onChange={(e) => setRedirectUri(e.target.value)}
                      placeholder="Redirect URI"
                      required
                      className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-amber-500/50"
                    />
                  </>
                )}
                {configError && <p className="text-red-400 text-xs">{configError}</p>}
                <div className="flex gap-2 pt-1">
                  <button
                    type="submit"
                    disabled={configuring || !configureReady()}
                    className="px-4 py-1.5 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-black text-sm font-medium rounded-lg transition"
                  >
                    {configuring ? 'Saving…' : configSaveButtonLabel(status.configSealed)}
                  </button>
                  {showConfigure && (
                    <button
                      type="button"
                      onClick={() => { setShowConfigure(false); setConfigError(null); }}
                      className="px-4 py-1.5 bg-white/5 hover:bg-white/10 text-gray-400 text-sm rounded-lg transition"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            ) : (
              <div className="flex items-center gap-2 text-sm">
                <StatusDot
                  ok={true}
                  label={
                    flowMode === 'device'
                      ? 'OAuth App config sealed (device flow)'
                      : 'OAuth App config sealed'
                  }
                />
              </div>
            )}
          </div>

          {/* ── Step 2: Connect GitHub Account ── */}
          <div>
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2 mb-3">
              <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-bold ${
                status.tokenSealed ? 'bg-green-500/20 text-green-400' : 'bg-amber-500/20 text-amber-400'
              }`}>
                {status.tokenSealed ? '✓' : '2'}
              </span>
              {' '}GitHub Account
            </h3>

            <GitHubConnectStep
              entry={entry}
              flowMode={flowMode}
              configSealed={status.configSealed}
              tokenSealed={status.tokenSealed}
              onConnected={refreshStatus}
            />
            {status.tokenSealed && <GitHubOrgAccessNote clientId={status.clientId} />}
            {status.oauthWorkflowPermission === 'missing' && (
              <p className="text-xs text-amber-400 mt-2">
                This OAuth connection is missing GitHub&apos;s workflow permission. Reconnect and approve repo + workflow to push changes to .github/workflows/. Existing repository access still works.
              </p>
            )}
            {status.oauthWorkflowPermission === 'unknown' && (
              <p className="text-xs text-amber-400 mt-2">
                This OAuth connection&apos;s workflow permission could not be verified. Reconnect and approve repo + workflow before pushing changes to .github/workflows/.
              </p>
            )}
          </div>

          {/* ── Step 3: Grant scopes ── */}
          <ScopeGrantSection
            entry={entry}
            activeSet={activeSet}
            stepNumber={3}
            grantingScope={grantingScope}
            grantError={grantError}
            tokenSealed={status.tokenSealed}
            noTokenHint="Connect your account (step 2) to enable scope grants."
            onToggle={(name, enable) => { void handleToggleScope(name, enable); }}
          />

          {/* External MCP/OAuth-client grant pointer (#2308) */}
          <ExternalGrantPointer count={status.externalGrantClientCount} channel={entry.channel} />

          {/* Asset anchor */}
          {status.manifestAssetId && (
            <div className="text-xs text-gray-700 font-mono truncate pt-1 border-t border-white/5" title="Scope-manifest asset ID">
              manifest: {status.manifestAssetId}
            </div>
          )}

          {/* Disconnect */}
          {(status.configSealed || status.tokenSealed) && (
            <DisconnectSection
              label="Disconnect GitHub"
              disconnecting={disconnecting}
              disconnectError={disconnectError}
              onDisconnect={() => { void handleDisconnect(); }}
            />
          )}
        </div>
      )}
    </div>
  );
}

// ── Credential-paste card (token-paste + static-secret) — #1604 ──────────────────────────

/**
 * Copy fallback for a paste-style connector whose registry entry omits
 * `credentialUi`. The dispatch guard test requires every paste-style entry to
 * declare it, so this only keeps the component total — it is not a licence to
 * skip the registry copy.
 */
function credentialCopy(entry: ConnectorEntry): CredentialUiCopy {
  return entry.credentialUi ?? {
    label: 'Credential',
    placeholder: `${entry.name} credential`,
    hint: 'Sealed server-side and never returned.',
  };
}

function oauthConfigReady(guided: boolean | undefined, clientId: string, clientSecret: string, redirectUri: string): boolean {
  return Boolean(clientId.trim() && clientSecret.trim() && (!guided || redirectUri.trim()));
}

/**
 * Confirm text for disconnecting a paste-style connector.
 *
 * Every paste-style connector's disconnect revokes the sealed credential's
 * delegation grant, which crypto-erases the wrapped field key and cuts off
 * access immediately. Some (e.g. Discord) also tombstone the underlying vault
 * entry as part of the same request; others (e.g. Gemini, Anthropic, GCP,
 * Warp — #1720) deliberately leave the sealed ciphertext in place so the owner
 * can restore access by re-granting without re-pasting the credential. The
 * dialog only promises what is true for every one of them: access is revoked.
 */
function disconnectConfirmMessage(entry: ConnectorEntry, credentialLabel: string): string {
  return `Disconnect ${entry.name}? This revokes access to the sealed ${credentialLabel} immediately.`;
}

function CredentialPasswordInput({ id, label, value, onChange, placeholder }: Readonly<{
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}>) {
  return (
    <input
      id={id}
      type="password"
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      required
      autoComplete="off"
      className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-amber-500/50 font-mono"
    />
  );
}

/**
 * Card for connectors whose credential is pasted in-app rather than collected
 * through an OAuth redirect: `ingestionPattern` of `'token-paste'` (Discord,
 * Gemini) or `'static-secret'` (Warp).
 *
 * Generalised from the old `DiscordConnectorCard`, which was reachable only via
 * an `entry.id === 'discord'` dispatcher branch — the omission that left Gemini
 * (#1432) and Warp (#1428) rendering "Coming soon" against live backends. Every
 * per-connector difference is now read from the registry entry:
 *   - copy            → `entry.credentialUi`
 *   - seal route      → `entry.tokenRoute`, body key from `credentialBodyKey`
 *   - disconnect      → `entry.disconnectRoute` + verb from `disconnectMethod`;
 *                       hidden entirely when the connector has no such route
 *   - sealed boolean  → normalised by `credentialSealed`
 */
function WebhookSecretSetup({ route, onSaved, onReady }: Readonly<{
  route: string; onSaved: () => void; onReady: (ready: boolean) => void;
}>) {
  const [setup, setSetup] = useState<{
    webhookUrl?: string | null; webhookSecretSealed?: boolean; webhookEvents?: string[];
  } | null>(null);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const response = await fetch(route);
    if (!response.ok) throw new Error('Could not load webhook setup');
    const data = await response.json();
    setSetup(data);
    onReady(data.webhookSecretSealed === true);
  }, [route, onReady]);
  useEffect(() => { void load().catch(() => setError('Could not load webhook setup')); }, [load]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      validateStripeWebhookSecret(secret);
      const response = await fetch(route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhookSecret: secret.trim() }),
      });
      if (!response.ok) throw new Error('Could not seal webhook signing secret');
      setSecret('');
      await load();
      onSaved();
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not seal webhook signing secret');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2" aria-label="Stripe webhook setup">
      <h3 className="text-sm text-white">Webhook signing secret</h3>
      <StatusDot ok={setup?.webhookSecretSealed === true}
        label={setup?.webhookSecretSealed ? 'Webhook signing secret sealed' : 'Webhook signing secret missing'} />
      {setup?.webhookUrl && (
        <>
          <p className="text-xs text-gray-400">Create an endpoint in Stripe Dashboard → Developers → Webhooks using this URL:</p>
          <code className="block text-xs text-amber-300 break-all">{setup.webhookUrl}</code>
          <p className="text-xs text-gray-400">Subscribe to: {setup.webhookEvents?.join(', ')}. Paste that endpoint&apos;s signing secret below. Replace it here after a rotation; your keys need not be entered again.</p>
        </>
      )}
      <form onSubmit={(event) => { void save(event); }} className="space-y-2">
        <CredentialPasswordInput label="Webhook signing secret" value={secret} onChange={setSecret} placeholder="Stripe signing secret (whsec_…)" />
        {error && <p className="text-red-400 text-xs">{error}</p>}
        <button type="submit" disabled={busy || !secret.trim() || !setup?.webhookUrl}
          className="px-4 py-1.5 bg-amber-500 text-black text-sm rounded-lg disabled:opacity-50">
          {busy ? 'Sealing…' : 'Seal webhook signing secret'}
        </button>
      </form>
    </section>
  );
}

/** Webhook setup needs the owner's explicit grant independently of sealed credentials. */
function WebhookConsentNotice({ scope, credentialsReady }: Readonly<{
  scope: string; credentialsReady: boolean;
}>) {
  return (
    <output className="block border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-300">
      <span className="block font-medium">Grant {scope} to receive webhooks.</span>
      <span className="block text-xs mt-1">
        Enable the {scope} scope below with your owner consent. Sealing credentials does not grant it automatically.
      </span>
      {credentialsReady && (
        <span className="block text-xs mt-1">
          Credentials are sealed, but webhook deliveries return HTTP 503 connector_unavailable until this grant is active.
        </span>
      )}
    </output>
  );
}

function credentialReadiness(entry: ConnectorEntry, status: CredentialPasteStatus | null, webhookReady: boolean) {
  const ui = credentialCopy(entry);
  const activeSet = new Set(status?.activeScopes ?? []);
  const sealed = status !== null && credentialSealed(status);
  const additionalMissing = !!ui.additionalField && status?.[ui.additionalField.sealedFlag] !== true;
  // Ordinary paste connectors can act with any active scope. Webhook connectors
  // specifically need their channel's events grant, not an unrelated capability.
  const requiredScope = ui.webhookSetup ? `${entry.channel}:events` : undefined;
  const scopesReady = requiredScope ? activeSet.has(requiredScope) : activeSet.size > 0;
  const credentialsReady = sealed && !additionalMissing && (!ui.webhookSetup || webhookReady);
  return { activeSet, sealed, additionalMissing, requiredScope, scopesReady, credentialsReady, ready: credentialsReady && scopesReady };
}

function PersonalCredentialSection({ entry, sealed, additionalMissing, onSaved }: Readonly<{
  entry: ConnectorEntry; sealed: boolean; additionalMissing: boolean; onSaved: () => void;
}>) {
  const ui = credentialCopy(entry);
  const additionalField = ui.additionalField;
  // Credential paste state
  const [credentialInput, setCredentialInput] = useState('');
  const [additionalInput, setAdditionalInput] = useState('');
  const [sealing, setSealing] = useState(false);
  const [sealError, setSealError] = useState<string | null>(null);
  const [showCredentialInput, setShowCredentialInput] = useState(false);
  const sealActionLabel = sealed ? 'Replace' : 'Seal';
  const credentialLabel = additionalField ? `${entry.name} keys` : ui.label;
  const sealButtonLabel = sealing ? 'Sealing…' : `${sealActionLabel} ${credentialLabel}`;

  async function handleSealCredential(e: React.FormEvent) {
    e.preventDefault();
    setSealing(true);
    setSealError(null);
    try {
      if (additionalField?.validation === 'stripe-key-pair') {
        validateStripeCredentialPair(credentialInput.trim(), additionalInput.trim());
      }
      const r = await fetch(entry.tokenRoute!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          [credentialBodyKey(entry)]: credentialInput.trim(),
          ...(additionalField && { [additionalField.key]: additionalInput.trim() }),
        }),
      });
      if (!r.ok) {
        const data = await r.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `${r.status} ${r.statusText}`);
      }
      setCredentialInput('');
      setAdditionalInput('');
      setShowCredentialInput(false);
      onSaved();
    } catch (err: unknown) {
      setSealError(String(err));
    } finally {
      setSealing(false);
    }
  }

  return (
<div>
            {additionalMissing && (
              <output className="block text-amber-400 text-sm mb-3">{additionalField?.missingLabel}. Seal both keys below to enable card payments.</output>
            )}
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2">
                <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-bold ${
                  sealed ? 'bg-green-500/20 text-green-400' : 'bg-amber-500/20 text-amber-400'
                }`}>
                  {sealed ? '✓' : '1'}
                </span>
                {' '}{ui.label}
              </h3>
              {sealed && !showCredentialInput && !additionalMissing && (
                <button type="button"
                  onClick={() => setShowCredentialInput(true)}
                  className="text-xs text-gray-600 hover:text-gray-400 transition"
                >
                  Replace
                </button>
              )}
            </div>

            {!sealed || showCredentialInput || additionalMissing ? (
              <form onSubmit={(e) => { void handleSealCredential(e); }} className="space-y-2">
                <CredentialPasswordInput
                  label={ui.label}
                  value={credentialInput}
                  onChange={setCredentialInput}
                  placeholder={ui.placeholder}
                />
                <p className="text-xs text-gray-700">{ui.hint}</p>
                {additionalField && (
                  <div className="space-y-2">
                    <label htmlFor={`${entry.id}-additional-credential`} className="block text-xs text-gray-400">
                      {additionalField.label}
                    </label>
                    <CredentialPasswordInput
                      id={`${entry.id}-additional-credential`}
                      label={additionalField.label}
                      value={additionalInput}
                      onChange={setAdditionalInput}
                      placeholder={additionalField.placeholder}
                    />
                    <p className="text-xs text-gray-700">{additionalField.hint}</p>
                  </div>
                )}
                {sealError && <p className="text-red-400 text-xs">{sealError}</p>}
                <div className="flex gap-2 pt-1">
                  <button
                    type="submit"
                    disabled={sealing || !credentialInput.trim() || !!(additionalField && !additionalInput.trim())}
                    className="px-4 py-1.5 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-black text-sm font-medium rounded-lg transition"
                  >
                    {sealButtonLabel}
                  </button>
                  {showCredentialInput && (
                    <button type="button" onClick={() => { setShowCredentialInput(false); setSealError(null); }}
                      className="px-4 py-1.5 bg-white/5 hover:bg-white/10 text-gray-400 text-sm rounded-lg transition">
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            ) : (
              <div className="space-y-2">
                <StatusDot ok={true} label={`${ui.label} sealed`} />
                {additionalField && <StatusDot ok={true} label={`${additionalField.label} sealed`} />}
              </div>
            )}
          </div>
  );
}

function ProviderConfigurationSections({ entry, sealed, onSaved, onBillingReady }: Readonly<{
  entry: ConnectorEntry; sealed: boolean; onSaved: () => void; onBillingReady: (ready: boolean) => void;
}>) {
  const mode = useConnectorMode();
  return <>
          {entry.settings && (
            <ConnectorSettingsSection provider={entry.id} settings={entry.settings} stepNumber={2} onSaved={onSaved} />
          )}

          {/*
            ── Step (optional): model picker (#1769) ──
            Only once the credential is sealed — the route needs the owner's
            own key to ask the provider which models it can use.
          */}
          {entry.modelsRoute && (sealed || mode.kind === 'org') && (
            <ModelPickerSection key={String(sealed)}
              provider={entry.id}
              route={entry.modelsRoute}
              stepNumber={entry.settings ? 3 : 2}
            />
          )}

          {entry.billingCredential && (
            <BillingCredentialSection provider={entry.id} credential={entry.billingCredential} onReady={onBillingReady} />
          )}
          {!entry.modelsRoute && (
            <section aria-label="Connection test" className="space-y-2">
              <h3 className="text-sm text-white">Connection test</h3>
              {(mode.kind === 'personal' || mode.canManage) && <button type="button" disabled className="text-xs text-gray-500">Test connection</button>}
              <ProviderSectionNotice note="No read-only provider probe is configured for this connector; loaded status is not a provider test."
                followUp={ORG_PROVIDER_PARITY_URL} />
            </section>
          )}
  </>;
}

function OrgProviderCredentialSetup({ entry, canManage }: Readonly<{ entry: ConnectorEntry; canManage: boolean }>) {
  const ui = credentialCopy(entry);
  const additionalField = ui.additionalField;
  if (!additionalField && !ui.webhookSetup && !['gcp', 'local'].includes(entry.id)) return null;
  return (
    <fieldset disabled aria-label="Provider credential setup" className="space-y-2">
              <legend className="text-sm text-white">Provider credential setup</legend>
              <p className="text-xs text-gray-400">{ui.hint}</p>
              {canManage && additionalField && <CredentialPasswordInput label={additionalField.label} value="" onChange={() => {}} placeholder={additionalField.placeholder} />}
              {ui.webhookSetup && <p className="text-xs text-gray-400">Webhook URL, events and signing-secret setup require provider-specific org custody.</p>}
              <ProviderSectionNotice note="Disabled: this opaque org service key does not configure these fields."
                followUp={ORG_PROVIDER_PARITY_URL} />
            </fieldset>
  );
}

function CredentialPasteConnectorCard({ entry }: Readonly<{ entry: ConnectorEntry }>) {
  const mode = useConnectorMode();
  const orgMode = mode.kind === 'org' ? mode : null;
  const scopeAccess = useProviderSection(entry.id, 'scopes', entry.statusEndpoint ?? '');
  const [orgReady, setOrgReady] = useState(false);
  const [status, setStatus] = useState<CredentialPasteStatus | null>(orgMode ? { manifestAssetId: null, activeScopes: [], validScopes: [] } : null);
  const [statusLoading, setStatusLoading] = useState(!orgMode);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [webhookReady, setWebhookReady] = useState(false);
  const [billingReady, setBillingReady] = useState(false);

  const ui = credentialCopy(entry);

  const fetchStatus = useCallback(async () => {
    setStatusLoading(scopeAccess.orgDid === null);
    setStatusError(null);
    try {
      if (scopeAccess.disabled) {
        setStatus({ manifestAssetId: null, activeScopes: [], validScopes: [] });
        return;
      }
      const r = await fetch(scopeAccess.route, { headers: sectionHeaders(scopeAccess.orgDid), cache: 'no-store' });
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      setStatus(await r.json() as CredentialPasteStatus);
    } catch (err: unknown) {
      setStatusError(String(err));
    } finally {
      setStatusLoading(false);
    }
  }, [scopeAccess.route, scopeAccess.disabled, scopeAccess.orgDid]);

  const refreshStatus = useCallback(async () => {
    try {
      if (scopeAccess.disabled) {
        setStatus({ manifestAssetId: null, activeScopes: [], validScopes: [] });
        return;
      }
      const r = await fetch(scopeAccess.route, { headers: sectionHeaders(scopeAccess.orgDid), cache: 'no-store' });
      if (!r.ok) return;
      setStatus(await r.json() as CredentialPasteStatus);
      setStatusError(null);
    } catch { /* non-fatal */ }
  }, [scopeAccess.route, scopeAccess.disabled, scopeAccess.orgDid]);

  useEffect(() => { fetchStatus(); }, [fetchStatus]);

  const { disconnecting, disconnectError, handleDisconnect } = useDisconnect(
    entry.disconnectRoute,
    disconnectConfirmMessage(entry, ui.label),
    () => { void fetchStatus(); },
    disconnectMethod(entry),
  );

  // Scope grant state
  const { grantingScope, grantError, handleToggleScope } = useScopeToggle(
    scopeAccess.route,
    () => status?.activeScopes ?? [],
    setStatus,
    scopeAccess.orgDid,
  );

  const { activeSet, sealed: personalSealed, additionalMissing, requiredScope, scopesReady, credentialsReady, ready: personalReady } =
    credentialReadiness(entry, status, webhookReady);
  const sealed = orgMode ? orgReady : personalSealed;
  const ready = orgMode ? orgReady : personalReady;

  return (
    <article aria-label={orgMode ? `${entry.name} org service key` : `${entry.name} connector`}
      className="bg-white/5 border border-white/10 rounded-xl p-4 sm:p-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 mb-6">
        <div className="flex items-center gap-3">
          <span className="text-3xl">{entry.icon}</span>
          <div>
            <h2 className="text-lg font-semibold text-white">{entry.name}</h2>
            <p className="text-sm text-gray-400">{entry.description}</p>
          </div>
        </div>
        <ConnectorStatusBadge
          loading={statusLoading}
          error={!!statusError}
          ready={ready}
          pending={status?.credentialPending}
          incomplete={!!requiredScope && credentialsReady && !scopesReady}
        />
      </div>

      {statusLoading && <p className="text-gray-500 text-sm">Loading status…</p>}
      {statusError && <p className="text-red-400 text-sm">Could not load status: {statusError}</p>}

      {!statusLoading && (!statusError || orgMode) && status && (
        <div className="space-y-6">

          {!orgMode && requiredScope && !scopesReady && (
            <WebhookConsentNotice scope={requiredScope} credentialsReady={credentialsReady} />
          )}

          {/* ── Step 1: the credential ── */}
          {orgMode ? <OrgCredentialSection entry={entry} mode={orgMode} onReady={setOrgReady} /> : <PersonalCredentialSection entry={entry} sealed={sealed} additionalMissing={additionalMissing} onSaved={refreshStatus} />}

          {/*
            ── Step 2 (optional): non-secret settings ──
            Present only for connectors that declare `settings` (#1632), which
            shifts scope grants to step 3 for those and leaves it at 2 otherwise.
          */}
          <ProviderConfigurationSections entry={entry} sealed={sealed} onSaved={refreshStatus} onBillingReady={setBillingReady} />
          {/* ── Scope grants ── */}
          {!orgMode && ui.webhookSetup && sealed && !additionalMissing && entry.tokenRoute && (
            <WebhookSecretSetup route={entry.tokenRoute} onSaved={() => { void refreshStatus(); }} onReady={setWebhookReady} />
          )}
          {orgMode && <OrgProviderCredentialSetup entry={entry} canManage={orgMode.canManage} />}
          <fieldset disabled={scopeAccess.disabled}>
          <ProviderSectionNotice note={scopeAccess.note} followUp={scopeAccess.followUp} />
          <ScopeGrantSection
            entry={entry}
            activeSet={activeSet}
            stepNumber={(entry.settings ? 1 : 0) + (entry.modelsRoute && sealed ? 1 : 0) + 2}
            grantingScope={grantingScope}
            grantError={grantError}
            tokenSealed={sealed}
            credentialReadyScopes={entry.billingCredential ? new Map([[entry.billingCredential.scope, billingReady]]) : undefined}
            noTokenHint={`Seal your ${ui.label} (step 1) to enable scope grants.`}
            requiredScope={requiredScope}
            onToggle={(name, enable) => { if (!scopeAccess.disabled) void handleToggleScope(name, enable); }}
          />

          </fieldset>

          {status.manifestAssetId && (
            <div className="text-xs text-gray-700 font-mono truncate pt-1 border-t border-white/5" title="Scope-manifest asset ID">
              manifest: {status.manifestAssetId}
            </div>
          )}

          {/* Disconnect — only for connectors that expose a disconnect route. */}
          {!orgMode && sealed && entry.disconnectRoute && (
            <DisconnectSection
              label={`Disconnect ${entry.name}`}
              disconnecting={disconnecting}
              disconnectError={disconnectError}
              onDisconnect={() => { void handleDisconnect(); }}
            />
          )}
        </div>
      )}
    </article>
  );
}

// ── Shared OAuth connector card (Pattern A) ─ GitHub's own card predates this
// factory and keeps its extra device-flow/PAT-fallback complexity separate;
// QuickBooks and Google Workspace are structurally identical apart from copy
// strings and QuickBooks' one extra `environment` field ──────────────────────────

/** Copy strings that differ between the two `createOAuthConnectorCard` instances. */
interface OAuthConnectorCardCopy {
  /** Step-1 heading, e.g. `'OAuth App (Intuit)'` | `'OAuth Client (Google Cloud Console)'`. */
  configStepLabel: string;
  /** Sealed-state label under step 1, e.g. `'Intuit app config sealed'`. */
  configSealedLabel: string;
  /** Step-2 heading, e.g. `'QuickBooks Account'` | `'Google Account'`. */
  accountStepLabel: string;
  /** Connect-button label, e.g. `'Connect QuickBooks Account →'`. */
  connectLabel: string;
  /** Disconnect-button label, e.g. `'Disconnect QuickBooks'`. */
  disconnectLabel: string;
  /** Confirm-dialog copy for the disconnect action. */
  disconnectConfirmMessage: string;
}

/**
 * Hook for one extra config field beyond the base `clientId` / `clientSecret`
 * / `redirectUri` triple every OAuth card seals — QuickBooks' `environment`
 * picker is the only current user. Omit entirely for connectors with nothing
 * extra to configure (Google).
 */
interface OAuthConnectorCardExtraField<TExtra> {
  initial: TExtra;
  /** Render the extra field(s) inside the step-1 form. */
  render(value: TExtra, setValue: Dispatch<SetStateAction<TExtra>>): React.ReactNode;
  /** Merge the extra value into the configure POST body. */
  toBody(value: TExtra): Record<string, unknown>;
}

interface OAuthConnectorCardOptions<TExtra = undefined> {
  guidedGoogleSetup?: boolean;
  /** POST route that seals `{ clientId, clientSecret, redirectUri, ...extra }`. */
  configureRoute: string;
  /** Callback path appended to `window.location.origin` to prefill the default redirect URI. */
  callbackPath: string;
  /** Optional required scope; otherwise any declared granted scope marks the card connected. */
  readyScope?: string;
  copy: OAuthConnectorCardCopy;
  extra?: OAuthConnectorCardExtraField<TExtra>;
}

function googleSetupUi(guided: boolean | undefined, view: GoogleSetupView | null) {
  return {
    configureId: guided ? 'google-oauth-configure' : undefined,
    connectId: guided ? 'google-account-connect' : undefined,
    clientIdType: guided ? 'password' : 'text',
    credentialAutocomplete: guided ? 'new-password' : undefined,
    configureStep: guided ? '5' : '1',
    connectStep: guided ? '6' : '2',
    scopeStep: guided ? 6 : 3,
    connectPrerequisite: guided
      ? 'Import the OAuth client into this identity vault first.'
      : 'Complete step 1 first.',
    blockedScopes: guided && !view?.businessProfileAvailable
      ? new Set(['google:business-profile:read']) : undefined,
  };
}

/**
 * Build a Pattern A (OAuth) connector card. Extracted from the near-identical
 * `QuickBooksConnectorCard` / `GoogleConnectorCard` literals (#2144 review) —
 * every OAuth connector after GitHub is a one-call registration here rather
 * than a ~185-line clone.
 */
function createOAuthConnectorCard<TExtra = undefined>(
  opts: Readonly<OAuthConnectorCardOptions<TExtra>>,
): (props: Readonly<{ entry: ConnectorEntry }>) => React.ReactElement {
  return function OAuthConnectorCard({ entry }: Readonly<{ entry: ConnectorEntry }>) {
    const slot = useConnectionSlot();
    const refreshConnections = useRefreshConnections();
    const [status, setStatus] = useState<OAuthConnectorStatus | null>(null);
    const [statusLoading, setStatusLoading] = useState(true);
    const [statusError, setStatusError] = useState<string | null>(null);
    const [googleSetup, setGoogleSetup] = useState<GoogleSetupView | null>(null);
    const [setupRevision, setSetupRevision] = useState(0);
    const setupUi = googleSetupUi(opts.guidedGoogleSetup, googleSetup);

    const [showConfigure, setShowConfigure] = useState(false);
    const [clientId, setClientId] = useState('');
    const [clientSecret, setClientSecret] = useState('');
    const [redirectUri, setRedirectUri] = useState('');
    const [extraValue, setExtraValue] = useState<TExtra>(opts.extra?.initial as TExtra);
    const [configuring, setConfiguring] = useState(false);
    const [configError, setConfigError] = useState<string | null>(null);
    const configReady = oauthConfigReady(opts.guidedGoogleSetup, clientId, clientSecret, redirectUri);

    useEffect(() => { setRedirectUri(`${window.location.origin}${opts.callbackPath}`); }, []);

    const fetchStatus = useCallback(async () => {
      setStatusLoading(true); setStatusError(null);
      try {
        const r = await fetch(entry.statusEndpoint!);
        if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
        setStatus(await r.json() as OAuthConnectorStatus);
      } catch (err: unknown) { setStatusError(String(err)); }
      finally { setStatusLoading(false); }
    }, [entry.statusEndpoint]);

    const refreshStatus = useCallback(async () => {
      try {
        const r = await fetch(entry.statusEndpoint!);
        if (!r.ok) return;
        setStatus(await r.json() as OAuthConnectorStatus);
        setSetupRevision((current) => current + 1);
        refreshConnections();
        setStatusError(null);
      } catch { /* non-fatal */ }
    }, [entry.statusEndpoint, refreshConnections]);

    useEffect(() => { fetchStatus(); }, [fetchStatus]);

    const { disconnecting, disconnectError, handleDisconnect } = useDisconnect(
      entry.disconnectRoute!,
      `${opts.copy.disconnectConfirmMessage}\nConnection slot: ${slot}.`,
      () => { void fetchStatus(); refreshConnections(); },
    );

    const { grantingScope, grantError, handleToggleScope } = useScopeToggle(
      entry.statusEndpoint,
      () => status?.activeScopes ?? [],
      setStatus,
    );

    const activeSet = new Set(status?.activeScopes ?? []);
    const scopesReady = opts.readyScope
      ? activeSet.has(opts.readyScope)
      : entry.scopes.some((scope) => activeSet.has(scope.name));
    const readyForRead = status !== null && status.configSealed && status.tokenSealed && scopesReady;

    async function handleConfigure(e: React.FormEvent) {
      e.preventDefault();
      if (opts.guidedGoogleSetup && !configReady) return;
      setConfiguring(true); setConfigError(null);
      try {
        const r = await fetch(slotRoute(opts.configureRoute, slot), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: clientId.trim(), clientSecret: clientSecret.trim(), redirectUri: redirectUri.trim(),
            ...(opts.extra ? opts.extra.toBody(extraValue) : {}),
          }),
        });
        if (!r.ok) { const d = await r.json().catch(() => ({})) as { error?: string }; throw new Error(d.error ?? `${r.status}`); }
        setShowConfigure(false); setClientId(''); setClientSecret('');
        void refreshStatus();
      } catch (err: unknown) { setConfigError(String(err)); }
      finally { setConfiguring(false); }
    }

    return (
      <div className="bg-white/5 border border-white/10 rounded-xl p-4 sm:p-6">
        <div className={`flex flex-wrap items-start justify-between gap-3 ${entry.custodyNotice ? 'mb-4' : 'mb-6'}`}>
          <div className="flex items-center gap-3">
            <span className="text-3xl">{entry.icon}</span>
            <div><h2 className="text-lg font-semibold text-white">{entry.name}</h2>
              <p className="text-sm text-gray-400">{entry.description}</p></div>
          </div>
          <ConnectorStatusBadge
            loading={statusLoading}
            error={!!statusError}
            ready={readyForRead}
            pending={status?.credentialPending}
          />
        </div>

        {/* Custody disclosure (#2144) — verbatim, said plainly rather than implied, when the connector declares one. */}
        {entry.custodyNotice && (
          <p className="text-xs text-amber-300/90 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2 mb-6">
            {entry.custodyNotice}
          </p>
        )}

        <ConnectOutcomeBanner connectorId={entry.id} onConnected={refreshStatus} />
        {opts.guidedGoogleSetup && (
          <GoogleSetupChecklist slot={slot}
            revision={`${status?.configSealed}:${status?.tokenSealed}:${setupRevision}`}
            onChange={setGoogleSetup} />
        )}

        {statusLoading && <p className="text-gray-500 text-sm">Loading status…</p>}
        {statusError && <p className="text-red-400 text-sm">Could not load status: {statusError}</p>}

        {!statusLoading && !statusError && status && (
          <div className="space-y-6">
            {/* Step 1: Configure OAuth App */}
            <div id={setupUi.configureId}>
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2">
                  <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-bold ${
                    status.configSealed ? 'bg-green-500/20 text-green-400' : 'bg-amber-500/20 text-amber-400'}`}>
                    {status.configSealed ? '✓' : setupUi.configureStep}
                  </span>
                  {' '}{opts.copy.configStepLabel}
                </h3>
                {status.configSealed && !showConfigure && (
                  <button type="button" onClick={() => setShowConfigure(true)} className="text-xs text-gray-600 hover:text-gray-400 transition">Update</button>
                )}
              </div>
              {!status.configSealed || showConfigure ? (
                <form onSubmit={(e) => { void handleConfigure(e); }} className="space-y-2">
                  <input type={setupUi.clientIdType} autoComplete={setupUi.credentialAutocomplete} aria-label="OAuth client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="Client ID" required
                    className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-amber-500/50" />
                  <input type="password" autoComplete={setupUi.credentialAutocomplete} aria-label="OAuth client secret" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} placeholder="Client Secret" required
                    className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-amber-500/50" />
                  <input type="url" aria-label="OAuth redirect URI" value={redirectUri} onChange={(e) => setRedirectUri(e.target.value)} placeholder="Redirect URI" required
                    className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-amber-500/50" />
                  {opts.extra?.render(extraValue, setExtraValue)}
                  {configError && <p className="text-red-400 text-xs">{configError}</p>}
                  <div className="flex gap-2 pt-1">
                    <button type="submit" disabled={configuring || !configReady}
                      className="px-4 py-1.5 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-black text-sm font-medium rounded-lg transition">
                      {configuring ? 'Saving…' : configSaveButtonLabel(status.configSealed)}
                    </button>
                    {showConfigure && (
                      <button type="button" onClick={() => { setShowConfigure(false); setConfigError(null); }}
                        className="px-4 py-1.5 bg-white/5 hover:bg-white/10 text-gray-400 text-sm rounded-lg transition">Cancel</button>
                    )}
                  </div>
                </form>
              ) : (
                <StatusDot ok={true} label={opts.copy.configSealedLabel} />
              )}
            </div>

            {/* Step 2: Connect account */}
            <div id={setupUi.connectId}>
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider flex items-center gap-2 mb-3">
                <span className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-bold ${
                  status.tokenSealed ? 'bg-green-500/20 text-green-400' : 'bg-amber-500/20 text-amber-400'}`}>
                  {status.tokenSealed ? '✓' : setupUi.connectStep}
                </span>
                {' '}{opts.copy.accountStepLabel}
              </h3>
              {status.tokenSealed ? (
                <div className="flex items-center justify-between text-sm">
                  <StatusDot ok={true} label="Account connected" />
                  <a href={connectHref(entry)} className="text-xs text-gray-600 hover:text-gray-400 transition">Reconnect</a>
                </div>
              ) : (
                <div className="space-y-2">
                  <a href={connectHref(entry)}
                    className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition ${
                      status.configSealed ? 'bg-amber-500 hover:bg-amber-600 text-black' : 'bg-white/5 text-gray-600 cursor-not-allowed pointer-events-none'
                    }`} aria-disabled={!status.configSealed}>
                    {opts.copy.connectLabel}
                  </a>
                  {!status.configSealed && <p className="text-xs text-gray-600">{setupUi.connectPrerequisite}</p>}
                </div>
              )}
            </div>

            {/* Step 3: Scope grants */}
            <ScopeGrantSection
              entry={entry}
              activeSet={activeSet}
              stepNumber={setupUi.scopeStep}
              grantingScope={grantingScope}
              grantError={grantError}
              tokenSealed={opts.guidedGoogleSetup || status.tokenSealed}
              noTokenHint="Connect your account (step 2) to enable scope grants."
              blockedScopes={setupUi.blockedScopes}
              onToggle={(name, enable) => { void handleToggleScope(name, enable); }}
            />

            {status.manifestAssetId && (
              <div className="text-xs text-gray-700 font-mono truncate pt-1 border-t border-white/5" title="Scope-manifest asset ID">
                manifest: {status.manifestAssetId}
              </div>
            )}

            {/* Disconnect */}
            {(status.configSealed || status.tokenSealed) && (
              <DisconnectSection
                label={opts.copy.disconnectLabel}
                disconnecting={disconnecting}
                disconnectError={disconnectError}
                onDisconnect={() => { void handleDisconnect(); }}
              />
            )}
          </div>
        )}
      </div>
    );
  };
}

// ── QuickBooks card (Pattern A — OAuth, like GitHub) ─────────────────────────

const QuickBooksConnectorCard = createOAuthConnectorCard<{ environment: 'sandbox' | 'production' }>({
  configureRoute: '/quickbooks/api/configure',
  callbackPath: '/quickbooks/api/callback',
  readyScope: 'quickbooks:read',
  copy: {
    configStepLabel: 'OAuth App (Intuit)',
    configSealedLabel: 'Intuit app config sealed',
    accountStepLabel: 'QuickBooks Account',
    connectLabel: 'Connect QuickBooks Account →',
    disconnectLabel: 'Disconnect QuickBooks',
    disconnectConfirmMessage: 'Disconnect QuickBooks? This will revoke the grant and delete all sealed credentials.',
  },
  extra: {
    initial: { environment: 'sandbox' },
    toBody: (value) => ({ environment: value.environment }),
    render: (value, setValue) => (
      <select aria-label="QuickBooks environment" value={value.environment} onChange={(e) => setValue({ environment: e.target.value as 'sandbox' | 'production' })}
        className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-amber-500/50">
        <option value="sandbox">Sandbox</option>
        <option value="production">Production</option>
      </select>
    ),
  },
});

// ── Google Workspace card (Pattern A — OAuth, like QuickBooks) — #2144 ──────

const GoogleConnectorCard = createOAuthConnectorCard({
  guidedGoogleSetup: true,
  configureRoute: '/google/api/configure',
  callbackPath: '/google/api/callback',
  copy: {
    configStepLabel: 'Import OAuth client into identity vault',
    configSealedLabel: 'OAuth client config sealed',
    accountStepLabel: 'Google Account',
    connectLabel: 'Connect Google Account →',
    disconnectLabel: 'Disconnect Google Workspace',
    disconnectConfirmMessage:
      'Disconnect this Google Workspace connection? This revokes its grant at Google, ' +
      'deletes its sealed refresh token, and stops google_* tools from using this connection. ' +
      'Other connections are not affected.',
  },
});

// ── Native connector card (scope toggles + revoke-all — no credential step) — #1397, #1592 ─────

/**
 * Card for ingestionPattern === 'native' connectors (e.g. MCP / Claude Desktop).
 *
 * Native connectors need no credential — enabling one is purely toggling scopes.
 * There is no configure step and no connect step. Scope toggles are always
 * available (tokenSealed is effectively always true).
 *
 * Because the toggles are the whole connection, they were also the only way off
 * it until #1592: withdrawing a native connector meant clicking every scope off
 * one at a time. The disconnect button below is the single-action equivalent —
 * it posts to a route that republishes the manifest empty, so it revokes through
 * the same rail the toggles grant through.
 */
function NativeConnectorCard({ entry }: Readonly<{ entry: ConnectorEntry }>) {
  const mode = useConnectorMode();
  const orgDid = mode.kind === 'org' ? mode.orgDid : null;
  const denied = mode.kind === 'org' && !mode.canManage;
  const [status, setStatus] = useState<NativeStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);

  const fetchStatus = useCallback(async (signal: AbortSignal) => {
    if (denied) return;
    setStatusLoading(true);
    setStatusError(null);
    try {
      const r = await fetch(entry.statusEndpoint!, { headers: sectionHeaders(orgDid), cache: 'no-store', signal });
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      const data = await r.json() as NativeStatus;
      if (!signal.aborted) setStatus(data);
    } catch (err: unknown) {
      if (!signal.aborted) setStatusError(String(err));
    } finally {
      if (!signal.aborted) setStatusLoading(false);
    }
  }, [entry.statusEndpoint, orgDid, denied]);

  // Background refresh — does not blank the card, so the just-cleared toggles
  // stay on screen while the manifest id catches up.
  const refreshStatus = useCallback(async () => {
    try {
      const r = await fetch(entry.statusEndpoint!, { headers: sectionHeaders(orgDid), cache: 'no-store' });
      if (!r.ok) return;
      setStatus(await r.json() as NativeStatus);
      setStatusError(null);
    } catch { /* non-fatal */ }
  }, [entry.statusEndpoint, orgDid]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchStatus(controller.signal);
    return () => controller.abort();
  }, [fetchStatus]);

  const { grantingScope, grantError, setGrantError, handleToggleScope } = useScopeToggle(
    entry.statusEndpoint,
    () => status?.activeScopes ?? [],
    setStatus,
    orgDid,
  );

  /**
   * Clear the toggles from the disconnect response rather than re-fetching into
   * a blanked card. The route verifies the revoke landed before it reports
   * success — a 500 comes back instead if anything is still active — so an empty
   * `activeScopes` here is server-confirmed, not optimistic.
   */
  const { disconnecting, disconnectError, handleDisconnect } = useDisconnect(
    entry.disconnectRoute,
    `Disconnect ${entry.name}? This revokes every scope you have granted it. `
    + 'Any connected client loses access immediately; nothing is deleted, and you can grant scopes again at any time.',
    () => {
      setStatus((prev) => (prev ? { ...prev, activeScopes: [] } : prev));
      setGrantError(null);
      void refreshStatus();
    },
    disconnectMethod(entry),
    { headers: sectionHeaders(orgDid) },
  );

  const activeSet = new Set(status?.activeScopes ?? []);
  // Ready = at least one scope is active (no credential threshold for native connectors).
  const hasAnyActive = activeSet.size > 0;

  if (denied) return <p role="alert" className="text-red-400">
    A direct human org-admin session is required to manage Imajin MCP.
  </p>;

  return (
    <div className="bg-white/5 border border-white/10 rounded-xl p-4 sm:p-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 mb-6">
        <div className="flex items-center gap-3">
          <span className="text-3xl">{entry.icon}</span>
          <div>
            <h2 className="text-lg font-semibold text-white">{entry.name}</h2>
            <p className="text-sm text-gray-400">{entry.description}</p>
          </div>
        </div>
        <ConnectorStatusBadge loading={statusLoading} error={!!statusError} ready={hasAnyActive} />
      </div>

      {orgDid && <p className="text-sm text-gray-400 break-all">Managing Imajin MCP for {orgDid}, not your personal identity.
        {' '}Agent OAuth consent and token scopes are managed separately.</p>}
      {statusLoading && <p className="text-gray-500 text-sm">Loading status…</p>}
      {statusError && <p className="text-red-400 text-sm">Could not load status: {statusError}</p>}

      {!statusLoading && !statusError && status && (
        <fieldset disabled={disconnecting || grantingScope !== null} className="space-y-4">
          {/*
           * Native connectors skip the configure + connect steps entirely.
           * Scope toggles are always available — no credential is required.
           */}
          <ScopeGrantSection
            entry={entry}
            activeSet={activeSet}
            stepNumber={1}
            grantingScope={grantingScope}
            grantError={grantError}
            tokenSealed={true}
            noTokenHint=""
            onToggle={(name, enable) => { void handleToggleScope(name, enable); }}
          />

          {status.manifestAssetId && (
            <div className="text-xs text-gray-700 font-mono truncate pt-1 border-t border-white/5" title="Scope-manifest asset ID">
              manifest: {status.manifestAssetId}
            </div>
          )}

          {/*
            Revoke-all (#1592) — shown only when there is something to revoke, and
            only when the connector declares the route. Offering it with no active
            grant would be a button whose whole effect is an error message.
          */}
          {hasAnyActive && entry.disconnectRoute && (
            <DisconnectSection
              label={`Disconnect ${entry.name}`}
              disconnecting={disconnecting}
              disconnectError={disconnectError}
              onDisconnect={() => { void handleDisconnect(); }}
            />
          )}
        </fieldset>
      )}
    </div>
  );
}

// ── Pending connector card (no backend yet) ─────────────────────────────────────────────────────

function PendingConnectorCard({ entry }: Readonly<{ entry: ConnectorEntry }>) {
  return (
    <div className="bg-white/5 border border-white/10 rounded-xl p-6 opacity-60">
      <div className="flex items-start justify-between mb-5">
        <div className="flex items-center gap-3">
          <span className="text-3xl">{entry.icon}</span>
          <div>
            <h2 className="text-lg font-semibold text-white">{entry.name}</h2>
            <p className="text-sm text-gray-400">{entry.description}</p>
          </div>
        </div>
        <Badge variant="inactive">Coming soon</Badge>
      </div>

      <div className="space-y-1 mb-4">
        {entry.scopes.map((scope) => (
          <div key={scope.name} className="flex items-center gap-2 text-sm text-gray-600">
            <span>○</span>
            <span className="font-mono text-xs">{scope.name}</span>
            <span className="text-gray-700">—</span>
            <span className="text-xs">{scope.label}</span>
          </div>
        ))}
      </div>

    </div>
  );
}

// ── Dispatcher ────────────────────────────────────────────────────────────────

/**
 * Per-id OAuth cards, pending their consolidation into one `OAuthConnectorCard`
 * (the explicit fast-follow to #1604). This is the last id-keyed dispatch in the
 * file; `connector-card-dispatch.test.ts` pins the ids so a new OAuth connector
 * fails a test here instead of silently rendering "Coming soon".
 */
const OAUTH_CARDS: Record<string, (props: Readonly<{ entry: ConnectorEntry }>) => React.ReactElement> = {
  github: GitHubConnectorCard,
  quickbooks: QuickBooksConnectorCard,
  google: GoogleConnectorCard,
};

/**
 * Pattern-aware connector detail dispatcher (#1397, routed by ingestion pattern
 * in #1604).
 *
 * Adding a connector whose `ingestionPattern` already has a card — native or
 * credential-paste — needs no change here: a registry entry is the whole job.
 * A brand-new ingestion pattern is a typecheck failure in `connectorCardKind`,
 * which is the point: it can no longer fall through to "Coming soon" unnoticed.
 */
export function ConnectorDetail({ entry, mode = { kind: 'personal' } }: Readonly<{ entry: ConnectorEntry; mode?: ConnectorMode }>) {
  return <ConnectorModeContext.Provider value={mode}><ConnectorCard
    key={mode.kind === 'org' ? mode.orgDid : 'personal'} entry={entry} /></ConnectorModeContext.Provider>;
}

function ConnectorCard({ entry }: Readonly<{ entry: ConnectorEntry }>) {
  const mode = useConnectorMode();
  const kind = connectorCardKind(entry);
  if (kind === 'pending'
    || entry.credentialUi?.form === 'tailscale-oauth'
    || (kind === 'oauth' && !OAUTH_CARDS[entry.id])
    || (mode.kind === 'org' && kind !== 'oauth')) {
    return <ConnectorCardContent entry={entry} />;
  }
  return (
    <Suspense fallback={<p className="text-sm text-gray-400">Loading connections…</p>}>
      <ConnectionSlots connectorId={entry.id}>
        {(slot) => <ConnectorCardContent entry={{
          ...entry,
          statusEndpoint: entry.statusEndpoint ? slotRoute(entry.statusEndpoint, slot) : null,
          disconnectRoute: entry.disconnectRoute ? slotRoute(entry.disconnectRoute, slot) : null,
          connectRoute: entry.connectRoute ? slotRoute(entry.connectRoute, slot) : null,
        }} />}
      </ConnectionSlots>
    </Suspense>
  );
}

function ConnectorCardContent({ entry }: Readonly<{ entry: ConnectorEntry }>) {
  switch (connectorCardKind(entry)) {
    case 'pending':
      return <PendingConnectorCard entry={entry} />;
    case 'native':
      return <NativeConnectorCard entry={entry} />;
    case 'credential-paste':
      return entry.credentialUi?.form === 'tailscale-oauth'
        ? <TailscaleConnectorCard /> : <CredentialPasteConnectorCard entry={entry} />;
    case 'oauth': {
      const OAuthCard = OAUTH_CARDS[entry.id];
      return OAuthCard ? <OAuthCard entry={entry} /> : <PendingConnectorCard entry={entry} />;
    }
  }
}
