'use client';

import { useEffect, useRef, useState } from 'react';
import { getActingAs, getActingAsHeaders } from '@imajin/ui/server';

const endpoint = '/connections/api/upstreams/mcp';
const toggleValue = (values: string[], value: string, checked: boolean) =>
  checked ? [...values, value] : values.filter(item => item !== value);
export interface RemoteConnection {
  id: string; url: string; agentDid: string; phase: string; binding: string;
  scopes: string[]; availableScopes: string[]; readScope: string; approvedTools: string[];
  tools: { name: string; readOnlyHint: boolean }[];
}
async function api(body?: object) {
  const response = await fetch(endpoint, {
    method: body ? 'POST' : 'GET', cache: 'no-store',
    headers: { ...getActingAsHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error('Remote MCP request unavailable. Check your identity and approval, then retry.');
  return response.json();
}
function ToolApproval({ connection, onChange }: Readonly<{ connection: RemoteConnection; onChange: () => void }>) {
  const actingDid = getActingAs();
  const [selected, setSelected] = useState(() => connection.phase === 'approved' ? connection.approvedTools
    : connection.tools.filter(tool => tool.readOnlyHint).map(tool => tool.name));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const allowWrite = connection.scopes.some(scope => scope !== connection.readScope);
  async function act(action: 'approve' | 'revoke') {
    if (actingDid !== getActingAs()) return;
    setBusy(true); setError('');
    try {
      await api(action === 'approve'
        ? { action, id: connection.id, binding: connection.binding, tools: selected }
        : { action, id: connection.id });
      onChange();
    } catch { setError('Could not save this approval. Reload and retry.'); }
    finally { setBusy(false); }
  }
  return <article className="rounded-xl border border-white/10 p-5 space-y-4">
    <h2 className="text-lg font-semibold break-all">{connection.url}</h2>
    <p className="text-sm text-gray-400 break-all">Agent: {connection.agentDid}</p>
    <p>Requested scopes: <strong>{connection.scopes.join(', ')}</strong></p>
    <p className="text-sm text-gray-400">Status: {connection.phase}. Read-only hints are server declarations, not a guarantee of server behavior.</p>
    {[true, false].map(read => <fieldset key={String(read)} className="space-y-2">
      <legend className="font-medium">{read ? 'Read tools' : 'Write / unclassified tools'}</legend>
      {connection.tools.filter(tool => tool.readOnlyHint === read).map(tool => <label key={tool.name} className="flex gap-3 items-start text-sm">
        <input type="checkbox" checked={selected.includes(tool.name)}
          disabled={busy || connection.phase !== 'review' || (!read && !allowWrite)}
          onChange={event => setSelected(toggleValue(selected, tool.name, event.target.checked))} />
        <span className="break-all">{tool.name} <span className="text-gray-400">(readOnlyHint: {String(tool.readOnlyHint)})</span></span>
      </label>)}
      {!read && !allowWrite && <p className="text-sm text-gray-400">Write tools are disabled. Reconnect and explicitly request additional scopes to enable selection.</p>}
    </fieldset>)}
    {error && <p role="alert">{error}</p>}
    <div className="flex flex-wrap gap-3">
      {connection.phase === 'review' && <button type="button" className="rounded bg-amber-500 px-4 py-2 text-black"
        disabled={busy || !selected.length} onClick={() => void act('approve')}>Approve selected tools</button>}
      <button type="button" className="rounded border border-white/20 px-4 py-2" disabled={busy}
        onClick={() => void act('revoke')}>Revoke connection</button>
    </div>
  </article>;
}

export default function RemoteMcpConnections() {
  const [connections, setConnections] = useState<RemoteConnection[]>([]);
  const [url, setUrl] = useState('');
  const [agentDid, setAgentDid] = useState('');
  const [discovery, setDiscovery] = useState<{ url: string; scopes: string[]; readScope: string } | null>(null);
  const [scopes, setScopes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const callbackStarted = useRef(false);
  async function reload() {
    const current = generation.current;
    try {
      const result = await api();
      if (current === generation.current) setConnections(result.connections);
    } catch { if (current === generation.current) setError('Remote connections unavailable for the selected identity.'); }
  }
  useEffect(() => {
    void reload();
    const changed = () => {
      generation.current++; setConnections([]); setDiscovery(null); setScopes([]); setError('');
      void reload();
    };
    globalThis.addEventListener('imajin:acting-as-changed', changed);
    const revision = generation;
    return () => { revision.current++; globalThis.removeEventListener('imajin:acting-as-changed', changed); };
  }, []);
  useEffect(() => {
    const params = new URLSearchParams(globalThis.location.search);
    const state = params.get('state'); const code = params.get('code');
    if (!state || !code || callbackStarted.current) return;
    callbackStarted.current = true;
    // Remove the authorization code from the address bar before any network work.
    globalThis.history.replaceState(null, '', globalThis.location.pathname);
    setBusy(true);
    void api({ action: 'callback', state, code }).then(() => reload())
      .catch(() => setError('OAuth connection failed or expired. Connect again using the same acting identity.'))
      .finally(() => setBusy(false));
  }, []);
  async function discover() {
    setBusy(true); setError('');
    const current = generation.current;
    try {
      const result = await api({ action: 'discover', url });
      if (current !== generation.current) return;
      setDiscovery(result); setScopes([result.readScope]);
    } catch { setError('OAuth discovery failed. Use a public HTTPS MCP server with a read scope.'); }
    finally { setBusy(false); }
  }
  async function connect() {
    if (!discovery) return;
    setBusy(true); setError('');
    const current = generation.current; const actingDid = getActingAs();
    try {
      const result = await api({ action: 'start', url: discovery.url, agentDid, scopes });
      if (current !== generation.current || actingDid !== getActingAs()) return;
      globalThis.location.assign(result.authorizeUrl);
    } catch { setError('Could not start OAuth. Check scopes and the agent DID, then retry.'); setBusy(false); }
  }
  return <section className="space-y-6">
    <header><h1 className="text-2xl font-bold">Remote MCP connections</h1>
      <p className="text-gray-400 mt-2">Connect an outside OAuth MCP server for one agent. Credentials stay sealed in the kernel.</p></header>
    <div className="rounded-xl border border-white/10 p-5 space-y-4">
      <label className="block"><span>MCP server URL</span>
        <input className="block w-full mt-1 rounded bg-white/5 border border-white/20 p-2" type="url" value={url}
          onChange={event => { setUrl(event.target.value); setDiscovery(null); }} placeholder="https://server.example/mcp" /></label>
      <label className="block"><span>Agent DID</span>
        <input className="block w-full mt-1 rounded bg-white/5 border border-white/20 p-2" value={agentDid}
          onChange={event => setAgentDid(event.target.value)} placeholder="did:imajin:…" /></label>
      <button type="button" className="rounded border border-white/20 px-4 py-2" disabled={busy || !url}
        onClick={() => void discover()}>Discover OAuth scopes</button>
      {discovery && <fieldset className="space-y-2">
        <legend className="font-semibold">Requested scopes</legend>
        {discovery.scopes.map(scope => <label className="flex items-center gap-3" key={scope}>
          <input type="checkbox" checked={scopes.includes(scope)} disabled={busy || scope === discovery.readScope}
            onChange={event => setScopes(toggleValue(scopes, scope, event.target.checked))} />
          {scope}{scope === discovery.readScope ? ' (read — default)' : ' (additional permission — opt in)'}
        </label>)}
        <button type="button" className="rounded bg-amber-500 px-4 py-2 text-black" disabled={busy || !agentDid}
          onClick={() => void connect()}>Continue to OAuth</button>
      </fieldset>}
    </div>
    {busy && <output className="block">Working…</output>}
    {error && <p role="alert" className="text-red-300">{error}</p>}
    {connections.map(connection => <ToolApproval key={`${generation.current}:${connection.id}:${connection.binding}:${connection.phase}`}
      connection={connection} onChange={() => void reload()} />)}
  </section>;
}
