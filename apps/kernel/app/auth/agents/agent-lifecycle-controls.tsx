'use client';

import { useEffect, useState } from 'react';

interface Lifecycle {
  handle: string | null;
  revoked: boolean;
  hardDeleteAllowed: boolean;
  deleteUnavailableReason: string | null;
}

/** Eligibility is advisory only: the mutation rechecks ownership and history atomically. */
export default function AgentLifecycleControls({ did, onChanged }: Readonly<{
  did: string;
  onChanged: () => Promise<void>;
}>) {
  const [state, setState] = useState<Lifecycle | null>(null);
  const [confirm, setConfirm] = useState<'revoke' | 'hard' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const endpoint = `/auth/api/agents/${encodeURIComponent(did)}`;
  useEffect(() => {
    let cancelled = false;
    fetch(endpoint, { credentials: 'include' })
      .then(async response => {
        if (!response.ok) throw new Error('Agent controls unavailable');
        const data: Lifecycle = await response.json();
        if (!cancelled) setState(data);
      })
      .catch(() => { if (!cancelled) setError('Agent controls unavailable. Reload to retry.'); });
    return () => { cancelled = true; };
  }, [endpoint]);

  async function submit() {
    if (!confirm) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${endpoint}${confirm === 'hard' ? '?mode=hard' : ''}`, {
        method: 'DELETE', credentials: 'include',
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Agent operation failed');
      setConfirm(null);
      await onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Agent operation failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 text-xs border-t border-gray-800 pt-3">
      {error && <p role="alert" className="text-red-400">{error}</p>}
      {state?.revoked && <p className="text-gray-400">Revoked — handle released. DID and history retained.</p>}
      {state?.deleteUnavailableReason && <p className="text-gray-400">{state.deleteUnavailableReason}</p>}
      {confirm ? (
        <div className="space-y-2">
          <p className="text-red-400">
            {confirm === 'hard'
              ? 'Permanently delete this never-used agent? This cannot be undone.'
              : 'Revoke this agent and release its handle? Its DID and signed history will be retained.'}
          </p>
          <button type="button" disabled={busy} onClick={submit}
            className="px-3 py-1 bg-red-800 text-white rounded disabled:opacity-50">
            {busy ? 'Working…' : 'Confirm'}
          </button>{' '}
          <button type="button" disabled={busy} onClick={() => setConfirm(null)}
            className="px-3 py-1 border border-gray-700 text-gray-300 rounded">Cancel</button>
        </div>
      ) : (
        <div className="flex gap-2">
          {state && !state.revoked && <button type="button" onClick={() => setConfirm('revoke')}
            className="px-3 py-1 border border-red-800 text-red-400 rounded">Revoke agent</button>}
          {state?.hardDeleteAllowed && <button type="button" onClick={() => setConfirm('hard')}
            className="px-3 py-1 border border-red-800 text-red-400 rounded">Delete permanently</button>}
        </div>
      )}
    </div>
  );
}
