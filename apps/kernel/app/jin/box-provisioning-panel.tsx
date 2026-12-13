'use client';

import { useEffect, useState } from 'react';
import { SummaryCard } from '@imajin/ui';
import { getActingAsHeaders } from '@imajin/ui/server';
import { BoxProvisioningCard } from './box-provisioning-card';
import type { BoxCardView } from '@/src/lib/cards/owner-box';

export function BoxProvisioningPanel() {
  const [data, setData] = useState<{ principalDid: string; cards: BoxCardView[] } | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let controller: AbortController | undefined;
    const load = async (clear = false) => {
      controller?.abort();
      const current = new AbortController(); controller = current;
      if (clear) { setData(null); setError(false); }
      try {
        const response = await fetch('/auth/api/agents/instances/cards', {
          credentials: 'include', cache: 'no-store', headers: getActingAsHeaders(),
          signal: AbortSignal.any([current.signal, AbortSignal.timeout(8000)]),
        });
        if (current.signal.aborted) return;
        if (response.status === 401 || response.status === 403) { setData(null); setError(false); return; }
        if (!response.ok) throw new Error('unavailable');
        const body = await response.json();
        if (typeof body.principalDid !== 'string' || !Array.isArray(body.cards)) throw new Error('invalid');
        if (!current.signal.aborted) { setData(body); setError(false); }
      } catch {
        if (!current.signal.aborted) { setData(null); setError(true); }
      }
    };
    const identity = () => { void load(true); };
    const refresh = () => { void load(); };
    const storage = (event: StorageEvent) => { if (event.key === null || event.key === 'imajin:acting-as') identity(); };
    void load(true);
    const timer = setInterval(refresh, 10_000);
    globalThis.addEventListener('imajin:acting-as-changed', identity);
    globalThis.addEventListener('imajin:session-changed', identity);
    globalThis.addEventListener('imajin:box-changed', refresh);
    globalThis.addEventListener('storage', storage);
    globalThis.addEventListener('focus', refresh);
    return () => {
      controller?.abort(); clearInterval(timer);
      globalThis.removeEventListener('imajin:acting-as-changed', identity);
      globalThis.removeEventListener('imajin:session-changed', identity);
      globalThis.removeEventListener('imajin:box-changed', refresh);
      globalThis.removeEventListener('storage', storage);
      globalThis.removeEventListener('focus', refresh);
    };
  }, [revision]);
  if (!data && !error) return null;
  return <SummaryCard title="Owner-box provisioning" aria-label="Owner-box provisioning" count={data?.cards.length}
    needsAction={error || data?.cards.some(card => card.rows.some(row => row.status === 'Pending'))} className="space-y-4 text-xs">
    <p className="text-gray-400">Live signed observations, refreshed every 10 seconds. Pending is not ready; installation is not plugin health.</p>
    <button type="button" onClick={() => setRevision(value => value + 1)} className="min-h-11 px-3 text-amber-300 underline">Refresh box cards</button>
    {error && <p role="alert">Box cards unavailable. Refresh to retry; no readiness is assumed.</p>}
    {data?.cards.length === 0 && <p>No owner-box OpenClaw instances for this acting identity.</p>}
    {data?.cards.map(card => <BoxProvisioningCard key={`${data.principalDid}:${card.instance.instanceId}`} card={card} />)}
  </SummaryCard>;
}
