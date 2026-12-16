'use client';

import { useState } from 'react';
import { SummaryCard } from '@imajin/ui';
import { getActingAsHeaders } from '@imajin/ui/server';
import { useActingProjection } from './acting-projection';

interface EmployeeAgent {
  id: string; agentDid: string | null; handle: string;
  orgDid: string; orgName: string | null; orgHandle: string | null;
  status: string; bindingStatus: string; version: number;
}
interface MyAgents { employeeDid: string; agents: EmployeeAgent[] }
function acceptsAgents(value: unknown): value is MyAgents {
  const body = value as MyAgents | null;
  return !!body && typeof body.employeeDid === 'string' && Array.isArray(body.agents)
    && body.agents.every(agent => typeof agent.id === 'string' && typeof agent.handle === 'string'
      && typeof agent.orgDid === 'string' && typeof agent.status === 'string'
      && typeof agent.bindingStatus === 'string' && Number.isSafeInteger(agent.version));
}

/** Always the authenticated person's assignments across orgs, not the acting org's agents. */
export function MyAgentsPanel() {
  const { data, error, refresh } = useActingProjection('/auth/api/agents/mine', 30_000, acceptsAgents);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function decide(agent: EmployeeAgent, action: 'accept' | 'decline' | 'revoke') {
    setBusy(true); setMessage('');
    try {
      const response = await fetch(`/auth/api/agents/provision/${encodeURIComponent(agent.id)}/binding`, {
        method: 'POST', credentials: 'include',
        headers: { ...getActingAsHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, version: agent.version }),
      });
      if (!response.ok) throw new Error('Unable to change binding. Refresh and retry.');
      setMessage('Signed binding decision recorded.'); refresh();
    } catch { setMessage('Unable to change binding. Refresh and retry.'); }
    finally { setBusy(false); }
  }
  if (!data && !error) return null;
  return <SummaryCard title="My agents" count={data?.agents.length}
    needsAction={error || !!data?.agents.some(agent => agent.bindingStatus === 'pending')}
    aria-label="My agents" className="space-y-3 text-sm [overflow-wrap:anywhere]">
    <p className="text-gray-400">Your employee bindings across all organizations, independent of the selected acting identity.
      Pending agents cannot act or bill to the organization. Decisions are recorded in a node-signed acceptance record.</p>
    <button type="button" onClick={refresh} className="min-h-11 px-3 text-amber-300 underline">Refresh my agents</button>
    {error && <p role="alert">My agents unavailable. Refresh to retry.</p>}
    {message && <p role="status">{message}</p>}
    {data && <p className="text-xs text-gray-400">Employee: {data.employeeDid}</p>}
    {data?.agents.length === 0 && <p>No agents bound to you.</p>}
    {data?.agents.map(agent => <article key={agent.id} aria-label={`Employee agent ${agent.handle}`}
      className="rounded-lg border border-gray-700 p-3 space-y-2">
      <h3 className="font-semibold">@{agent.handle}</h3>
      <p>Organization: {agent.orgName || agent.orgHandle || agent.orgDid}</p>
      <p className="text-xs text-gray-400">{agent.orgDid}</p>
      <p>Binding: {agent.bindingStatus} · Agent: {agent.status.replaceAll('_', ' ')}</p>
      <div className="flex flex-wrap gap-3">
        {agent.bindingStatus === 'pending' && <>
          <button type="button" disabled={busy} onClick={() => { void decide(agent, 'accept'); }}
            className="min-h-11 rounded border border-amber-600 px-3 text-amber-300">Accept</button>
          <button type="button" disabled={busy} onClick={() => { void decide(agent, 'decline'); }}
            className="min-h-11 rounded border border-gray-600 px-3">Decline</button>
        </>}
        {agent.bindingStatus === 'accepted' && <button type="button" disabled={busy}
          onClick={() => { void decide(agent, 'revoke'); }}
          className="min-h-11 rounded border border-red-700 px-3 text-red-300">Revoke my binding</button>}
      </div>
    </article>)}
  </SummaryCard>;
}
