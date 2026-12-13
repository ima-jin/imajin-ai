'use client';

import { SummaryCard } from '@imajin/ui';
import { agentNeedsAction } from './summary-attention';

import { AgentIdentityCard, type AgentCards } from './agent-identity-card';
import { useActingProjection } from './acting-projection';

function acceptsAgents(value: unknown): value is AgentCards {
  const body = value as AgentCards | null;
  return !!body && Array.isArray(body.cards) && typeof body.principalDid === 'string';
}

/** Same discovery endpoint as agents; the server authorizes the operator projection. */
export function AgentIdentityPanel() {
  const { data, error, refresh } = useActingProjection('/infer/v1/self?agents=1', 30_000, acceptsAgents);
  if (!data && !error) return null;
  return <SummaryCard title="Agent identity cards" count={data?.cards.length} needsAction={error || !!data?.cards.some(agentNeedsAction)} aria-label="Agent identity cards" className="space-y-4 text-xs [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <button type="button" onClick={refresh} className="min-h-11 px-3 text-amber-300 underline">Refresh identity cards</button>
    </div>
    <p className="text-gray-400">Live kernel checks, refreshed every 30 seconds. Config is not proof of outbound identity.
      Gateway-only connectors and channel bindings are unknown, not absent. Repair links use existing connector and grant controls.</p>
    {error && <p role="alert" className="text-red-300">Identity cards unavailable. Refresh to retry.</p>}
    {data && <p className="text-gray-400">Principal: {data.principalDid}</p>}
    {data?.cards.length === 0 && <p className="text-gray-400">No agents bound to this principal.</p>}
    {data?.cards.map(card => <AgentIdentityCard key={card.identity.did} card={card} />)}
  </SummaryCard>;
}
