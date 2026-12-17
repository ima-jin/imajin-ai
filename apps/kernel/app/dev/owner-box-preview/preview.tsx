'use client';

import { useState } from 'react';
import { crypto } from '@imajin/auth';
import { AgentIdentityCard, type OperatorIdentityCard } from '../../jin/agent-identity-card';
import type { BoxClaimTransport } from '../../jin/box-claim-control';
import { boxClaimContent } from '@/src/lib/auth/box-claim-contract';
import { countersignedMessage } from '@/src/lib/notify/operator-countersign-fields';

const ownerDid = 'did:imajin:preview-business';
const agentDid = 'did:imajin:preview-agent';
const instanceId = 'inst_preview';
const card: OperatorIdentityCard = {
  name: 'Staff Jin — owner box',
  identity: { did: agentDid, handle: 'preview-jin', kind: 'agent', tier: 'preliminary', actAs: ownerDid },
  usableModels: [],
  connectors: [],
};

/** In-memory fixture only; no authentication, storage writes, vault or live API. */
export function OwnerBoxPreview() {
  const [mode, setMode] = useState('owner');
  const [proof, setProof] = useState('');
  const [keys] = useState(() => crypto.generateKeypair());
  const transport: BoxClaimTransport = {
    readKey: () => keys,
    fetch: async (_url, init) => {
      if (init?.method !== 'POST') return Response.json({
        instances: [{ ownerDid, agentDid, instanceId, target: 'owner-box' }],
      });
      const body = JSON.parse(init.body as string);
      const valid = crypto.verifySync(body.operatorSignature.sig, countersignedMessage({
        contentHash: boxClaimContent(instanceId, body.code, ownerDid), decision: 'approve', decidedAt: body.decidedAt,
      }), keys.publicKey);
      if (!valid || mode !== 'owner' || body.code !== 'ABCDEF123456') {
        setProof('Fixture refused the approval; no exchange is authorized.');
        return Response.json({ error: 'refused' }, { status: mode === 'expired' ? 410 : 403 });
      }
      setProof('Fixture verified the human signature and instance-bound code. No live key delivery was attempted.');
      return Response.json({ status: 'approved', instanceId });
    },
  };
  return <main className="min-h-screen space-y-4 bg-[#0a0a0a] p-6 text-gray-100">
    <h1 className="text-xl font-semibold">/jin owner-box claim — development fixture</h1>
    <p>Real agent card and signing control; isolated fixture API, not live ownership or VM verification.</p>
    <p>Box console code: <strong className="font-mono text-amber-300">ABCDEF123456</strong></p>
    <label>Fixture scenario <select value={mode} onChange={event => { setMode(event.target.value); setProof(''); }}
      className="min-h-11 rounded border border-gray-600 bg-black px-2">
      <option value="owner">Business owner</option><option value="non-owner">Non-owner</option><option value="expired">Expired code</option>
    </select></label>
    <AgentIdentityCard key={mode} card={card} claimTransport={transport} showKeys={false} />
    {proof && <p>{proof}</p>}
  </main>;
}
