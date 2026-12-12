'use client';

import { useEffect, useState } from 'react';
import type { ProfileSshKey } from '@/src/lib/profile/ssh-keys';

export type SshKeyTransport = typeof fetch;
const defaultTransport: SshKeyTransport = (...args) => fetch(...args);

/** Public material only; no identity key reader, localStorage, or credential persistence. */
export function SshPublicKeys({ did, personalDid, transport = defaultTransport }: Readonly<{
  did: string; personalDid: string | null; transport?: SshKeyTransport;
}>) {
  const [keys, setKeys] = useState<ProfileSshKey[]>([]);
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [ready, setReady] = useState(false);
  const endpoint = `/profile/api/profile/${encodeURIComponent(did)}/ssh-keys`;
  const actingDid = did === personalDid ? null : did;
  const headers = { 'Content-Type': 'application/json', ...(actingDid ? { 'X-Acting-As': actingDid } : {}) };

  useEffect(() => {
    let cancelled = false;
    setKeys([]); setInput(''); setError(''); setBusy(true); setReady(false);
    transport(endpoint, { credentials: 'include', cache: 'no-store', headers: actingDid ? { 'X-Acting-As': actingDid } : {} })
      .then(async response => {
        if (!response.ok) throw new Error('SSH public keys are available only to this profile’s owner.');
        const body = await response.json();
        if (!cancelled) { setKeys(body.keys); setReady(true); }
      })
      .catch(() => { if (!cancelled) setError('Unable to load SSH public keys. Only the profile owner can manage them.'); })
      .finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [did, actingDid, endpoint, transport]);

  async function change(method: 'POST' | 'DELETE', body: Record<string, string>) {
    setBusy(true); setError('');
    try {
      const response = await transport(endpoint, { method, credentials: 'include', headers, body: JSON.stringify(body) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'SSH key update refused');
      setKeys(result.keys); setInput('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to update SSH keys');
    } finally { setBusy(false); }
  }

  function add() {
    if (/private[\s_-]*key/i.test(input) || /[\r\n\0]/.test(input.trim())
      || !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}(?: .*)?$/.test(input.trim())) {
      setInput('');
      setError('Paste one OpenSSH public key, never a private key.'); return;
    }
    void change('POST', { publicKey: input.trim() });
  }

  return <section aria-label="SSH public keys" className="mt-6 space-y-3 border-t border-gray-800 pt-4">
    <h2 className="text-lg font-semibold text-white">SSH public keys</h2>
    <p className="text-sm text-gray-400">Add public keys for your owner boxes. Ed25519, ECDSA, or RSA ≥ 3072 bits.
      Changes apply on the next redeploy. Never paste a private key.</p>
    <p className="break-all text-xs text-gray-500">Profile: {did}</p>
    {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    {busy && <p role="status" className="text-sm text-gray-400">Loading or updating SSH public keys…</p>}
    {ready && keys.length === 0 && <p className="text-sm text-gray-400">No SSH public keys added.</p>}
    <ul className="space-y-2">{keys.map(key => <li key={key.fingerprint} className="rounded border border-gray-700 p-3">
      <p className="text-sm text-gray-300">{key.algorithm}</p>
      <code className="block break-all text-xs text-gray-400">{key.fingerprint}</code>
      <button type="button" disabled={busy} onClick={() => void change('DELETE', { fingerprint: key.fingerprint })}
        aria-label={`Remove ${key.fingerprint}`} className="mt-2 min-h-11 text-sm text-red-400 disabled:opacity-50">Remove key</button>
    </li>)}</ul>
    <label htmlFor="ssh-public-key" className="block text-sm text-gray-300">New SSH public key</label>
    <textarea id="ssh-public-key" rows={3} maxLength={8192} value={input} disabled={busy || !ready}
      autoComplete="off" spellCheck={false} onChange={event => setInput(event.target.value)}
      placeholder="ssh-ed25519 AAAA…"
      className="w-full rounded-lg border border-gray-700 bg-black p-3 font-mono text-xs text-white" />
    <button type="button" disabled={busy || !ready || !input.trim()} onClick={add}
      className="min-h-11 rounded-lg bg-[#F59E0B] px-4 py-2 text-sm font-medium text-black disabled:opacity-50">Add public key</button>
  </section>;
}
