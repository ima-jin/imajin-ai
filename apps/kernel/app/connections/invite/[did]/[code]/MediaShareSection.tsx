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
        headers: { 'x-media-open-disclosure': 'v1' },
      });
      const data = await response.json();
      if (response.status === 401 && data.redirectUrl) {
        globalThis.location.href = data.redirectUrl;
        return;
      }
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
      <p className="text-gray-400 text-sm">Sign in or sign up to open this delivery. New here? Verify your email, then create your keypair and profile. Priced assets require settlement before playback.</p>
      <p className="text-gray-400 text-sm">The sender will see when you open this.</p>
    </div>
  );
}
