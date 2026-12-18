'use client';

import { createContext, useContext, useEffect, useState } from 'react';
import { slotGrantHref, type SlotGrantReference } from '@/src/lib/kernel/slot-grant-reference';

export const SlotConfirmationContext = createContext<(message: string) => Promise<boolean>>(
  message => Promise.resolve(window.confirm(message)),
);
export const useSlotConfirmation = () => useContext(SlotConfirmationContext);

export async function readSlotGrants(provider: string, ownerDid: string | null, actingDid?: string): Promise<SlotGrantReference[]> {
  if (!ownerDid) throw new Error('Grant owner unavailable.');
  const response = await fetch(`/auth/api/grants/slot-references?provider=${encodeURIComponent(provider)}`, {
    credentials: 'include', cache: 'no-store', ...(actingDid ? { headers: { 'X-Acting-As': actingDid } } : {}),
  });
  if (!response.ok) throw new Error('Could not load grants. Try again before disconnecting or removing this connection.');
  const data = await response.json();
  if (data.ownerDid !== ownerDid || !Array.isArray(data.grants)) throw new Error('Grant owner mismatch or references unavailable.');
  return data.grants;
}

export function grantDependencyWarning(grants: SlotGrantReference[], slot: string): string {
  const pinned = grants.filter(grant => grant.slots.includes(slot));
  if (!pinned.length) return '';
  return `\n\nThese live grants use this connection and their next calls may fail:\n${pinned.map(grant =>
    `- ${grant.agentName} (${grant.agentDid}) — ${grant.grantId}`,
  ).join('\n')}`;
}

export function SlotGrants({ provider, ownerDid, actingDid, slot }: Readonly<{
  provider: string; ownerDid: string | null; actingDid?: string; slot: string;
}>) {
  const [grants, setGrants] = useState<SlotGrantReference[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setGrants(null); setError('');
    void readSlotGrants(provider, ownerDid, actingDid).then(rows => {
      if (active) setGrants(rows.filter(grant => grant.slots.includes(slot)));
    }).catch(() => { if (active) setError('Live grants unavailable. Removal and disconnect require a fresh grant check.'); });
    return () => { active = false; };
  }, [provider, ownerDid, actingDid, slot]);
  return <section aria-label={`Live grants for ${slot}`} className="space-y-2 rounded-lg border border-white/10 p-3 text-sm text-gray-300">
    <h3 className="font-medium text-white">Used by live grants</h3>
    {error && <p className="text-amber-300">{error}</p>}
    {!error && grants === null && <p>Loading grants…</p>}
    {grants?.length === 0 && <p>No live grants use this slot.</p>}
    {grants && grants.length > 0 && <ul className="space-y-3">{grants.map(grant => <li key={grant.grantId} className="break-all space-y-1">
      <p className="font-medium">{grant.agentName}</p>
      <p className="font-mono text-xs">{grant.agentDid}</p>
      <a href={slotGrantHref(grant.grantId)} className="text-amber-300 underline">Grant {grant.grantId}</a>
      <p>Capabilities: {grant.capabilities.join(', ') || 'None active'}</p>
      <p>Expires: <time dateTime={grant.expiresAt}>{new Date(grant.expiresAt).toLocaleString()}</time></p>
      <p>Audience: {grant.audience.type === 'all' ? 'all' : grant.audience.values.join(', ')}</p>
    </li>)}</ul>}
  </section>;
}
