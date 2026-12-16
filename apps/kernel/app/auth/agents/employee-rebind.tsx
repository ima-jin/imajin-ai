'use client';

import { useState } from 'react';
import { getActingAsHeaders } from '@imajin/ui/server';

export function EmployeeRebind({ id, version, onChanged }: Readonly<{
  id: string; version: number; onChanged: () => void;
}>) {
  const [employeeDid, setEmployeeDid] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function rebind(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError(false);
    try {
      const response = await fetch(`/auth/api/agents/provision/${encodeURIComponent(id)}/binding`, {
        method: 'POST', credentials: 'include',
        headers: { ...getActingAsHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'rebind', version, employeeDid }),
      });
      if (!response.ok) throw new Error('Rebind refused');
      setEmployeeDid(''); onChanged();
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  return <form onSubmit={rebind} className="space-y-2 text-sm">
    <label htmlFor={`rebind-${id}`} className="block text-gray-400">Rebind to employee DID</label>
    <input id={`rebind-${id}`} value={employeeDid} onChange={event => setEmployeeDid(event.target.value)}
      className="w-full min-h-11 rounded border border-gray-700 bg-black px-3 text-white" />
    <p className="text-xs text-gray-400">Suspends this agent until the new employee accepts on /jin. Requires acting as an org owner or admin.</p>
    <button type="submit" disabled={busy || !employeeDid.startsWith('did:')}
      className="min-h-11 rounded border border-amber-600 px-3 text-amber-300">Rebind employee</button>
    {error && <p role="alert">Unable to rebind. Check membership and org context, then refresh and retry.</p>}
  </form>;
}
