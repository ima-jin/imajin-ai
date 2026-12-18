'use client';

import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { connectionSlot } from '@/src/lib/kernel/connection-slots';
import { getConnector } from '@/src/lib/kernel/connector-registry';
import { SlotConfirmationContext, SlotGrants, readSlotGrants, grantDependencyWarning } from './SlotGrants';

const SlotContext = createContext('primary');
export const useConnectionSlot = () => useContext(SlotContext);
const RefreshContext = createContext<() => void>(() => {});
export const useRefreshConnections = () => useContext(RefreshContext);

/** Omitted selectors remain the legacy primary connection. */
export function slotRoute(route: string, slot: string): string {
  if (slot === 'primary') return route;
  const url = new URL(route, 'http://localhost');
  url.searchParams.set('slot', slot);
  return `${url.pathname}${url.search}${url.hash}`;
}

interface Connection {
  slot: string;
  label: string;
  accountEmail: string | null;
  accountLogin?: string | null;
  installationId?: string | null;
  credentialKind?: 'oauth' | 'installation';
  connected: boolean;
  configured?: boolean;
  scopes?: string[];
}

const PRIMARY: Connection = { slot: 'primary', label: 'Primary', accountEmail: null, connected: false };

function accountIdentity(connection: Connection, connectorId: string): string {
  if (!connection.connected) return 'No account connected';
  if (connectorId !== 'github') return connection.accountEmail || 'Account connected';
  if (connection.credentialKind === 'installation') {
    if (!connection.accountLogin) return 'GitHub App installation';
    const installationLabel = connection.installationId ? `installation ${connection.installationId}` : 'GitHub App installation';
    return `@${connection.accountLogin} · ${installationLabel}`;
  }
  return connection.accountLogin ? `@${connection.accountLogin}` : 'login unknown — reconnect to label';
}

function providerLabel(connectorId: string, connection?: Connection, actingDid?: string): string {
  const entry = getConnector(connectorId);
  if (connectorId === 'github') {
    const installation = connection?.credentialKind === 'installation' || (!connection?.credentialKind && actingDid);
    return `GitHub · ${installation ? 'App installation' : 'OAuth (personal)'}`;
  }
  return `${entry?.name ?? connectorId} · ${entry?.ingestionPattern === 'oauth' ? 'OAuth' : 'Connections'}`;
}
const inputClass = 'w-full min-w-0 rounded-lg border border-white/20 bg-black/30 px-3 py-2 text-sm text-white';
const buttonClass = 'rounded-lg border border-white/20 px-3 py-2 text-sm text-gray-200 hover:bg-white/10 disabled:opacity-50';

function editableLabel(connection?: Connection): string {
  if (!connection) return '';
  const defaultLabel = connection.label === connection.slot
    || (connection.slot === 'primary' && connection.label === 'Primary');
  return defaultLabel ? connection.accountLogin || connection.label : connection.label;
}

/** One owner-checked metadata projection for initial and background reads. */
async function connectionListing(fetcher: (url: string) => Promise<Response>, endpoint: string, actingDid?: string) {
  const response = await fetcher(endpoint);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Could not load connections.');
  if (actingDid && data.ownerDid !== actingDid) throw new Error('Connection owner mismatch.');
  const listed: Connection[] = Array.isArray(data.connections) ? data.connections : [];
  return {
    ownerDid: typeof data.ownerDid === 'string' ? data.ownerDid : null,
    connections: listed.some(connection => connection.slot === 'primary') ? listed : [PRIMARY, ...listed],
  };
}

/** Status may include granted corpora too: never count another owner's same-named slot. */
async function removalDependencies(connectorId: string, slot: string, ownerDid: string | null, actingDid?: string): Promise<string> {
  if (connectorId !== 'github') return '';
  try {
    if (!ownerDid) throw new Error('Connection owner unavailable');
    const response = await fetch('/auth/corpus/api/status', {
      credentials: 'include', cache: 'no-store', ...(actingDid ? { headers: { 'X-Acting-As': actingDid } } : {}),
    });
    if (!response.ok) throw new Error('Corpus status unavailable');
    const status = await response.json() as {
      sources?: { source?: unknown; ownerDid?: string; credentialRef?: string }[];
    };
    if (!Array.isArray(status.sources)) throw new Error('Corpus status unavailable');
    const names = [...new Set(status.sources.filter(source =>
      source.ownerDid === ownerDid && source.credentialRef === `github:${slot}` && typeof source.source === 'string',
    ).map(source => source.source as string))].sort((left, right) => left.localeCompare(right, 'en'));
    const count = `${names.length} corpus ${names.length === 1 ? 'source depends' : 'sources depend'} on this connection`;
    const list = names.map(name => `- ${name}`).join('\n');
    return `\n\n${count}.${list ? '\n' + list : ''}`;
  } catch {
    throw new Error('Could not load dependent corpus sources. Try again before removing this connection.');
  }
}

