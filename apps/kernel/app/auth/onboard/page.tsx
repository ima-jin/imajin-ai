'use client';

import { useState, useEffect, useCallback, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { buildPublicUrl, APP_DISPLAY_NAME } from '@imajin/config';
import * as ed from '@noble/ed25519';
import { formatOnboardError } from '@/src/lib/auth/onboard-error';

// Bytes → hex
function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

interface ScopeProfile {
  name?: string;
  handle?: string;
  avatarUrl?: string;
  scope?: string;
}

interface SessionInfo {
  did: string;
  handle?: string;
  name?: string;
}

type Flow = 'choose' | 'email' | 'email-sent' | 'keypair-confirm' | 'keypair-loading' | 'join' | 'join-loading' | 'join-done';

function OnboardContent() {
  const params = useSearchParams();
  const scope = params.get('scope') || '';
  const redirect = params.get('redirect') || params.get('redirectUrl') || '';
  // #1834 Phase 2: the connections-invite code, when this onboard visit
  // came from a scoped invite. Threaded through to POST /api/onboard so
  // /api/onboard/verify can resolve invite context (scopeDid,
  // pendingAttestationId) server-side by code once email verification
  // closes the Phase-1 claim ratchet.
  const inviteCode = params.get('invite') || '';
  // Email-addressed deliveries must claim the existing stub, not mint a new keypair DID.
  const emailOnly = params.get('emailOnly') === 'true';
  const mediaShare = params.get('mediaShare') === 'true';

  const [flow, setFlow] = useState<Flow>(emailOnly || mediaShare ? 'email' : 'choose');
  const [scopeProfile, setScopeProfile] = useState<ScopeProfile | null>(null);
  const [scopeLoading, setScopeLoading] = useState(!!scope);
  const [sessionInfo, setSessionInfo] = useState<SessionInfo | null>(null);
  const [sessionChecked, setSessionChecked] = useState(false);

  // Email flow
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [emailError, setEmailError] = useState('');
  const [emailLoading, setEmailLoading] = useState(false);
  const [expiresInSeconds, setExpiresInSeconds] = useState(15 * 60);

  // Keypair flow
  const [keypair, setKeypair] = useState<{ privateKey: string; publicKey: string } | null>(null);
  const [keypairAck, setKeypairAck] = useState(false);
  const [keypairError, setKeypairError] = useState('');

  // Join flow
  const [joinError, setJoinError] = useState('');

  // S9379: an imperative focus-on-mount ref instead of the declarative
  // `autoFocus` JSX attribute — same one-time focus behavior, no new SonarCloud
  // finding. Stable across renders so it only fires when the input mounts.
  const emailAutoFocusRef = useCallback((el: HTMLInputElement | null) => el?.focus(), []);

  // Check session
  useEffect(() => {
    fetch('/auth/api/session', { credentials: 'include' })
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (data?.did) {
          setSessionInfo({ did: data.did, handle: data.handle, name: data.name });
          if (scope) setFlow('join');
        }
      })
      .catch(() => {})
      .finally(() => setSessionChecked(true));
  }, [scope]);

  useEffect(() => {
    if (!scope) return;
    const profileUrl = buildPublicUrl('profile');
    fetch(`${profileUrl}/api/profile/${encodeURIComponent(scope)}`)
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (data) setScopeProfile(data);
      })
      .catch(() => {})
      .finally(() => setScopeLoading(false));
  }, [scope]);

  const scopeName = scopeProfile?.name || scopeProfile?.handle || (scope ? scope.slice(0, 20) : null);

  // Default redirect: community profile page when joining via scope link
  const effectiveRedirect = redirect || (() => {
    if (scopeProfile?.handle) return `${buildPublicUrl('profile')}/${scopeProfile.handle}`;
    if (scope) return `${buildPublicUrl('profile')}/${encodeURIComponent(scope)}`;
    return '';
  })();

  // ── Email flow ──────────────────────────────────────────────────────────

  async function handleEmailSubmit(e: React.FormEvent) {
    e.preventDefault();
    setEmailError('');
    if (!email.includes('@')) {
      setEmailError('Please enter a valid email address.');
      return;
    }
    setEmailLoading(true);
    try {
      const res = await fetch('/auth/api/onboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          name: name.trim() || undefined,
          scopeDid: scope || undefined,
          redirectUrl: mediaShare
            ? `${globalThis.location.origin}/auth/register?invite=${encodeURIComponent(inviteCode)}&redirect=${encodeURIComponent(effectiveRedirect)}`
            : effectiveRedirect || undefined,
          context: scopeName ? `Join ${scopeName}` : undefined,
          inviteCode: inviteCode || undefined,
        }),
      });
      if (res.ok) {
        const body = await res.json();
        setExpiresInSeconds(body.expiresInSeconds ?? 15 * 60);
        setFlow('email-sent');
      } else {
        const body = await res.json().catch(() => ({}));
        setEmailError(formatOnboardError(body, res));
      }
    } catch {
      setEmailError('Network error. Please try again.');
    } finally {
      setEmailLoading(false);
    }
  }

  // ── Keypair flow ────────────────────────────────────────────────────────

  async function handleGenerateKeypair() {
    setFlow('keypair-confirm');
    setKeypairAck(false);
    const privateKeyBytes = ed.utils.randomSecretKey();
    const publicKeyBytes = await ed.getPublicKeyAsync(privateKeyBytes);
    setKeypair({
      privateKey: bytesToHex(privateKeyBytes),
      publicKey: bytesToHex(publicKeyBytes),
    });
  }

  function downloadKeypair() {
    if (!keypair) return;
    const data = JSON.stringify({
      publicKey: keypair.publicKey,
      privateKey: keypair.privateKey,
      note: 'Keep this file safe. Your private key cannot be recovered if lost.',
      createdAt: new Date().toISOString(),
    }, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'imajin-identity.json';
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleKeypairContinue() {
    if (!keypair || !keypairAck) return;
    setFlow('keypair-loading');
    setKeypairError('');
    try {
      const res = await fetch('/auth/api/onboard/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          publicKey: keypair.publicKey,
          name: name.trim() || undefined,
          scopeDid: scope || undefined,
          redirectUrl: effectiveRedirect || undefined,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        globalThis.location.href = data.redirectUrl || effectiveRedirect || '/';
      } else {
        const body = await res.json().catch(() => ({}));
        setKeypairError(formatOnboardError(body, res));
        setFlow('keypair-confirm');
      }
    } catch {
      setKeypairError('Network error. Please try again.');
      setFlow('keypair-confirm');
    }
  }

  // ── Join flow (already authenticated) ───────────────────────────────────

  async function handleJoin() {
    setFlow('join-loading');
    setJoinError('');
    try {
      const res = await fetch('/auth/api/onboard/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ scopeDid: scope }),
      });
      const data = await res.json();
      if (!res.ok) {
        setJoinError(formatOnboardError(data, res));
        setFlow('join');
        return;
      }
      setFlow('join-done');
      // Auto-redirect after short delay so user sees confirmation
      setTimeout(() => {
        globalThis.location.href = effectiveRedirect || '/';
      }, 2000);
    } catch {
      setJoinError('Network error. Please try again.');
      setFlow('join');
    }
  }

  // ── Render ──────────────────────────────────────────────────────────────

  // Build a next URL that returns to this onboard page (with scope) after login
  const onboardQuery = (() => {
    const redirectParam = redirect ? `&redirect=${encodeURIComponent(redirect)}` : '';
    if (scope) return `?scope=${encodeURIComponent(scope)}${redirectParam}`;
    if (redirect) return `?redirect=${encodeURIComponent(redirect)}`;
    return '';
  })();
  const onboardPath = `/auth/onboard${onboardQuery}`;
  const loginNext = redirect || scope ? onboardPath : '';
  const loginQuery = loginNext ? `?next=${encodeURIComponent(loginNext)}` : '';
  const loginUrl = `/auth/login${loginQuery}`;

  return (
    <div className="min-h-screen bg-[#0a0a0a] flex items-center justify-center p-4">
      <div className="w-full max-w-sm space-y-6">

        {/* Scope header */}
        <div className="text-center space-y-3">
          {(() => {
            if (scopeLoading) return <div className="w-16 h-16 rounded-full bg-gray-800 mx-auto animate-pulse" />;
            if (scopeProfile?.avatarUrl) return <img src={scopeProfile.avatarUrl} alt="" className="w-16 h-16 rounded-full mx-auto object-cover border border-gray-700" />;
            const scopeIcon: Record<string, string> = { business: '🏢', family: '👨‍👩‍👦' };
            return (
              <div className="w-16 h-16 rounded-full bg-gray-800 mx-auto flex items-center justify-center text-2xl">
                {scopeIcon[scopeProfile?.scope ?? ''] ?? '🏛️'}
              </div>
            );
          })()}
          <div>
            <h1 className="text-xl font-bold text-white">
              {scopeName ? `Join ${scopeName}` : 'Get started'}
            </h1>
            {scopeProfile?.scope && (
              <span className="inline-block mt-1 px-2 py-0.5 text-xs rounded-full border border-gray-700 text-gray-400 capitalize">
                {scopeProfile.scope}
              </span>
            )}
          </div>
        </div>

        {/* Flows */}
        {!sessionChecked && scope && (
          <div className="text-center py-6">
            <div className="text-gray-600 text-sm">Loading…</div>
          </div>
        )}

        {flow === 'join' && sessionInfo && (
          <div className="space-y-3">
            <div className="bg-gray-900 border border-gray-800 rounded-2xl p-5 text-center space-y-2">
              <p className="text-sm text-gray-400">
                Signed in as <span className="text-white font-medium">{sessionInfo.name || sessionInfo.handle || sessionInfo.did.slice(0, 20)}</span>
              </p>
            </div>
            {joinError && <p className="text-red-400 text-sm text-center">{joinError}</p>}
            <button type="button"
              onClick={handleJoin}
              className="w-full py-3 bg-amber-500 hover:bg-amber-400 rounded-xl text-gray-950 font-semibold transition"
            >
              Join {scopeName || 'this group'}
            </button>
            <button type="button"
              onClick={() => setFlow('choose')}
              className="w-full py-2 text-sm text-gray-500 hover:text-gray-300 transition"
            >
              Use a different account
            </button>
          </div>
        )}

        {flow === 'join-loading' && (
          <div className="text-center space-y-3 py-6">
            <div className="text-3xl animate-pulse">🤝</div>
            <p className="text-gray-400 text-sm">Joining…</p>
          </div>
        )}

        {flow === 'join-done' && (
          <div className="text-center space-y-4 bg-gray-900 border border-gray-800 rounded-2xl p-6">
            <div className="text-4xl">✅</div>
            <h2 className="text-white font-semibold">You&apos;re in!</h2>
            <p className="text-gray-400 text-sm">
              You&apos;ve joined {scopeName || 'this group'}.
            </p>
            <a
              href={effectiveRedirect || '/'}
              className="inline-block px-6 py-2.5 bg-amber-500 hover:bg-amber-400 rounded-xl text-gray-950 font-semibold transition no-underline"
            >
              Continue
            </a>
          </div>
        )}

        {flow === 'choose' && sessionChecked && (
          <div className="space-y-3">
            <button type="button"
              onClick={() => setFlow('email')}
              className="w-full flex items-center gap-3 px-4 py-3 bg-gray-900 hover:bg-gray-800 border border-gray-700 hover:border-gray-600 rounded-xl text-white transition text-left"
            >
              <span className="text-lg">📧</span>
              <span className="font-medium">Continue with email</span>
            </button>
            {!emailOnly && !mediaShare && <button type="button"
              onClick={handleGenerateKeypair}
              className="w-full flex items-center gap-3 px-4 py-3 bg-amber-500 hover:bg-amber-400 rounded-xl text-gray-950 transition text-left font-semibold"
            >
              <span className="text-lg">🔑</span>
              <span>Create identity</span>
            </button>}
            <a
              href={loginUrl}
              className="w-full flex items-center justify-center px-4 py-3 bg-transparent border border-gray-800 hover:border-gray-600 rounded-xl text-gray-400 hover:text-gray-200 transition text-sm no-underline"
            >
              Already have an account? Log in
            </a>
          </div>
        )}

        {flow === 'email' && (
          <form onSubmit={handleEmailSubmit} className="space-y-3">
            {mediaShare && <p className="text-gray-400 text-sm">Sign up to open your shared asset. First verify your email; next, create your keypair and profile.</p>}
            {mediaShare && <a href={`/auth/login?next=${encodeURIComponent(redirect)}`} className="block text-amber-400 text-sm">Already have an account? Sign in</a>}
            <input
              type="text"
              placeholder="Your name (optional)"
              value={name}
              onChange={e => setName(e.target.value)}
              className="w-full px-4 py-3 bg-gray-900 border border-gray-700 focus:border-amber-500 rounded-xl text-white placeholder-gray-600 outline-none transition"
            />
            <input
              type="email"
              placeholder="Email address"
              value={email}
              onChange={e => setEmail(e.target.value)}
              required
              ref={emailAutoFocusRef}
              className="w-full px-4 py-3 bg-gray-900 border border-gray-700 focus:border-amber-500 rounded-xl text-white placeholder-gray-600 outline-none transition"
            />
            {emailError && <p role="alert" className="text-red-400 text-sm">{emailError}</p>}
            <button
              type="submit"
              disabled={emailLoading}
              className="w-full py-3 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 rounded-xl text-gray-950 font-semibold transition"
            >
              {emailLoading ? 'Sending…' : 'Send verification email'}
            </button>
            <button
              type="button"
              onClick={() => setFlow('choose')}
              className="w-full py-2 text-sm text-gray-500 hover:text-gray-300 transition"
            >
              ← Back
            </button>
          </form>
        )}

        {flow === 'email-sent' && (
          <div className="text-center space-y-4 bg-gray-900 border border-gray-800 rounded-2xl p-6">
            <div className="text-4xl">📬</div>
            <h2 className="text-white font-semibold">Check your email</h2>
            <p className="text-gray-400 text-sm">
              We sent a verification link to <strong className="text-white">{email}</strong>.
              Click it to continue.
            </p>
            <p className="text-gray-600 text-xs">Link expires in {expiresInSeconds === 86400 ? '24 hours' : '15 minutes'}.</p>
          </div>
        )}

        {flow === 'keypair-confirm' && keypair && (
          <div className="space-y-4">
            <div className="bg-gray-900 border border-amber-600/40 rounded-2xl p-5 space-y-4">
              <div className="flex items-start gap-3">
                <span className="text-xl mt-0.5">⚠️</span>
                <div>
                  <p className="text-white font-semibold text-sm">Save your recovery key</p>
                  <p className="text-gray-400 text-sm mt-1">
                    This is your only way to recover your identity. If you lose it, your account cannot be recovered.
                  </p>
                </div>
              </div>
              <button type="button"
                onClick={downloadKeypair}
                className="w-full flex items-center justify-center gap-2 py-2.5 border border-gray-700 hover:border-amber-500 rounded-xl text-gray-300 hover:text-amber-400 transition text-sm"
              >
                ⬇ Download imajin-identity.json
              </button>
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={keypairAck}
                  onChange={e => setKeypairAck(e.target.checked)}
                  className="mt-1 accent-amber-500"
                />
                <span className="text-gray-400 text-sm">I have saved my recovery key and understand it cannot be recovered if lost.</span>
              </label>
            </div>
            {keypairError && <p className="text-red-400 text-sm">{keypairError}</p>}
            <button type="button"
              onClick={handleKeypairContinue}
              disabled={!keypairAck}
              className="w-full py-3 bg-amber-500 hover:bg-amber-400 disabled:opacity-40 rounded-xl text-gray-950 font-semibold transition"
            >
              Continue →
            </button>
            <button
              type="button"
              onClick={() => setFlow('choose')}
              className="w-full py-2 text-sm text-gray-500 hover:text-gray-300 transition"
            >
              ← Back
            </button>
          </div>
        )}

        {flow === 'keypair-loading' && (
          <div className="text-center space-y-3 py-6">
            <div className="text-3xl animate-pulse">🔑</div>
            <p className="text-gray-400 text-sm">Creating your identity…</p>
          </div>
        )}

        {/* Footer */}
        <p className="text-center text-xs text-gray-600">Powered by {APP_DISPLAY_NAME}</p>
      </div>
    </div>
  );
}

export default function OnboardPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-[#0a0a0a] flex items-center justify-center">
        <div className="text-gray-600 text-sm">Loading…</div>
      </div>
    }>
      <OnboardContent />
    </Suspense>
  );
}
