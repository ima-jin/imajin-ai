'use client';

import { useActingProjection } from '@/app/jin/acting-projection';
import { AgentKeysPanel } from '@/app/jin/agent-keys-panel';

interface Agents { principalDid: string; cards: { name: string | null; identity: { did: string } }[] }
function acceptsAgents(value: unknown): value is Agents {
  const data = value as Agents | null;
  return !!data && typeof data.principalDid === 'string' && Array.isArray(data.cards);
}

/** Additive to org service keys: no duplicate org custody or grant controls. */
export function AgentKeysSection({ provider }: Readonly<{ provider?: string }>) {
  const { data, error } = useActingProjection('/infer/v1/self?agents=1', 30_000, acceptsAgents);
  if (!data?.cards.length && !error) return null;
  return <section aria-label="Agent keys" className="mb-8 space-y-4">
    <h2 className="text-xl font-semibold">Agent keys</h2>
    {/* This optional projection must not compete with org custody alerts. */}
    {error && <output className="block">Agent list unavailable.</output>}
    {data?.cards.map(card => <div key={`${data.principalDid}:${card.identity.did}`}>
      <h3 className="py-2 font-semibold">{card.name ?? card.identity.did}</h3>
      <AgentKeysPanel agentDid={card.identity.did} provider={provider} />
    </div>)}
  </section>;
}
