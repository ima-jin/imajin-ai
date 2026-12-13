'use client';

import { useState } from 'react';
import { getActingAsHeaders } from '@imajin/ui/server';
import { BoxClaimControl, type BoxClaimTransport } from './box-claim-control';
import type { BoxCardView, BoxRow } from '@/src/lib/cards/owner-box';

export function BoxProvisioningCard({ card, claimTransport, request = fetch }: Readonly<{
  card: BoxCardView; claimTransport?: BoxClaimTransport; request?: typeof fetch;
}>) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function redeploy() {
    setBusy(true); setNotice('');
    try {
      const response = await request(`/auth/api/agents/instances/${encodeURIComponent(card.instance.instanceId)}/install`, {
        method: 'POST', credentials: 'include', cache: 'no-store',
        headers: { ...getActingAsHeaders(), 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!response.ok) throw new Error('refused');
      setNotice('Install requested. Waiting for signed box observations.');
      globalThis.dispatchEvent(new Event('imajin:box-changed'));
    } catch {
      setNotice('Install request unavailable or refused. Check your current owner/admin identity and retry.');
    } finally { setBusy(false); }
  }
  function fix(row: BoxRow) {
    if (!row.fix || row.status === 'Ready') return null;
    if (row.fix.href) return <a href={row.fix.href} className="inline-block min-h-11 py-3 text-amber-300 underline"
      rel="noreferrer">Open control</a>;
    if (row.fix.action === 'instance.redeploy') return <button type="button"
      disabled={busy || card.claim !== 'claimed'} onClick={() => { void redeploy(); }}
      className="min-h-11 rounded border border-amber-700 px-3 text-amber-300 disabled:opacity-40">
      {busy ? 'Requesting…' : 'Request install / redeploy'}
    </button>;
    return <p className="text-gray-400">Pending — no action available here.</p>;
  }
  return <article aria-label={`Provision ${card.instance.name}`} className="space-y-3 rounded border border-gray-700 p-4 [overflow-wrap:anywhere]">
    <h3 className="text-base font-semibold">{card.instance.name}</h3>
    <p className="text-gray-400">Owner: {card.instance.ownerDid}</p>
    <p className="text-gray-400">Instance: {card.instance.instanceId} · Agent: {card.instance.agentDid}</p>
    <ul className="space-y-3">{card.rows.map(row => <li key={row.id} data-requirement={row.id}
      className="rounded border border-gray-800 p-3">
      <h4 className="font-semibold">{row.label} <span className={row.status === 'Ready' ? 'text-green-300' : 'text-amber-300'}>· {row.status}</span></h4>
      {row.detail && <p className="text-gray-400">{row.detail}</p>}
      {row.fix && <p className="text-gray-400">Who: {row.fix.who === 'owner' ? card.instance.ownerDid : row.fix.who}</p>}
      {fix(row)}
    </li>)}</ul>
    {!card.rows.some(row => row.id.startsWith('template:')) && <p className="text-gray-400">
      Waiting for a signed template declaration for this install run. No template readiness is assumed.
    </p>}
    {card.claim === 'unclaimed' && <div id={`box-claim-${encodeURIComponent(card.instance.instanceId)}`}>
      <BoxClaimControl agentDid={card.instance.agentDid} transport={claimTransport} />
    </div>}
    {notice && <output className="block">{notice}</output>}
  </article>;
}
