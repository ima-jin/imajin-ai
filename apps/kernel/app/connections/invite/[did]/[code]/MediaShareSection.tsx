'use client';

import { useState } from 'react';

export function MediaShareSection({ code, loginUrl }: Readonly<{ code: string; loginUrl: string }>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function continueToAsset() {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/connections/api/invites/${encodeURIComponent(code)}/accept`, {
        method: 'POST', credentials: 'include',
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error || 'Unable to open this share');
        return;
      }
      globalThis.location.href = data.redirectUrl;
    } catch {
      setError('Network error — please try again');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-3">
      {error && <p role="alert" className="text-red-400 text-sm">{error}</p>}
      <button type="button" onClick={continueToAsset} disabled={busy}
        className="w-full px-6 py-3 bg-amber-500 hover:bg-amber-600 disabled:bg-amber-500/50 text-black font-semibold rounded-lg">
        {busy ? 'Continuing…' : 'Open shared asset'}
      </button>
      <a href={loginUrl} className="block text-gray-300 text-sm">Already have an account? Login</a>
      <p className="text-gray-400 text-sm">Verify your email to claim this delivery. Priced assets require settlement before playback.</p>
    </div>
  );
}
