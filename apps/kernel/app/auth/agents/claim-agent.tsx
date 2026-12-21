'use client';

import { useState } from 'react';
import { crypto } from '@imajin/auth';
import { getActingAsHeaders } from '@imajin/ui/server';
import { sign } from '@/src/lib/auth/browser-keys';
import { IMAJIN_AGENT_DID, matchesAgentClaim, type AgentClaimChallenge } from '@/src/lib/auth/agent-owner-claim-contract';

async function claimRequest(body: Record<string, unknown>) {
  const response = await fetch('/auth/api/agents/claim', {
    method: 'POST', credentials: 'include',
    headers: { ...getActingAsHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Owner claim refused.');
  return data;
}

/** Agent consent is pasted as a signature, never as a private key. */
export default function ClaimAgent({ ownerDid, actorDid }: Readonly<{ ownerDid: string; actorDid: string }>) {
  const [agentDid, setAgentDid] = useState('');
  const [proof, setProof] = useState<AgentClaimChallenge | null>(null);
  const [agentSignature, setAgentSignature] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);

  async function submit(complete: boolean) {
    setBusy(true); setNotice(''); setFailed(false);
    try {
      if (!complete) {
        const issued = await claimRequest({ action: 'challenge', agentDid });
        if (!matchesAgentClaim(issued, { agentDid, ownerDid, actorDid })) throw new Error('Claim intent does not match the selected owner and agent.');
        setProof(issued); setAgentSignature('');
        setNotice('Waiting for the agent’s countersignature. Have the agent review and sign the exact challenge below with its current key.');
      } else {
        if (!proof || !matchesAgentClaim(proof, { agentDid, ownerDid, actorDid })
          || Date.parse(proof.expiresAt) <= Date.now()) throw new Error('Request a fresh challenge for this owner and agent.');
        if (localStorage.getItem('imajin_did') !== actorDid) throw new Error('Sign in with the authenticated human’s current signing key.');
        const keys = JSON.parse(localStorage.getItem('imajin_keypair') ?? 'null');
        if (typeof keys?.privateKey !== 'string' || !crypto.isValidPrivateKey(keys.privateKey)) {
          throw new Error('Your current human signing key is unavailable.');
        }
        const humanSignature = await sign(proof.message, crypto.extractPrivateKeySeed(keys.privateKey));
        await claimRequest({ action: 'claim', challengeId: proof.challengeId, humanSignature, agentSignature });
        setProof(null); setAgentSignature('');
        setNotice('Ownership claimed. DID and keypair unchanged; history retained. Use “Sign & bind owner” below for the stored channel binding. Existing infer authority is still required.');
      }
    } catch (error) {
      setFailed(true);
      setNotice(error instanceof Error ? error.message : 'Owner claim unavailable.');
    } finally { setBusy(false); }
  }

  return <section aria-label="Claim self-owned agent" className="rounded-xl border border-gray-800 p-4 space-y-3 text-gray-400">
    <h2 className="text-lg font-semibold text-white">Claim a self-owned agent or presence</h2>
    <p className="text-sm break-all">Claim owner: {ownerDid}</p>
    <p className="text-sm">Requires your current human signing key and the agent’s own countersignature.
      Only self-owned identities without a provision or prior ownership history are eligible. Grants and actAs do not establish ownership.</p>
    <label htmlFor="claim-agent-did" className="block text-sm">Self-owned agent or presence DID</label>
    <input id="claim-agent-did" value={agentDid} disabled={busy}
      onChange={event => { setAgentDid(event.target.value.trim()); setProof(null); setAgentSignature(''); setNotice(''); }}
      className="w-full min-w-0 rounded border border-gray-700 bg-black p-2 text-white" />
    <button type="button" disabled={busy || !IMAJIN_AGENT_DID.test(agentDid)} onClick={() => void submit(false)}
      className="min-h-11 rounded border border-amber-600 px-3 text-amber-400 disabled:opacity-40">Request claim challenge</button>
    {proof && <div className="space-y-3">
      <p className="text-sm">Agent consent required. Sign the exact UTF-8 message, without adding a newline. Expires {proof.expiresAt}. Never paste a private key.</p>
      <label htmlFor="claim-challenge" className="block text-sm">Kernel-issued claim challenge</label>
      <textarea id="claim-challenge" readOnly value={proof.message} rows={7}
        className="w-full min-w-0 rounded border border-gray-700 bg-black p-2 text-xs text-white" />
      <label htmlFor="claim-countersignature" className="block text-sm">Agent countersignature (Ed25519 hex)</label>
      <textarea id="claim-countersignature" value={agentSignature} disabled={busy}
        onChange={event => setAgentSignature(event.target.value.trim())} rows={3}
        className="w-full min-w-0 rounded border border-gray-700 bg-black p-2 text-xs text-white" />
      <button type="button" disabled={busy || !/^[a-f0-9]{128}$/i.test(agentSignature)} onClick={() => void submit(true)}
        className="min-h-11 rounded bg-amber-500 px-3 text-black disabled:opacity-40">Sign & claim ownership</button>
    </div>}
    {notice && <p role={failed ? 'alert' : 'status'} className="text-sm">{notice}</p>}
  </section>;
}
