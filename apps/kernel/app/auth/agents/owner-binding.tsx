'use client';

import { useState } from 'react';
import { crypto } from '@imajin/auth';
import { getActingAsHeaders } from '@imajin/ui/server';
import { ownerBindingContent, type OwnerBindingIntent } from '@/src/lib/auth/agent-owner-binding-contract';
import { countersignedMessage } from '@/src/lib/notify/operator-countersign-fields';

export default function OwnerBinding({ ownerDid }: Readonly<{ ownerDid: string }>) {
  const [agentDid, setAgentDid] = useState('');
  const [harness, setHarness] = useState<OwnerBindingIntent['harness']>('openclaw');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);

  async function submit(action: OwnerBindingIntent['action']) {
    setBusy(true); setNotice(''); setFailed(false);
    try {
      const stored = localStorage.getItem('imajin_keypair');
      if (!stored) throw new Error('Sign in with your owner signing key to bind this DID.');
      const keys = JSON.parse(stored);
      const intent = { action, agentDid, ownerDid, harness };
      const decidedAt = new Date().toISOString();
      const contentHash = ownerBindingContent(intent);
      const operatorSignature = { keyId: keys.publicKey, alg: 'ed25519',
        sig: crypto.signSync(countersignedMessage({ contentHash, decision: 'approve', decidedAt }), keys.privateKey) };
      const response = await fetch('/auth/api/agents/owner-binding', {
        method: 'POST', credentials: 'include',
        headers: { ...getActingAsHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, agentDid, harness, decidedAt, operatorSignature }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Owner binding refused.');
      setNotice(action === 'bind' ? 'Owner binding recorded. DID and keypair unchanged.' : 'Owner binding revoked. History retained; this DID cannot be rebound.');
    } catch (error) {
      setFailed(true);
      setNotice(error instanceof Error ? error.message : 'Owner binding unavailable.');
    } finally { setBusy(false); }
  }

  return <section aria-label="Bind existing agent owner" className="rounded-xl border border-gray-800 p-4 space-y-3 text-gray-400">
    <h2 className="text-lg font-semibold text-white">Bind an existing agent or presence DID</h2>
    <p className="text-sm break-all">Owner: {ownerDid}</p>
    <p className="text-sm">Requires your existing owner membership and signing key, not a grant or actAs setting.
      Records ownership only; no agent, key or runtime is created. Any prior binding prevents rebinding, even after revocation.</p>
    <label htmlFor="owner-binding-did" className="block text-sm">Agent or presence DID</label>
    <input id="owner-binding-did" value={agentDid} onChange={event => setAgentDid(event.target.value.trim())} disabled={busy}
      className="w-full min-w-0 rounded border border-gray-700 bg-black p-2 text-white" />
    <label htmlFor="owner-binding-harness" className="block text-sm">Existing harness</label>
    <select id="owner-binding-harness" value={harness} disabled={busy} style={{ colorScheme: 'dark' }}
      onChange={event => setHarness(event.target.value as OwnerBindingIntent['harness'])}
      className="min-h-11 rounded border border-gray-700 bg-black px-2 text-white">
      <option value="openclaw">OpenClaw</option><option value="nanoclaw">NanoClaw</option>
    </select>
    <div className="flex flex-wrap gap-3">
      <button type="button" onClick={() => void submit('bind')} disabled={busy || !/^did:imajin:[A-Za-z0-9_-]{1,128}$/.test(agentDid)}
        className="min-h-11 rounded bg-amber-500 px-3 text-black disabled:opacity-40">Sign & bind owner</button>
      <button type="button" onClick={() => void submit('revoke')} disabled={busy || !/^did:imajin:[A-Za-z0-9_-]{1,128}$/.test(agentDid)}
        className="min-h-11 rounded border border-red-800 px-3 text-red-300 disabled:opacity-40">Sign & revoke binding</button>
    </div>
    {notice && <p role={failed ? 'alert' : 'status'}>{notice}</p>}
  </section>;
}
