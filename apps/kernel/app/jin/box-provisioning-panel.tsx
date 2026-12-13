'use client';

import { SummaryCard } from '@imajin/ui';
import { BoxProvisioningCard } from './box-provisioning-card';
import { useActingProjection } from './acting-projection';
import type { BoxCardView } from '@/src/lib/cards/owner-box';

interface BoxCards { principalDid: string; cards: BoxCardView[] }
function acceptsBoxes(value: unknown): value is BoxCards {
  const body = value as BoxCards | null;
  return !!body && typeof body.principalDid === 'string' && Array.isArray(body.cards);
}

export function BoxProvisioningPanel() {
  const { data, error, refresh } = useActingProjection(
    '/auth/api/agents/instances/cards', 10_000, acceptsBoxes, 'imajin:box-changed', 8000);
  if (!data && !error) return null;
  return <SummaryCard title="Owner-box provisioning" aria-label="Owner-box provisioning" count={data?.cards.length}
    needsAction={error || data?.cards.some(card => card.rows.some(row => row.status === 'Pending'))} className="space-y-4 text-xs">
    <p className="text-gray-400">Live signed observations, refreshed every 10 seconds. Pending is not ready; installation is not plugin health.</p>
    <button type="button" onClick={refresh} className="min-h-11 px-3 text-amber-300 underline">Refresh box cards</button>
    {error && <p role="alert">Box cards unavailable. Refresh to retry; no readiness is assumed.</p>}
    {data?.cards.length === 0 && <p>No owner-box OpenClaw instances for this acting identity.</p>}
    {data?.cards.map(card => <BoxProvisioningCard key={`${data.principalDid}:${card.instance.instanceId}`} card={card} />)}
  </SummaryCard>;
}