export function ConnectionSlots({ connectorId, actingDid, children }: Readonly<{
  connectorId: string;
  actingDid?: string;
  children: (slot: string) => ReactNode;
}>) {
  const params = useSearchParams();
  const requested = params.get('slot');
  let initial = 'primary';
  let invalidSlot = false;
  try { initial = connectionSlot(requested); } catch { invalidSlot = true; }
  const [slot, setSlot] = useState(initial);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [ownerDid, setOwnerDid] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [newSlot, setNewSlot] = useState('');
  const [label, setLabel] = useState('');
  const [rename, setRename] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const endpoint = `/connections/api/connectors/${encodeURIComponent(connectorId)}/connections`;
  const connectionFetch = useCallback((url: string, init?: RequestInit) => {
    if (!actingDid) return init ? fetch(url, init) : fetch(url);
    const headers = new Headers(init?.headers);
    headers.set('X-Acting-As', actingDid);
    return fetch(url, { ...init, headers });
  }, [actingDid]);
  const refresh = useCallback(() => {
    // Background metadata refresh keeps account identity/current connection
    // badges up to date without unmounting the in-progress configure form.
    void connectionListing(connectionFetch, endpoint, actingDid).then(data => {
      setOwnerDid(data.ownerDid);
      setConnections(data.connections);
    }).catch(() => { /* The per-slot status control reports action errors. */ });
  }, [endpoint, connectionFetch, actingDid]);

  useEffect(() => {
    if (!invalidSlot) setSlot(initial);
  }, [initial, invalidSlot]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const data = await connectionListing(connectionFetch, endpoint, actingDid);
        if (!cancelled) {
          setOwnerDid(data.ownerDid);
          setConnections(data.connections);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load connections.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [endpoint, connectionFetch, actingDid]);

  const selected = connections.find((connection) => connection.slot === slot);
  const confirmSlot = useCallback(async (message: string, target = slot) => {
    const grants = await readSlotGrants(connectorId, ownerDid, actingDid);
    return window.confirm(message + grantDependencyWarning(grants, target));
  }, [connectorId, ownerDid, actingDid, slot]);
  const selectedLabel = editableLabel(selected);
  useEffect(() => { setRename(selectedLabel); }, [selectedLabel, slot]);

  function select(next: string) {
    setSlot(next);
    setError(null);
    const url = new URL(window.location.href);
    url.searchParams.set('slot', next);
    // A previous callback outcome must not appear on a different connection.
    for (const key of ['connected', 'connector', 'error']) url.searchParams.delete(key);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }

  async function save(event: React.FormEvent, create: boolean) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const target = create ? connectionSlot(newSlot) : slot;
      if (create && !newSlot.trim()) throw new Error('Enter a connection slot.');
      if (create && connections.some((c) => c.slot === target)) throw new Error('That slot already exists. Choose it above.');
      const nextLabel = (create ? label : rename).trim();
      if (!nextLabel) throw new Error('Enter a connection label.');
      const response = await connectionFetch(create ? endpoint : `${endpoint}?slot=${encodeURIComponent(target)}`, {
        method: create ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(create ? { slot: target, label: nextLabel } : { label: nextLabel }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not save connection.');
      setConnections((current) => create
        ? [...current, { slot: target, label: nextLabel, accountEmail: null, connected: false }]
        : current.map((c) => c.slot === target ? { ...c, label: nextLabel } : c));
      if (create) {
        select(target);
        setAdding(false);
        setNewSlot('');
        setLabel('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save connection.');
    } finally { setBusy(false); }
  }

  async function remove(connection: Connection) {
    if (connection.slot === 'primary' || busy) return;
    setBusy(true);
    setError(null);
    try {
      const dependencies = await removalDependencies(connectorId, connection.slot, ownerDid, actingDid);
      if (!await confirmSlot(`Remove "${connection.label}" (slot: ${connection.slot})? Access to its sealed credentials will be revoked. Consumers bound to it will show "Connection removed". Grant history is retained. Other connections are not affected.${dependencies}`, connection.slot)) return;
      const response = await connectionFetch(`/${encodeURIComponent(connectorId)}/api/disconnect?slot=${encodeURIComponent(connection.slot)}&remove=true`, { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not remove connection.');
      setConnections(current => current.filter(c => c.slot !== connection.slot));
      setNotice(`Connection removed: ${connection.label} (${connection.slot}). Select another connection explicitly.`);
      // Keep the removed selector: never silently mount primary's controls.
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove connection.');
    } finally { setBusy(false); }
  }

  return (
    <div className="min-w-0 space-y-4">
      <section aria-label="Connections" className="min-w-0 rounded-xl border border-white/10 bg-white/5 p-4 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-white">{providerLabel(connectorId, selected, actingDid)}</h2>
          <button type="button" className={buttonClass} onClick={() => setAdding(!adding)} disabled={loading || busy}>
            {adding ? 'Cancel add' : 'Add connection'}
          </button>
        </div>
        {loading && <p className="text-sm text-gray-400">Loading connections…</p>}
        {!loading && connections.length > 0 && (
          <>
            <ul aria-label="Connection accounts" className="min-w-0 space-y-2">
              {connections.map((connection) => (
                <li key={connection.slot} className="min-w-0">
                  <button type="button" aria-pressed={connection.slot === slot}
                    onClick={() => select(connection.slot)} disabled={busy}
                    className={`w-full min-w-0 rounded-lg border p-3 text-left transition disabled:opacity-50 ${
                      connection.slot === slot
                        ? 'border-amber-500/50 bg-amber-500/10'
                        : 'border-white/10 hover:border-white/30 hover:bg-white/5'
                    }`}>
                    <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <span className="min-w-0 break-all text-sm font-medium text-white">{connection.label}</span>
                      <span className={`text-xs ${connection.connected ? 'text-green-400' : 'text-gray-400'}`}>
                        {connection.connected ? 'Connected' : 'Not connected'}
                      </span>
                    </span>
                    <span className="mt-1 block break-all text-sm text-gray-300">
                      {accountIdentity(connection, connectorId)}
                    </span>
                    <span className="mt-1 block break-all font-mono text-xs text-gray-500">{connection.slot}</span>
                  </button>
                  <button type="button" className={`${buttonClass} mt-2`}
                    aria-label={`Remove ${connection.label} (${connection.slot})`}
                    disabled={busy || connection.slot === 'primary'}
                    title={connection.slot === 'primary' ? 'Primary connection cannot be removed. Disconnect it instead.' : undefined}
                    onClick={() => { void remove(connection); }}>
                    Remove
                  </button>
                  {connection.slot === 'primary' && <p className="mt-1 text-xs text-gray-400">Primary cannot be removed. Use Disconnect instead.</p>}
                  <SlotGrants key={`${ownerDid}:${connectorId}:${connection.slot}`} provider={connectorId}
                    ownerDid={ownerDid} actingDid={actingDid} slot={connection.slot} />
                </li>
              ))}
            </ul>
            <label className="block text-sm text-gray-300">
              <span className="block">Selected connection</span>
              <select aria-label="Selected connection" className={`${inputClass} mt-2`} value={slot}
                disabled={busy} onChange={(event) => select(event.target.value)}>
                {!selected && <option value={slot}>{slot} — not found</option>}
                {connections.map((c) => (
                  <option key={c.slot} value={c.slot}>
                    {c.label} ({c.slot}) — {accountIdentity(c, connectorId)}{c.connected ? ' — Connected' : ' — Not connected'}
                  </option>
                ))}
              </select>
            </label>
            {selected && (
              <div className="space-y-2">
                <p className="break-all text-sm text-gray-400">{accountIdentity(selected, connectorId)} · {selected.slot}</p>
                <form onSubmit={(event) => { void save(event, false); }} className="flex flex-wrap gap-2">
                  <label className="min-w-0 flex-1 basis-40 text-xs text-gray-400">
                    <span className="block">Connection label</span>
                    <input aria-label="Connection label" className={`${inputClass} mt-1`} maxLength={80}
                      value={rename} onChange={(event) => setRename(event.target.value)} disabled={busy} />
                  </label>
                  <button type="submit" className={`${buttonClass} self-end`}
                    disabled={busy || !rename.trim() || rename.trim() === selected.label}>Save label</button>
                </form>
              </div>
            )}
          </>
        )}
        {adding && (
          <form aria-label="Add connection" onSubmit={(event) => { void save(event, true); }} className="space-y-3 border-t border-white/10 pt-4">
            <label className="block text-sm text-gray-300">
              <span className="block">Slot</span>
              <input aria-label="New connection slot" className={`${inputClass} mt-1`} placeholder="work"
                value={newSlot} onChange={(event) => setNewSlot(event.target.value)} required maxLength={64} />
            </label>
            <p className="text-xs text-gray-400">Use a unique lowercase slot, such as work or personal. Slots cannot be renamed.</p>
            <label className="block text-sm text-gray-300">
              <span className="block">Label — what is this connection for?</span>
              <input aria-label="New connection label" className={`${inputClass} mt-1`} placeholder="Work account"
                value={label} onChange={(event) => setLabel(event.target.value)} required maxLength={80} />
            </label>
            <button type="submit" className={buttonClass} disabled={busy || !newSlot.trim() || !label.trim()}>
              {busy ? 'Saving…' : 'Create connection'}
            </button>
          </form>
        )}
        {error && <p role="alert" className="break-words text-sm text-red-400">{error}</p>}
        {notice && <output className="block break-words text-sm text-amber-300">{notice}</output>}
        {invalidSlot && <p role="alert" className="text-sm text-red-400">Invalid connection slot. Choose a valid connection.</p>}
        {!loading && !selected && !error && <p role="alert" className="text-sm text-red-400">Connection not found. Choose a connection or add one.</p>}
      </section>
      {!loading && selected && !invalidSlot && (
        <SlotContext.Provider value={slot}>
          <RefreshContext.Provider value={refresh}>
            <SlotConfirmationContext.Provider value={confirmSlot}>
              <div key={`${actingDid ?? ''}:${slot}`}>{children(slot)}</div>
            </SlotConfirmationContext.Provider>
          </RefreshContext.Provider>
        </SlotContext.Provider>
      )}
    </div>
  );
}
