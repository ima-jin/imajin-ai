'use client';

import { useState, useEffect, useCallback } from 'react';
import { buildPublicUrlAbsolute } from '@imajin/config';
import { GRANT_SCOPE_REGISTRY } from '@imajin/auth/grant-scopes';
import RetracePane from './retrace-panel';
import AdoptAgent from './adopt-agent';
import { fireAndForget } from '@/src/lib/async/fire-and-forget';
import { previousGrantLeaseMs, grantExpiryWarning, grantStatusLabel } from '@/src/lib/auth/grant-lease';
import { agentHandleError, defaultAgentHandle } from '@/src/lib/auth/agent-handle';
import AgentHandleField from './agent-handle-field';
import AgentLifecycleControls from './agent-lifecycle-controls';
import AgentKeyHandoff from './agent-key-handoff';
import GrantScopePicker, { readGrantConnectionPins, type GrantConnectionChoice } from './grant-scope-picker';
import FirstGrantForm, { type GrantAudience } from './first-grant-form';
import AgentConnections, { type AgentConnectionsData } from './agent-connections';
import GrantCapabilityConnection from './grant-capability-connection';
import GithubGrantPin from './github-grant-pin';
import { MyAgentsPanel } from '@/app/jin/my-agents-panel';
import { EmployeeRebind } from './employee-rebind';
import OwnerBinding from './owner-binding';
import ClaimAgent from './claim-agent';
import { useCancellableTimeout } from '@/app/jin/use-cancellable-timeout';

const NODE_URL = buildPublicUrlAbsolute('kernel');
const CHAT_BASE_URL = buildPublicUrlAbsolute('chat');

interface GrantCapability {
  capability: string;
  status: 'active' | 'revoked';
  revokedAt: string | null;
}
interface Delegator {
  did: string;
  name: string | null;
  handle: string | null;
  isOrganization: boolean;
  actorDid: string;
}

interface GrantHistoryEntry {
  event: 'issued' | 'renewed' | 'revoked' | 'capability_revoked' | 'capability_added';
  capability: string | null;
  actorDid: string;
  createdAt: string;
}

interface Grant {
  grantId: string;
  agentDid: string;
  delegatorDid: string;
  audience: { type: 'all' } | { type: 'dids'; values: string[] };
  onBehalfOf: string[];
  issuedAt: string;
  expiresAt: string;
  status: 'active' | 'expiring' | 'expired' | 'revoked';
  revokedAt: string | null;
  lastUsedAt: string | null;
  capabilities: GrantCapability[];
  history: GrantHistoryEntry[];
  connectionPins?: Record<string, string> | null;
}

type ExternalDidVerification = 'verified' | 'declared_unverified' | 'resolution_failed' | null;

interface Agent {
  did: string;
  handle: string | null;
  displayName: string | null;
  name: string | null;
  createdAt: string | null;
  tier: string;
  status: 'online' | 'offline';
  role: string;
  isExternal: boolean;
  externalDid: string | null;
  externalDidVerification: ExternalDidVerification;
  grants: Grant[];
  hasLegacyMembership: boolean;
}

interface CreatedAgent {
  did: string;
  handle: string;
  owner: Delegator;
  displayName: string | null;
  provisionId?: string;
  keypair: {
    privateKey: string;
    publicKey: string;
  };
}

function AgentOwner({ owner }: Readonly<{ owner: Delegator }>) {
  return (
    <p className="text-sm text-gray-400 break-words">
      Owned by {owner.handle ? `@${owner.handle}` : owner.name || owner.did}
      {owner.handle && owner.name ? ` — ${owner.name}` : ''}
      <span className="block font-mono text-xs break-all">{owner.did}</span>
    </p>
  );
}

interface Session {
  did: string;
  handle?: string | null;
  name?: string | null;
}

interface PendingKnock {
  knockId: string;
  agentDid: string;
  selfDescription: string | null;
  requestedCapabilities: string[];
  externalDid: string | null;
  externalDidVerification: ExternalDidVerification;
  expiresAt: string;
  createdAt: string;
}

// ─── Envelope provisioner (#1933) ──────────────────────────────────────────

type ProvisionHarness = 'nanoclaw' | 'openclaw';
type ProvisionPlacement = 'hosted' | 'local';

interface ProvisionStep {
  step: string;
  status: 'ok' | 'error';
  at: string;
  error?: string;
}

interface EnvelopeManifest {
  files: { relativePath: string }[];
  manualSteps: string[];
}

interface Provision {
  id: string;
  employeeDid?: string | null;
  bindingStatus?: string;
  bindingVersion?: number;
  servingDid: string;
  agentDid: string | null;
  handle: string;
  displayName: string | null;
  harness: ProvisionHarness;
  placement: ProvisionPlacement;
  model: { provider: string; via: string };
  scopes: string[];
  status: string;
  steps: ProvisionStep[];
  envelopeManifest: EnvelopeManifest | null;
  grantId: string | null;
  createdAt: string;
  revokedAt: string | null;
}

const PROVISION_STATUS_STYLES: Record<string, string> = {
  pending: 'border-gray-700 text-gray-400 bg-gray-800',
  identity_minted: 'border-sky-800 text-sky-300 bg-sky-950/30',
  grants_issued: 'border-sky-800 text-sky-300 bg-sky-950/30',
  envelope_rendered: 'border-green-700 text-green-400 bg-green-900/20',
  awaiting_boot: 'border-amber-600 text-amber-400 bg-amber-900/20',
  booted: 'border-green-700 text-green-400 bg-green-900/20',
  failed: 'border-red-800 text-red-400 bg-red-900/20',
  revoked: 'border-gray-800 text-gray-600 bg-gray-900/20',
};

function provisionStatusLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

/**
 * #1900: an accepting human must never see an unverified `external_did`
 * claim presented as fact. Every rendering of an external DID goes through
 * this so the label always accompanies the claim.
 */
const EXTERNAL_DID_VERIFICATION_STYLES: Record<NonNullable<ExternalDidVerification>, string> = {
  verified: 'border-green-700 text-green-400 bg-green-900/20',
  declared_unverified: 'border-amber-600 text-amber-400 bg-amber-900/20',
  resolution_failed: 'border-gray-700 text-gray-500 bg-gray-900/20',
};

const EXTERNAL_DID_VERIFICATION_LABELS: Record<NonNullable<ExternalDidVerification>, string> = {
  verified: 'verified',
  declared_unverified: 'unverified',
  resolution_failed: 'verification failed',
};

function ExternalDidBadge({ verification }: Readonly<{ verification: ExternalDidVerification }>) {
  const state = verification ?? 'declared_unverified';
  return (
    <span
      className={`px-1.5 py-0.5 text-xs rounded border ${EXTERNAL_DID_VERIFICATION_STYLES[state]}`}
      title="Claimed external identities are attested as linkage only, never used for auth. Domain control (did:web) is the only basis for 'verified'."
    >
      {EXTERNAL_DID_VERIFICATION_LABELS[state]}
    </span>
  );
}

const GRANT_STATUS_STYLES: Record<Grant['status'], string> = {
  active: 'border-green-700 text-green-400 bg-green-900/20',
  expiring: 'border-amber-600 text-amber-400 bg-amber-900/20',
  expired: 'border-gray-700 text-gray-500 bg-gray-900/20',
  revoked: 'border-red-800 text-red-400 bg-red-900/20',
};

const HISTORY_EVENT_LABELS: Record<GrantHistoryEntry['event'], string> = {
  issued: 'Issued',
  renewed: 'Renewed',
  revoked: 'Revoked',
  capability_revoked: 'Capability revoked',
  capability_added: 'Capability added',
};

function formatDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDateTime(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "3 days left" / "expired 2 hours ago" — the read surface's "expiry (+ time-remaining)". */
function formatTimeRemaining(expiresAt: string): string {
  const diffMs = new Date(expiresAt).getTime() - Date.now();
  const absMs = Math.abs(diffMs);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  let amount: number;
  let unit: string;
  if (absMs >= day) {
    amount = Math.round(absMs / day);
    unit = amount === 1 ? 'day' : 'days';
  } else if (absMs >= hour) {
    amount = Math.round(absMs / hour);
    unit = amount === 1 ? 'hour' : 'hours';
  } else {
    amount = Math.max(1, Math.round(absMs / minute));
    unit = amount === 1 ? 'minute' : 'minutes';
  }
  return diffMs >= 0 ? `${amount} ${unit} left` : `expired ${amount} ${unit} ago`;
}

function agentLabel(agent: Pick<Agent, 'displayName' | 'name' | 'handle' | 'did'>): string {
  return agent.displayName || agent.name || (agent.handle ? `@${agent.handle}` : agent.did);
}

/** One grant's detail card: capability chips, audience, lease, controls. */
function GrantCard({
  grant,
  actionLoading,
  onRevokeCapability,
  onRevokeAll,
  onRenew,
  onAddCapability,
  onPinCapability,
  connections,
}: Readonly<{
  grant: Grant;
  actionLoading: string;
  onRevokeCapability: (grantId: string, capability: string) => void;
  onRevokeAll: (grantId: string) => void;
  onRenew: (grantId: string, ttlMs?: number) => void;
  onAddCapability: (grantId: string, capability: string, connectionPins?: Record<string, string>) => void;
  onPinCapability: (grantId: string, capability: string, connectionPins: Record<string, string>) => void;
  connections: readonly GrantConnectionChoice[];
}>) {
  const [expanded, setExpanded] = useState(false);
  const [leaseChoice, setLeaseChoice] = useState('');
  useEffect(() => {
    const id = `grant-${grant.grantId}`;
    if (window.location.hash === `#${encodeURIComponent(id)}`) {
      setExpanded(true);
      document.getElementById(id)?.scrollIntoView?.();
    }
  }, [grant.grantId]);
  const leaseMs = leaseChoice ? Number(leaseChoice) : previousGrantLeaseMs(grant);
  const renewalExpiry = new Date(Date.now() + leaseMs).toISOString();
  const status = grantStatusLabel(grant);
  const isRevoked = status === 'revoked';
  const isExpired = status === 'expired';
  const canAct = !isRevoked;
  const activeCapabilities = new Set(grant.capabilities.filter((cap) => cap.status === 'active').map((cap) => cap.capability));
  const expiryWarning = grantExpiryWarning(grant);
  const addableCapabilities = GRANT_SCOPE_REGISTRY.map((entry) => entry.scope).filter((scope) => !activeCapabilities.has(scope));

  function handleAddCapabilitySubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const capability = data.get('capability');
    if (typeof capability === 'string' && capability) onAddCapability(grant.grantId, capability, readGrantConnectionPins(data));
  }

  return (
    <div id={`grant-${grant.grantId}`} className="rounded-lg border border-gray-800 bg-gray-950 p-3 space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <span className={`px-1.5 py-0.5 text-xs rounded border capitalize ${GRANT_STATUS_STYLES[status]}`}>
            {status}
          </span>
          <span className="text-xs text-gray-500 font-mono break-all" title={grant.grantId}>
            {grant.grantId}
          </span>
          {!isRevoked && !isExpired && (
            <span className="text-xs text-gray-500">{formatTimeRemaining(grant.expiresAt)}</span>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {canAct && (
            <>
              <select
                aria-label={`Renewal lease for ${grant.grantId}`}
                value={leaseChoice}
                onChange={(event) => setLeaseChoice(event.target.value)}
                disabled={actionLoading === `renew-${grant.grantId}`}
                className="min-h-11 min-w-0 max-w-full px-2 py-1 text-xs border border-gray-700 rounded bg-black text-white"
              >
                <option value="">Keep previous lease</option>
                <option value={24 * 60 * 60 * 1000}>24 hours</option>
                <option value={7 * 24 * 60 * 60 * 1000}>7 days</option>
                <option value={30 * 24 * 60 * 60 * 1000}>30 days</option>
              </select>
              <button
                type="button"
                onClick={() => onRenew(grant.grantId, leaseChoice ? leaseMs : undefined)}
                disabled={actionLoading === `renew-${grant.grantId}`}
                className="min-h-11 text-xs px-2 py-1 border border-gray-700 text-gray-300 rounded hover:border-amber-600 hover:text-amber-400 transition disabled:opacity-40"
              >
                {actionLoading === `renew-${grant.grantId}` ? '…' : 'Renew'}
              </button>
              <button
                type="button"
                onClick={() => onRevokeAll(grant.grantId)}
                disabled={actionLoading === `revoke-all-${grant.grantId}`}
                className="text-xs px-2 py-1 border border-red-800 text-red-400 rounded hover:bg-red-900/20 transition disabled:opacity-40"
              >
                {actionLoading === `revoke-all-${grant.grantId}` ? '…' : 'Revoke all'}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-xs px-2 py-1 text-gray-500 hover:text-gray-300 transition"
          >
            {expanded ? 'Hide detail' : 'Show detail'}
          </button>
        </div>
      </div>

      {canAct && <p className="text-xs text-gray-400">Renew until: <time dateTime={renewalExpiry}>{formatDateTime(renewalExpiry)}</time></p>}
      <p className="text-xs text-gray-500">Current expiry: <time dateTime={grant.expiresAt}>{formatDateTime(grant.expiresAt)}</time></p>
      <p className="text-xs text-gray-400 break-all">Audience: {grant.audience.type === 'all' ? 'all' : grant.audience.values.join(', ')}</p>
      {Object.entries(grant.connectionPins ?? {}).map(([provider, slot]) => (
        <p key={provider} className="text-xs text-gray-400 break-all">Pinned {provider} slot: {slot}</p>
      ))}
      <GithubGrantPin
        audience={grant.audience}
        connectionPins={grant.connectionPins}
        capability={[...activeCapabilities].find(capability => capability.startsWith('github:'))}
        connections={connections}
        disabled={!canAct || !!actionLoading}
        onRepair={pins => {
          const capability = [...activeCapabilities].find(capability => capability.startsWith('github:'));
          if (capability) onPinCapability(grant.grantId, capability, pins);
        }}
      />
      {expiryWarning && <p role="alert" className="text-xs text-amber-400">{expiryWarning}</p>}
      <div className="flex flex-wrap gap-1.5">
        {grant.capabilities.map((cap) => (
          <span
            key={cap.capability}
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-xs rounded border ${
              cap.status === 'revoked'
                ? 'border-gray-800 text-gray-600 line-through'
                : 'border-violet-800 text-violet-300 bg-violet-950/30'
            }`}
          >
            {cap.capability}
            {grant.connectionPins?.[cap.capability.split(':')[0]] && ` · ${grant.connectionPins[cap.capability.split(':')[0]]}`}
            <GrantCapabilityConnection
              capability={cap.capability}
              grantId={grant.grantId}
              connections={connections}
              connectionPins={grant.connectionPins}
              disabled={!canAct || cap.status !== 'active' || !!actionLoading}
              onChange={pins => onPinCapability(grant.grantId, cap.capability, pins)}
            />
            {canAct && cap.status === 'active' && (
              <button
                type="button"
                onClick={() => onRevokeCapability(grant.grantId, cap.capability)}
                disabled={actionLoading === `revoke-cap-${grant.grantId}-${cap.capability}`}
                title={`Revoke ${cap.capability}`}
                className="text-violet-500 hover:text-red-400 transition disabled:opacity-40"
              >
                {actionLoading === `revoke-cap-${grant.grantId}-${cap.capability}` ? '…' : '×'}
              </button>
            )}
          </span>
        ))}
      </div>

      {/* Add-capability control (#2108): available on every grant, not just a zero-grant agent's first-grant flow. */}
      {canAct && addableCapabilities.length > 0 && (
        <form onSubmit={handleAddCapabilitySubmit} className="flex items-center gap-2 flex-wrap">
          <GrantScopePicker
            name="capability"
            aria-label={`Add capability to grant ${grant.grantId}`}
            excludedScopes={activeCapabilities}
            connections={connections}
            connectionPins={grant.connectionPins}
          />
          <button
            type="submit"
            disabled={actionLoading === `add-cap-${grant.grantId}`}
            className="text-xs px-2 py-1 border border-violet-800 text-violet-300 rounded hover:bg-violet-950/30 transition disabled:opacity-40 whitespace-nowrap"
          >
            {actionLoading === `add-cap-${grant.grantId}` ? '…' : '+ Add capability'}
          </button>
        </form>
      )}

      {expanded && (
        <div className="pt-2 border-t border-gray-900 space-y-2 text-xs text-gray-500 break-all">
          <p>Delegator: <span className="font-mono text-gray-300">{grant.delegatorDid}</span></p>
          <p>
            Issued: <span className="text-gray-300">{formatDateTime(grant.issuedAt)}</span>
          </p>
          <p>
            Expiry: <span className="text-gray-300">{formatDateTime(grant.expiresAt)}</span>
          </p>
          <p>
            Last used:{' '}
            <span className="text-gray-300">{grant.lastUsedAt ? formatDateTime(grant.lastUsedAt) : 'never'}</span>
          </p>
          {grant.revokedAt && (
            <p>
              Revoked: <span className="text-red-400">{formatDateTime(grant.revokedAt)}</span>
            </p>
          )}
          {grant.history.length > 0 && (
            <div>
              <p className="text-gray-600 mb-1">History</p>
              <ul className="space-y-0.5">
                {grant.history.map((entry, i) => (
                  <li key={`${entry.event}-${entry.createdAt}-${i}`}>
                    {HISTORY_EVENT_LABELS[entry.event]}
                    {entry.capability ? ` (${entry.capability})` : ''} — {formatDateTime(entry.createdAt)}
                    <span className="block">Human actor: <span className="font-mono text-gray-300">{entry.actorDid}</span></span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Per-agent provision detail: envelope manifest, revoke, Open in chat, local bundle download (#1933 deliverable 3). */
function ProvisionPanel({
  provision,
  actionLoading,
  onRevoke,
  onDownloadBundle,
  onRetrace,
  onChanged,
}: Readonly<{
  provision: Provision;
  actionLoading: string;
  onRevoke: (id: string) => void;
  onDownloadBundle: (id: string) => void;
  onRetrace: (id: string) => void;
  onChanged: () => void;
}>) {
  const [expanded, setExpanded] = useState(false);
  const isRevoked = provision.status === 'revoked';
  const isFailed = provision.status === 'failed';
  const held = !!provision.bindingStatus && provision.bindingStatus !== 'accepted';

  return (
    <div className="rounded-lg border border-gray-800 bg-gray-950 p-3 space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <span className={`px-1.5 py-0.5 text-xs rounded border capitalize ${PROVISION_STATUS_STYLES[provision.status] ?? PROVISION_STATUS_STYLES.pending}`}>
            {provisionStatusLabel(provision.status)}
          </span>
          <span className="px-1.5 py-0.5 text-xs rounded border border-gray-700 text-gray-400">{provision.harness}</span>
          <span className="px-1.5 py-0.5 text-xs rounded border border-gray-700 text-gray-400">{provision.placement}</span>
        </div>
        <div className="flex items-center gap-2">
          {provision.agentDid && !isRevoked && !held && (
            <a
              href={`${CHAT_BASE_URL}/start?did=${encodeURIComponent(provision.agentDid)}`}
              className="text-xs px-2 py-1 border border-gray-700 text-gray-300 rounded hover:border-amber-600 hover:text-amber-400 transition"
            >
              Open in chat
            </a>
          )}
          {provision.placement === 'local' && !isRevoked && !held && (
            <button
              type="button"
              onClick={() => onDownloadBundle(provision.id)}
              disabled={actionLoading === `bundle-${provision.id}`}
              className="text-xs px-2 py-1 border border-gray-700 text-gray-300 rounded hover:border-amber-600 hover:text-amber-400 transition disabled:opacity-40"
            >
              {actionLoading === `bundle-${provision.id}` ? '…' : 'Download bundle'}
            </button>
          )}
          {!isRevoked && (
            <button
              type="button"
              onClick={() => onRevoke(provision.id)}
              disabled={actionLoading === `revoke-provision-${provision.id}`}
              className="text-xs px-2 py-1 border border-red-800 text-red-400 rounded hover:bg-red-900/20 transition disabled:opacity-40"
            >
              {actionLoading === `revoke-provision-${provision.id}` ? '…' : 'Revoke'}
            </button>
          )}
          <button
            type="button"
            onClick={() => onRetrace(provision.id)}
            title="Walk this provision's record backwards to the originating signed intent"
            className="text-xs px-2 py-1 border border-gray-700 text-gray-300 rounded hover:border-amber-600 hover:text-amber-400 transition"
          >
            Retrace
          </button>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-xs px-2 py-1 text-gray-500 hover:text-gray-300 transition"
          >
            {expanded ? 'Hide detail' : 'Show detail'}
          </button>
        </div>
      </div>

      {provision.employeeDid && <p className="text-xs text-gray-400">
        Employee: {provision.employeeDid} · Binding: {provision.bindingStatus ?? 'accepted'}
      </p>}
      {held && !isRevoked && <p className="text-xs text-amber-300">Agent suspended. Employee acceptance is required on /jin before acting or org billing.</p>}
      {provision.employeeDid && !isRevoked && <EmployeeRebind id={provision.id}
        version={provision.bindingVersion ?? 1} onChanged={onChanged} />}
      {isFailed && provision.steps.some((s) => s.status === 'error') && (
        <p className="text-xs text-red-400">
          {provision.steps.filter((s) => s.status === 'error').map((s) => `${s.step}: ${s.error}`).join('; ')}
        </p>
      )}

      {expanded && (
        <div className="pt-2 border-t border-gray-900 space-y-2 text-xs text-gray-500">
          <p>
            Model: <span className="text-gray-300">{provision.model.provider}</span>{' '}
            via <span className="text-gray-300">{provision.model.via}</span>
          </p>
          <p>
            Scopes:{' '}
            <span className="text-gray-300">{provision.scopes.length > 0 ? provision.scopes.join(', ') : '(none)'}</span>
          </p>
          <p>
            Created: <span className="text-gray-300">{formatDateTime(provision.createdAt)}</span>
          </p>
          {provision.revokedAt && (
            <p>
              Revoked: <span className="text-red-400">{formatDateTime(provision.revokedAt)}</span>
            </p>
          )}
          {provision.envelopeManifest && (
            <div>
              <p className="text-gray-600 mb-1">Envelope files</p>
              <ul className="space-y-0.5 font-mono">
                {provision.envelopeManifest.files.map((f) => (
                  <li key={f.relativePath}>{f.relativePath}</li>
                ))}
              </ul>
              {provision.envelopeManifest.manualSteps.length > 0 && (
                <>
                  <p className="text-gray-600 mt-2 mb-1">Manual steps remaining</p>
                  <ul className="space-y-0.5 list-disc list-inside">
                    {provision.envelopeManifest.manualSteps.map((step, i) => (
                      <li key={`${i}-${step.slice(0, 24)}`}>{step}</li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}
          <div>
            <p className="text-gray-600 mb-1">Steps</p>
            <ul className="space-y-0.5">
              {provision.steps.map((s, i) => (
                <li key={`${s.step}-${s.at}-${i}`} className={s.status === 'error' ? 'text-red-400' : undefined}>
                  {s.step} — {s.status}{s.error ? `: ${s.error}` : ''} — {formatDateTime(s.at)}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

const SCOPE_OPTIONS = GRANT_SCOPE_REGISTRY.map((entry) => entry.scope);

/** New agent provisioning flow (#1933 deliverable 3): name -> harness -> placement -> scopes -> model/route -> review. */
function ProvisionWizard({
  onSubmit,
  onCancel,
  submitting,
  owner,
}: Readonly<{
  onSubmit: (input: { name: string; handle: string; harness: ProvisionHarness; placement: ProvisionPlacement; scopes: string[]; provider: string; employeeDid?: string }) => void;
  onCancel: () => void;
  submitting: boolean;
  owner: Delegator | null;
}>) {
  const [name, setName] = useState('');
  const [provisionHandle, setProvisionHandle] = useState(() => defaultAgentHandle(owner?.handle));
  const handleValid = !agentHandleError(provisionHandle);
  const [harness, setHarness] = useState<ProvisionHarness>('nanoclaw');
  const [placement, setPlacement] = useState<ProvisionPlacement>('hosted');
  const [scopes, setScopes] = useState<string[]>([]);
  const [provider, setProvider] = useState('anthropic:claude');
  const [employeeDid, setEmployeeDid] = useState('');

  // S9379: an imperative focus-on-mount ref instead of the declarative
  // `autoFocus` JSX attribute — same one-time focus behavior, no new SonarCloud
  // finding. Stable across renders so it only fires when the input mounts.
  const autoFocusRef = useCallback((el: HTMLInputElement | null) => el?.focus(), []);

  function toggleScope(scope: string) {
    setScopes((prev) => (prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]));
  }

  return (
    <div className="bg-[#0a0a0a] border border-gray-800 rounded-2xl p-8 space-y-5">
      <h2 className="text-lg font-semibold text-white">Provision new agent</h2>
      <p className="text-gray-400 text-sm">
        Creates an agent identity, selected grants and a runtime bundle. Local placement also downloads a one-time keypair.
      </p>
      {owner ? <AgentOwner owner={owner} /> : (
        <p role="alert" className="text-sm text-red-400">Agent owner unavailable. Reload before provisioning an agent.</p>
      )}

      <div>
        <label htmlFor="provision-name" className="block text-sm text-gray-400 mb-1">Name</label>
        <input
          id="provision-name"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Travel Agent"
          ref={autoFocusRef}
          className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-amber-500 focus:border-transparent"
        />
      </div>

      <AgentHandleField id="provision-handle" value={provisionHandle} onChange={setProvisionHandle} />
      {owner?.isOrganization && <div>
        <label htmlFor="provision-employee" className="block text-sm text-gray-400 mb-1">Employee DID (optional)</label>
        <input id="provision-employee" value={employeeDid} onChange={event => setEmployeeDid(event.target.value)}
          className="w-full min-h-11 rounded border border-gray-700 bg-black px-3 text-white" />
        <p className="text-xs text-gray-400">Leave blank to bind yourself. Another active member must accept on /jin before the agent can act or bill.</p>
      </div>}

      <div>
        <p className="block text-sm text-gray-400 mb-1">Harness</p>
        <div className="flex gap-2">
          <button type="button" onClick={() => setHarness('nanoclaw')}
            className={`px-3 py-1.5 rounded-lg text-sm border transition ${harness === 'nanoclaw' ? 'border-amber-500 text-amber-400 bg-amber-900/10' : 'border-gray-700 text-gray-400'}`}>
            NanoClaw
          </button>
          <button type="button" onClick={() => setHarness('openclaw')}
            title="OpenClaw envelope renderer — configures the Imajin channel plugin against the agent DID + kernel URL"
            className={`px-3 py-1.5 rounded-lg text-sm border transition ${harness === 'openclaw' ? 'border-amber-500 text-amber-400 bg-amber-900/10' : 'border-gray-700 text-gray-400'}`}>
            OpenClaw
          </button>
        </div>
      </div>

      <div>
        <p className="block text-sm text-gray-400 mb-1">Placement</p>
        <div className="flex gap-2">
          <button type="button" onClick={() => setPlacement('hosted')}
            className={`px-3 py-1.5 rounded-lg text-sm border transition ${placement === 'hosted' ? 'border-amber-500 text-amber-400 bg-amber-900/10' : 'border-gray-700 text-gray-400'}`}>
            Hosted
          </button>
          <button type="button" onClick={() => setPlacement('local')}
            className={`px-3 py-1.5 rounded-lg text-sm border transition ${placement === 'local' ? 'border-amber-500 text-amber-400 bg-amber-900/10' : 'border-gray-700 text-gray-400'}`}>
            Local (download bundle)
          </button>
        </div>
      </div>

      <div>
        <p className="block text-sm text-gray-400 mb-1">Scopes (minimal grants)</p>
        <div className="flex flex-wrap gap-1.5">
          {SCOPE_OPTIONS.map((scope) => (
            <button
              key={scope}
              type="button"
              onClick={() => toggleScope(scope)}
              className={`px-2 py-1 rounded text-xs border transition ${
                scopes.includes(scope)
                  ? 'border-violet-700 text-violet-300 bg-violet-950/30'
                  : 'border-gray-700 text-gray-500'
              }`}
            >
              {scope}
            </button>
          ))}
        </div>
      </div>

      <div>
        <label htmlFor="provision-provider" className="block text-sm text-gray-400 mb-1">Model / route</label>
        <input
          id="provision-provider"
          type="text"
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
          placeholder="anthropic:claude"
          className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-amber-500 focus:border-transparent"
        />
        <p className="text-xs text-gray-600 mt-1">Reaches the provider via the kernel's sealed inference passthrough by default.</p>
      </div>

      <div className="flex gap-3 pt-2">
        <button
          type="button"
          onClick={() => {
            if (owner && handleValid) onSubmit({ name, handle: provisionHandle, harness, placement, scopes, provider,
              ...(owner.isOrganization && employeeDid ? { employeeDid } : {}) });
          }}
          disabled={!owner || !name.trim() || !handleValid || submitting}
          className="px-6 py-2 bg-amber-500 hover:bg-amber-400 text-black font-medium rounded-lg transition disabled:opacity-50"
        >
          {submitting ? 'Provisioning…' : 'Provision'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={submitting}
          className="px-6 py-2 border border-gray-700 text-gray-400 hover:text-white rounded-lg transition"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

async function readBrokerData(response: Response, ownerDid: string | undefined): Promise<AgentConnectionsData | null> {
  if (!response.ok) return null;
  const data: AgentConnectionsData = await response.json();
  return data.ownerDid && data.ownerDid === ownerDid ? data : null;
}

export default function AgentsPage() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [agentConnections, setAgentConnections] = useState<AgentConnectionsData | null>(null);
  const [pendingKnocks, setPendingKnocks] = useState<PendingKnock[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [delegator, setDelegator] = useState<Delegator | null>(null);
  const [grantAgentDid, setGrantAgentDid] = useState('');
  const [grantConnections, setGrantConnections] = useState<GrantConnectionChoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState('');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createdAgent, setCreatedAgent] = useState<CreatedAgent | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const scheduleStatusClear = useCancellableTimeout();


  // Envelope provisioner (#1933)
  const [provisions, setProvisions] = useState<Provision[]>([]);
  const [showProvisionWizard, setShowProvisionWizard] = useState(false);

  // Retrace (#1962): the pane keys off this so a fresh "Retrace" click from a
  // provision row (or a manually incremented counter) always re-runs the walk.
  const [retraceArtifact, setRetraceArtifact] = useState('');
  const [retraceRequestId, setRetraceRequestId] = useState(0);

  function handleRetrace(artifactId: string) {
    setRetraceArtifact(artifactId);
    setRetraceRequestId((n) => n + 1);
  }

  // Form state
  const [handle, setHandle] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [bio, setBio] = useState('');

  const handleError = agentHandleError(handle);
  const handleValid = !handleError;

  const showStatus = useCallback((type: 'success' | 'error', text: string) => {
    setStatusMessage({ type, text });
    scheduleStatusClear(() => setStatusMessage(null), 5000);
  }, [scheduleStatusClear]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [agentsRes, sessionRes, knocksRes, provisionsRes, connectionsRes, agentConnectionsRes] = await Promise.all([
        fetch('/auth/api/agents', { credentials: 'include' }),
        fetch('/auth/api/session', { credentials: 'include' }),
        fetch('/auth/api/knock/pending', { credentials: 'include' }),
        fetch('/auth/api/agents/provision', { credentials: 'include' }),
        fetch('/auth/api/grants/connections', { credentials: 'include' }),
        fetch('/connections/api/agent-connections', { credentials: 'include' }),
      ]);

      if (agentsRes.ok) {
        const data = await agentsRes.json();
        const brokerData = await readBrokerData(agentConnectionsRes, data.delegator?.did);
        setAgentConnections(brokerData);
        const listed: Agent[] = data.agents || [];
        const missing = (brokerData?.agents ?? []).filter(agent => !listed.some(row => row.did === agent.did));
        setAgents([...listed, ...missing.map(agent => ({
          ...agent, displayName: agent.name, createdAt: null, tier: 'preliminary', status: 'offline' as const,
          role: 'service', isExternal: false, externalDid: null, externalDidVerification: null,
          grants: [], hasLegacyMembership: false,
        }))]);
        setDelegator(data.delegator ?? null);
        const choices = connectionsRes.ok ? await connectionsRes.json() : {};
        setGrantConnections(choices.ownerDid === data.delegator?.did ? choices.connections ?? [] : []);
      } else {
        setAgents([]);
        setGrantConnections([]);
        setAgentConnections(null);
        setDelegator(null);
        showStatus('error', 'Failed to load grant delegator. Check your auth service access.');
      }

      if (knocksRes.ok) {
        const data = await knocksRes.json();
        setPendingKnocks(data.knocks || []);
      }

      if (provisionsRes.ok) {
        const data = await provisionsRes.json();
        setProvisions(data.provisions || []);
      }

      if (sessionRes.ok) {
        const data = await sessionRes.json();
        setSession(data);
      } else if (sessionRes.status === 401) {
        globalThis.location.href = '/auth/login?next=/auth/agents';
        return;
      }
    } catch {
      showStatus('error', 'Failed to load agents');
    } finally {
      setLoading(false);
    }
  }, [showStatus]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  function resetForm() {
    setHandle(defaultAgentHandle(delegator?.handle));
    setDisplayName('');
    setBio('');
    setCreatedAgent(null);
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!delegator) {
      showStatus('error', 'Agent owner unavailable. Reload before creating an agent.');
      return;
    }
    if (!handleValid) {
      showStatus('error', handleError!);
      return;
    }

    setActionLoading('create');
    try {
      const res = await fetch('/auth/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ handle, displayName, bio }),
      });

      if (res.ok) {
        const data = await res.json();
        setCreatedAgent({
          did: data.did,
          handle: data.handle,
          owner: delegator,
          displayName: data.displayName,
          keypair: data.keypair,
        });
        showStatus('success', `Agent "${data.handle}" created successfully.`);
        await loadData();
      } else {
        const body = await res.json().catch(() => ({}));
        showStatus('error', body.error || 'Failed to create agent');
      }
    } catch {
      showStatus('error', 'Network error. Please try again.');
    } finally {
      setActionLoading('');
    }
  }

  async function handleKnockResponse(knockId: string, action: 'accept' | 'decline') {
    setActionLoading(`${action}-${knockId}`);
    try {
      const res = await fetch(`/auth/api/knock/${encodeURIComponent(knockId)}/${action}`, {
        method: 'POST',
        credentials: 'include',
      });

      if (res.ok) {
        showStatus('success', action === 'accept' ? 'Contact request accepted.' : 'Contact request declined.');
        await loadData();
      } else {
        const body = await res.json().catch(() => ({}));
        showStatus('error', body.error || `Failed to ${action} the request`);
      }
    } catch {
      showStatus('error', 'Network error. Please try again.');
    } finally {
      setActionLoading('');
    }
  }

  /**
   * Shared fetch/reload/error-handling shape for both capability mutations
   * below (#2108): only the HTTP method, action key, and messaging differ
   * between revoking and adding a capability on the same resource.
   */
  async function performCapabilityAction(opts: {
    grantId: string;
    capability: string;
    method: 'DELETE' | 'PUT';
    connectionPins?: Record<string, string>;
    actionKey: string;
    successMessage: string;
    failureMessage: string;
  }) {
    setActionLoading(opts.actionKey);
    try {
      const res = await fetch(
        `/auth/api/grants/${encodeURIComponent(opts.grantId)}/capabilities/${encodeURIComponent(opts.capability)}`,
        { method: opts.method, credentials: 'include', ...(opts.connectionPins ? {
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ connectionPins: opts.connectionPins }),
        } : {}) },
      );
      if (res.ok) {
        showStatus('success', opts.successMessage);
        await loadData();
      } else {
        const body = await res.json().catch(() => ({}));
        showStatus('error', body.error || opts.failureMessage);
      }
    } catch {
      showStatus('error', 'Network error. Please try again.');
    } finally {
      setActionLoading('');
    }
  }

  async function handleRevokeCapability(grantId: string, capability: string) {
    await performCapabilityAction({
      grantId,
      capability,
      method: 'DELETE',
      actionKey: `revoke-cap-${grantId}-${capability}`,
      successMessage: `Revoked ${capability}.`,
      failureMessage: 'Failed to revoke capability',
    });
  }

  /** Add a single capability to an existing, active grant (#2108) — the additive counterpart to per-capability revocation. */
  async function handleAddCapability(grantId: string, capability: string, connectionPins?: Record<string, string>) {
    await performCapabilityAction({
      grantId,
      capability,
      method: 'PUT',
      connectionPins,
      actionKey: `add-cap-${grantId}`,
      successMessage: `Added ${capability}.`,
      failureMessage: 'Failed to add capability',
    });
  }

  async function handlePinCapability(grantId: string, capability: string, connectionPins: Record<string, string>) {
    await performCapabilityAction({
      grantId,
      capability,
      method: 'PUT',
      connectionPins,
      actionKey: `pin-cap-${grantId}-${capability}`,
      successMessage: `Updated connection for all ${capability.split(':')[0]} capabilities on this grant.`,
      failureMessage: 'Failed to update connection',
    });
  }

  async function handleRevokeAll(grantId: string) {
    const key = `revoke-all-${grantId}`;
    setActionLoading(key);
    try {
      const res = await fetch(`/auth/api/grants/${encodeURIComponent(grantId)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (res.ok) {
        showStatus('success', 'Grant revoked.');
        await loadData();
      } else {
        const body = await res.json().catch(() => ({}));
        showStatus('error', body.error || 'Failed to revoke grant');
      }
    } catch {
      showStatus('error', 'Network error. Please try again.');
    } finally {
      setActionLoading('');
    }
  }

  async function handleRenew(grantId: string, ttlMs?: number) {
    const key = `renew-${grantId}`;
    setActionLoading(key);
    try {
      const res = await fetch(`/auth/api/grants/${encodeURIComponent(grantId)}/renew`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ttlMs === undefined ? {} : { ttlMs }),
      });
      if (res.ok) {
        const body = await res.json();
        showStatus('success', `Grant renewed. New expiry: ${formatDateTime(body.grant?.expiresAt) ?? 'refreshing…'}`);
        await loadData();
      } else {
        const body = await res.json().catch(() => ({}));
        showStatus('error', body.error || 'Failed to renew grant');
      }
    } catch {
      showStatus('error', 'Network error. Please try again.');
    } finally {
      setActionLoading('');
    }
  }

  /**
   * Issue the first grant to an agent directly from its card (#1894). This
   * is the only UI path a knock-accepted, zero-grant agent has toward
   * authority — it now exists at all because the agent finally appears in
   * `agents` (the read-path fix), not because this call implies any
   * authority by itself.
   */
  async function handleIssueFirstGrant(agentDid: string, capabilities: string[], connectionPins: Record<string, string> | undefined, audience: GrantAudience) {
    if (!delegator) return;
    if (capabilities.length === 0) {
      showStatus('error', 'Enter at least one capability (e.g. messages:write).');
      return;
    }

    const key = `issue-grant-${agentDid}`;
    setActionLoading(key);
    try {
      const res = await fetch('/auth/api/grants', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ agentDid, capabilities, audience, ...(connectionPins ? { connectionPins } : {}) }),
      });
      if (res.ok) {
        showStatus('success', 'Grant issued.');
        await loadData();
      } else {
        const body = await res.json().catch(() => ({}));
        showStatus('error', body.error || 'Failed to issue grant');
      }
    } catch {
      showStatus('error', 'Network error. Please try again.');
    } finally {
      setActionLoading('');
    }
  }

  /** Provision a new agent via the envelope provisioner (#1933): identity + minimal grants + RFC-31 envelope in one call. */
  async function handleCreateProvision(input: { name: string; handle: string; harness: ProvisionHarness; placement: ProvisionPlacement; scopes: string[]; provider: string; employeeDid?: string }) {
    if (!session || !delegator) return;
    setActionLoading('provision');
    try {
      const res = await fetch('/auth/api/agents/provision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          servingDid: delegator.did,
          ...(input.employeeDid ? { employeeDid: input.employeeDid } : {}),
          name: input.name,
          ...(input.handle ? { handle: input.handle } : {}),
          harness: input.harness,
          placement: input.placement,
          scopes: input.scopes,
          model: { provider: input.provider },
        }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.provision?.placement === 'local' && data.provision.agentDid && data.keypair) {
          setCreatedAgent({
            did: data.provision.agentDid,
            handle: data.provision.handle,
            displayName: data.provision.displayName,
            owner: delegator,
            provisionId: data.provision.id,
            keypair: data.keypair,
          });
          // Refreshing hides the page; keep the wizard pending until the
          // response-only key has been downloaded and acknowledged.
          return;
        }
        showStatus(
          data.provision?.status === 'failed' ? 'error' : 'success',
          data.provision?.status === 'failed' ? 'Provisioning failed — see step detail below.' : 'Agent provisioned.',
        );
        setShowProvisionWizard(false);
        await loadData();
      } else {
        const body = await res.json().catch(() => ({}));
        showStatus('error', body.error || 'Failed to provision agent');
      }
    } catch {
      showStatus('error', 'Network error. Please try again.');
    } finally {
      setActionLoading('');
    }
  }

  async function handleRevokeProvision(provisionId: string) {
    const key = `revoke-provision-${provisionId}`;
    setActionLoading(key);
    try {
      const res = await fetch(`/auth/api/agents/provision/${encodeURIComponent(provisionId)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (res.ok) {
        showStatus('success', 'Provision revoked.');
        await loadData();
      } else {
        const body = await res.json().catch(() => ({}));
        showStatus('error', body.error || 'Failed to revoke provision');
      }
    } catch {
      showStatus('error', 'Network error. Please try again.');
    } finally {
      setActionLoading('');
    }
  }

  async function handleDownloadBundle(provisionId: string) {
    const key = `bundle-${provisionId}`;
    setActionLoading(key);
    try {
      const res = await fetch(`/auth/api/agents/provision/${encodeURIComponent(provisionId)}/bundle`, {
        credentials: 'include',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        showStatus('error', body.error || 'Failed to build bundle');
        return;
      }
      const data = await res.json();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${provisionId}-bundle.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      showStatus('error', 'Network error. Please try again.');
    } finally {
      setActionLoading('');
    }
  }

  function downloadKeypair() {
    if (!createdAgent) return;
    const blob = new Blob(
      [JSON.stringify({
        did: createdAgent.did,
        handle: createdAgent.handle,
        ...createdAgent.keypair,
      }, null, 2)],
      { type: 'application/json' }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `.agent-${createdAgent.handle}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function completeKeyHandoff() {
    setCreatedAgent(null);
    setShowProvisionWizard(false);
    showStatus('success', 'Agent key file saved. See the provision below for bundle and step details.');
    await loadData();
  }

  function copyConfigSnippet() {
    if (!createdAgent) return;
    const snippet = JSON.stringify({
      plugins: {
        entries: {
          imajin: {
            config: {
          nodeUrl: NODE_URL,
          did: createdAgent.did,
          keypairPath: `/path/to/.agent-${createdAgent.handle}.json`,
        },
      },
    },
  },
}, null, 2);
    fireAndForget(navigator.clipboard.writeText(snippet).then(() => {
      showStatus('success', 'Config copied to clipboard');
    }), 'auth:agents:clipboard');
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[#0a0a0a] flex items-center justify-center">
        <div className="text-center text-gray-400">Loading agents…</div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#0a0a0a] p-4 md:p-8">
      <div className="max-w-2xl mx-auto space-y-8">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-2xl font-bold text-white mb-1">Agents</h1>
            <p className="text-gray-400 text-sm">Scoped delegation grants for agents that act on your behalf.</p>
          </div>
          <div className="flex gap-4 flex-wrap">
            <div className="max-w-64 space-y-1">
            <button type="button"
              onClick={() => setShowProvisionWizard(true)}
              className="px-4 py-2 border border-amber-600 text-amber-400 hover:bg-amber-900/20 text-sm font-semibold rounded-lg transition-colors"
            >
              + Provision Agent
            </button>
            <p className="text-xs text-gray-400">Identity, selected grants and a runtime bundle; Local includes a one-time keypair.</p>
            </div>
            <div className="max-w-64 space-y-1">
            <button type="button"
              onClick={() => { setShowCreateForm(true); resetForm(); }}
              className="px-4 py-2 bg-amber-500 hover:bg-amber-400 text-black text-sm font-semibold rounded-lg transition-colors"
            >
              + Create Agent
            </button>
            <p className="text-xs text-gray-400">Bare identity and a one-time keypair, without a bundle or delegation grants. Personal identities only.</p>
            </div>
          </div>
        </div>

        {delegator && (
          <section aria-label="Grant delegator" className="rounded-xl border border-amber-800 p-4 space-y-2 text-sm break-words">
            <p className="text-amber-400">
              {delegator.isOrganization ? 'Issuing grants as organization' : 'Issuing grants as your personal identity'}
              {delegator.name ? ` — ${delegator.name}` : ''}
            </p>
            <p className="text-gray-400">Delegator DID: <span className="font-mono text-gray-200 break-all">{delegator.did}</span></p>
            <p className="text-gray-400">Authenticated human: <span className="font-mono text-gray-200 break-all">{delegator.actorDid}</span></p>
          </section>
        )}

        <section aria-label="Issue grant to agent DID" className="rounded-xl border border-gray-800 p-4 space-y-3">
          <h2 className="text-lg font-semibold text-white">Grant an existing agent a capability</h2>
          <p className="text-sm text-gray-400">No membership required. Enter the agent DID; the selected delegator above grants scoped authority, not organization membership.</p>
          <label htmlFor="grant-agent-did" className="block text-sm text-gray-400">Agent DID</label>
          <input id="grant-agent-did" value={grantAgentDid} onChange={(e) => setGrantAgentDid(e.target.value.trim())}
            className="w-full min-w-0 px-2 py-2 text-sm border border-gray-700 rounded bg-black text-white" />
          <FirstGrantForm
            key={grantAgentDid}
            agentLabel="agent DID"
            grantor={delegator}
            connections={grantConnections}
            submitting={actionLoading === `issue-grant-${grantAgentDid}`}
            disabled={!delegator || !grantAgentDid.startsWith('did:')}
            submitLabel="+ Add capability to agent"
            onIssue={(capabilities, pins, audience) => handleIssueFirstGrant(grantAgentDid, capabilities, pins, audience)}
          />
        </section>

        {delegator && <ClaimAgent key={`${delegator.did}:${delegator.actorDid}`} ownerDid={delegator.did} actorDid={delegator.actorDid} />}
        {delegator && <OwnerBinding key={delegator.did} ownerDid={delegator.did} />}
        {delegator?.isOrganization && <AdoptAgent orgDid={delegator.did} onAdopted={loadData} />}
        <MyAgentsPanel />

        {/* Envelope provisioner (#1933): new agent flow */}
        {showProvisionWizard && (
          <ProvisionWizard
            owner={delegator}
            submitting={actionLoading === 'provision'}
            onSubmit={handleCreateProvision}
            onCancel={() => setShowProvisionWizard(false)}
          />
        )}

        {/* Status message */}
        {statusMessage && (
          <div className={`p-4 rounded-lg border ${statusMessage.type === 'success' ? 'bg-green-900/20 border-green-800 text-green-400' : 'bg-red-900/20 border-red-800 text-red-400'}`}>
            {statusMessage.text}
          </div>
        )}

        {/* Create agent form */}
        {showCreateForm && !createdAgent && (
          <div className="bg-[#0a0a0a] border border-gray-800 rounded-2xl p-8">
            <h2 className="text-lg font-semibold text-white mb-4">Create new agent</h2>
            {delegator ? <AgentOwner owner={delegator} /> : (
              <p role="alert" className="text-sm text-red-400">Agent owner unavailable. Reload before creating an agent.</p>
            )}
            <form onSubmit={handleCreate} className="space-y-4">
              <AgentHandleField id="create-agent-handle" value={handle} onChange={setHandle} focusOnMount />
              <div>
                <label htmlFor="create-agent-display-name" className="block text-sm text-gray-400 mb-1">Display name</label>
                <input
                  id="create-agent-display-name"
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Travel Agent"
                  className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-amber-500 focus:border-transparent"
                />
              </div>
              <div>
                <label htmlFor="create-agent-bio" className="block text-sm text-gray-400 mb-1">Bio</label>
                <textarea
                  id="create-agent-bio"
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  placeholder="Helps plan trips"
                  rows={3}
                  className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-amber-500 focus:border-transparent resize-none"
                />
              </div>
              <div className="flex gap-3 pt-2">
                <button
                  type="submit"
                  disabled={!delegator || !handleValid || actionLoading === 'create'}
                  className="px-6 py-2 bg-amber-500 hover:bg-amber-400 text-black font-medium rounded-lg transition disabled:opacity-50"
                >
                  {actionLoading === 'create' ? 'Creating…' : 'Create Agent'}
                </button>
                <button
                  type="button"
                  onClick={() => { setShowCreateForm(false); resetForm(); }}
                  className="px-6 py-2 border border-gray-700 text-gray-400 hover:text-white rounded-lg transition"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        )}

        {createdAgent?.provisionId && (
          <AgentKeyHandoff
            handle={createdAgent.handle}
            did={createdAgent.did}
            ownerLabel={createdAgent.owner.handle ? `@${createdAgent.owner.handle}` : createdAgent.owner.name || createdAgent.owner.did}
            onDownload={downloadKeypair}
            onComplete={() => { void completeKeyHandoff(); }}
          />
        )}

        {/* Direct creation retains its existing keypair and config download. */}
        {createdAgent && !createdAgent.provisionId && (
          <div className="bg-amber-900/10 border border-amber-700/50 rounded-2xl p-8 space-y-6">
            <div>
              <h2 className="text-lg font-semibold text-white mb-1">{createdAgent.provisionId ? 'Local agent keypair' : 'Agent created!'}</h2>
              <AgentOwner owner={createdAgent.owner} />
              <p className="text-sm text-gray-400">
                <strong className="text-amber-400">Save this keypair now.</strong> It will never be shown again.
              </p>
              {createdAgent.provisionId && <p className="text-sm text-gray-400">Save as <code>{`.agent-${createdAgent.handle}.json`}</code>, restrict file permissions to 0600, and point the bundle&apos;s keypairPath at it. The bundle contains no private key.</p>}
            </div>

            <div className="bg-black border border-gray-800 rounded-lg p-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs text-gray-500 font-mono">{createdAgent.handle}</span>
                <span className="text-xs text-gray-500 font-mono">{createdAgent.did}</span>
              </div>
              <div className="flex gap-3">
                <button type="button"
                  onClick={downloadKeypair}
                  className="flex-1 px-4 py-2 bg-amber-600 hover:bg-amber-500 text-black text-sm font-medium rounded-lg transition"
                >
                  Download Keypair JSON
                </button>
                {createdAgent.provisionId ? <button type="button"
                  onClick={() => handleDownloadBundle(createdAgent.provisionId!)}
                  disabled={actionLoading === `bundle-${createdAgent.provisionId}`}
                  className="flex-1 px-4 py-2 border border-amber-700 text-amber-400 hover:bg-amber-900/20 text-sm font-medium rounded-lg transition disabled:opacity-40"
                >
                  Download bundle
                </button> : <button type="button"
                  onClick={copyConfigSnippet}
                  className="flex-1 px-4 py-2 border border-amber-700 text-amber-400 hover:bg-amber-900/20 text-sm font-medium rounded-lg transition"
                >
                  Copy OpenClaw Config
                </button>}
              </div>
            </div>

            {!createdAgent.provisionId && <div className="bg-black border border-gray-800 rounded-lg p-4">
              <p className="text-xs text-gray-500 mb-2">OpenClaw config snippet:</p>
              <pre className="text-xs text-gray-300 font-mono overflow-x-auto whitespace-pre">
{JSON.stringify({
  plugins: {
    entries: {
      imajin: {
        config: {
          nodeUrl: NODE_URL,
          did: createdAgent.did,
          keypairPath: `/path/to/.agent-${createdAgent.handle}.json`,
        },
      },
    },
  },
}, null, 2)}
              </pre>
            </div>}

            <button type="button"
              onClick={() => { setCreatedAgent(null); setShowCreateForm(false); }}
              className="text-sm text-gray-500 hover:text-gray-300 transition"
            >
              Done
            </button>
          </div>
        )}

        {/* Pending contact requests (knocks, #1883) */}
        {pendingKnocks.length > 0 && (
          <div className="bg-[#0a0a0a] border border-gray-800 rounded-2xl p-8">
            <h2 className="text-lg font-semibold text-white mb-1">Pending contact requests</h2>
            <p className="text-gray-400 text-sm mb-6">
              External agents that have knocked, declaring you as their target. Accepting creates an identity only — it grants zero capabilities. Grant capabilities separately from an agent&apos;s detail view once it&apos;s in your agents list below.
            </p>
            <div className="space-y-3">
              {pendingKnocks.map((knock) => (
                <div key={knock.knockId} className="p-4 bg-gray-900 rounded-xl border border-gray-800">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-white text-sm">{knock.selfDescription || 'No description provided.'}</p>
                      <p className="text-xs text-gray-600 font-mono mt-1 truncate">{knock.agentDid}</p>
                      {knock.externalDid && (
                        <p className="text-xs text-gray-600 mt-1 flex items-center gap-1.5 flex-wrap">
                          Claims external identity: <span className="font-mono">{knock.externalDid}</span>
                          <ExternalDidBadge verification={knock.externalDidVerification} />
                        </p>
                      )}
                      {knock.requestedCapabilities.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mt-2">
                          {knock.requestedCapabilities.map((cap) => (
                            <span key={cap} className="px-1.5 py-0.5 text-xs rounded border border-gray-700 text-gray-400">
                              {cap} <span className="text-gray-600">(requested, advisory only)</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-col gap-2 flex-shrink-0">
                      <button type="button"
                        onClick={() => handleKnockResponse(knock.knockId, 'accept')}
                        disabled={actionLoading === `accept-${knock.knockId}` || actionLoading === `decline-${knock.knockId}`}
                        className="text-xs px-3 py-1 bg-amber-500 hover:bg-amber-400 text-black rounded transition disabled:opacity-50"
                      >
                        {actionLoading === `accept-${knock.knockId}` ? '…' : 'Accept'}
                      </button>
                      <button type="button"
                        onClick={() => handleKnockResponse(knock.knockId, 'decline')}
                        disabled={actionLoading === `accept-${knock.knockId}` || actionLoading === `decline-${knock.knockId}`}
                        className="text-xs px-3 py-1 border border-gray-700 text-gray-400 rounded hover:text-white transition disabled:opacity-50"
                      >
                        {actionLoading === `decline-${knock.knockId}` ? '…' : 'Decline'}
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Agents list — grants view (#1887): one list, local and external agents alike */}
        <div className="bg-[#0a0a0a] border border-gray-800 rounded-2xl p-4 sm:p-8">
          <h2 className="text-lg font-semibold text-white mb-6">Your agents</h2>

          {agents.length === 0 ? (
            <div className="text-center py-8">
              <div className="text-4xl mb-3">🤖</div>
              <p className="text-gray-400 text-sm mb-2">No agents yet</p>
              <p className="text-gray-600 text-xs">
                Create an agent to let it act on your behalf across the Imajin network.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {agents.map((agent) => {
                const agentProvisions = provisions.filter((p) => p.agentDid === agent.did);
                return (
                <div
                  key={agent.did}
                  className="p-4 bg-gray-900 rounded-xl border border-gray-800 space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1 flex-wrap">
                        <span className="text-lg">{agent.isExternal ? '🌐' : '🤖'}</span>
                        <span className="text-white font-medium">{agentLabel(agent)}</span>
                        <span
                          className={`px-1.5 py-0.5 text-xs rounded border ${
                            agent.isExternal
                              ? 'border-sky-700 text-sky-400 bg-sky-900/20'
                              : 'border-gray-700 text-gray-400 bg-gray-800'
                          }`}
                        >
                          {agent.isExternal ? 'external' : 'local'}
                        </span>
                        {agent.hasLegacyMembership && (
                          <span
                            className="px-1.5 py-0.5 text-xs rounded border border-amber-700 text-amber-400 bg-amber-900/20"
                            title="This agent still relies on the legacy role:agent membership fallback — issue a scoped grant to replace it."
                          >
                            legacy fallback
                          </span>
                        )}
                        {agent.role === 'connected' && (
                          <span
                            className="px-1.5 py-0.5 text-xs rounded border border-sky-800 text-sky-300 bg-sky-950/30"
                            title="This agent knocked and was accepted, but holds no delegation grant yet. Appearing here implies no authority — issue a scoped grant below to grant its first capability."
                          >
                            connected — no capabilities granted
                          </span>
                        )}
                        {agentProvisions.map((p) => (
                          <span
                            key={p.id}
                            className={`px-1.5 py-0.5 text-xs rounded border capitalize ${PROVISION_STATUS_STYLES[p.status] ?? PROVISION_STATUS_STYLES.pending}`}
                            title={`Provisioned agent — ${p.harness}, ${p.placement}`}
                          >
                            {p.harness} · {p.placement} · {provisionStatusLabel(p.status)}
                          </span>
                        ))}
                      </div>
                      {agent.handle && <p className="text-xs text-gray-500">@{agent.handle}</p>}
                      <p className="text-xs text-gray-600 font-mono mt-0.5 break-all">{agent.did}</p>
                      {agent.externalDid && (
                        <p className="text-xs text-gray-600 mt-1 flex items-center gap-1.5 flex-wrap">
                          External identity: <span className="font-mono">{agent.externalDid}</span>
                          <ExternalDidBadge verification={agent.externalDidVerification} />
                        </p>
                      )}
                      {agent.createdAt && (
                        <p className="text-xs text-gray-600 mt-1">Created {formatDate(agent.createdAt)}</p>
                      )}
                    </div>

                  </div>

                  {agentConnections?.agents.some(controlled => controlled.did === agent.did) && (
                    <AgentConnections agent={agent} data={agentConnections} onChanged={loadData} />
                  )}

                  {agent.grants.length === 0 ? (
                    <div className="space-y-2">
                      <p className="text-xs text-gray-600">
                        No grants issued yet{agent.hasLegacyMembership ? ' — this agent is currently authorized only via the legacy membership fallback.' : '.'}
                      </p>
                      <FirstGrantForm
                        agentLabel={agentLabel(agent)}
                        grantor={delegator}
                        submitting={actionLoading === `issue-grant-${agent.did}`}
                        connections={grantConnections}
                        onIssue={(capabilities, pins, audience) => handleIssueFirstGrant(agent.did, capabilities, pins, audience)}
                      />
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {agent.grants.map((grant) => (
                        <GrantCard
                          key={grant.grantId}
                          grant={grant}
                          actionLoading={actionLoading}
                          onRevokeCapability={handleRevokeCapability}
                          onRevokeAll={handleRevokeAll}
                          onRenew={handleRenew}
                          onAddCapability={handleAddCapability}
                          onPinCapability={handlePinCapability}
                          connections={grantConnections}
                        />
                      ))}
                    </div>
                  )}
                  {(agent.role === 'owner' || agentProvisions.length > 0) && (
                    <AgentLifecycleControls did={agent.did} onChanged={loadData} />
                  )}

                  {agentProvisions.length > 0 && (
                    <div className="space-y-2">
                      {agentProvisions.map((provision) => (
                        <ProvisionPanel
                          key={provision.id}
                          provision={provision}
                          actionLoading={actionLoading}
                          onRevoke={handleRevokeProvision}
                          onDownloadBundle={handleDownloadBundle}
                          onRetrace={handleRetrace}
                          onChanged={loadData}
                        />
                      ))}
                    </div>
                  )}
                </div>
                );
              })}
            </div>
          )}
        </div>

        {provisions.filter(p => p.agentDid && !agents.some(agent => agent.did === p.agentDid)).map(provision => (
          <div key={provision.id} className="p-4 bg-gray-900 rounded-xl border border-gray-800 space-y-3">
            <p className="text-white">{provision.displayName || provision.handle}</p>
            <p className="text-xs text-gray-400">@{provision.handle}</p>
            <p className="text-xs text-gray-500 break-all">{provision.agentDid}</p>
            <ProvisionPanel provision={provision} actionLoading={actionLoading}
              onRevoke={handleRevokeProvision} onDownloadBundle={handleDownloadBundle} onRetrace={handleRetrace} onChanged={loadData} />
            <AgentLifecycleControls did={provision.agentDid!} onChanged={loadData} />
          </div>
        ))}

        {/* Retrace (#1962): read-only causal walk from any outcome back to the originating wish. */}
        <RetracePane key={retraceRequestId} initialArtifact={retraceArtifact} />
      </div>
    </div>
  );
}
