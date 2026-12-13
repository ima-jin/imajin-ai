'use client';

import { useEffect, useState } from 'react';
import { crypto } from '@imajin/auth';
import { getActingAsHeaders } from '@imajin/ui/server';
import { boxClaimContent } from '@/src/lib/auth/box-claim-contract';
import { countersignedMessage } from '@/src/lib/notify/operator-countersign-fields';
import { BoxTailnetControl } from './box-tailnet-control';

type Instance = { instanceId: string; ownerDid: string; agentDid: string; target: string };
export interface BoxClaimTransport {
  fetch: typeof fetch;
  readKey: () => { privateKey: string; publicKey: string };
}
const browserTransport: BoxClaimTransport = {
  fetch: (...args) => fetch(...args),
  readKey: () => {
    const stored = localStorage.getItem('imajin_keypair');
    if (!stored) throw new Error('Sign in with your owner signing key to approve this box.');
    return JSON.parse(stored);
  },
};

export function BoxClaimControl({ agentDid, transport = browserTransport }: Readonly<{ agentDid: string; transport?: BoxClaimTransport }>) {
  const [instance, setInstance] = useState<Instance | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void transport.fetch('/auth/api/agents/instances', {
      headers: getActingAsHeaders(), credentials: 'include', cache: 'no-store', signal: controller.signal,
    }).then(async response => {
      if (!response.ok) return;
      const data = await response.json();
      if (!controller.signal.aborted && Array.isArray(data.instances)) {
        setInstance(data.instances.find((item: Instance) => item.agentDid === agentDid && item.target === 'owner-box') ?? null);
      }
    }).catch(() => { /* This control is absent without a verified instance. */ });
    return () => controller.abort();
  }, [agentDid, transport]);

  async function approve(event: React.FormEvent) {
    event.preventDefault();
    if (!instance) return;
    setBusy(true); setNotice(''); setFailed(false);
    try {
      const keys = transport.readKey();
      const decidedAt = new Date().toISOString();
      const contentHash = boxClaimContent(instance.instanceId, code, instance.ownerDid);
      const operatorSignature = { alg: 'ed25519', keyId: keys.publicKey,
        sig: crypto.signSync(countersignedMessage({ contentHash, decision: 'approve', decidedAt }), keys.privateKey) };
      const response = await transport.fetch(`/auth/api/agents/instances/${encodeURIComponent(instance.instanceId)}/claim`, {
        method: 'POST', credentials: 'include', headers: { ...getActingAsHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, decidedAt, operatorSignature }),
      });
      if (!response.ok) throw new Error('Approval refused. Check the code, its expiry and your current owner identity.');
      setCode('');
      setNotice('Box approved. The runner can exchange once; no agent key is shown here.');
      globalThis.dispatchEvent(new Event('imajin:box-changed'));
    } catch (error) {
      setFailed(true);
      setNotice(error instanceof Error ? error.message : 'Approval unavailable.');
    } finally { setBusy(false); }
  }

  if (!instance) return null;
  return <div className="space-y-3">
    <BoxTailnetControl key={instance.instanceId} instanceId={instance.instanceId} ownerDid={instance.ownerDid} transport={transport} />
    <form onSubmit={approve} className="space-y-2 rounded border border-amber-800 p-3" aria-label="Approve owner box">
    <h4 className="font-semibold text-amber-300">Claim owner box</h4>
    <p className="text-gray-400">Only approve the code printed by the box you control. Expires after 10 minutes.</p>
    <p className="break-all text-gray-400">Owner: {instance.ownerDid} · Instance: {instance.instanceId}</p>
    <label className="block">One-time box code{' '}
      <input value={code} onChange={event => setCode(event.target.value.replaceAll(/[\s-]/g, '').toUpperCase())}
        autoComplete="off" maxLength={12} pattern="[A-F0-9]{12}" required
        className="ml-2 min-h-11 max-w-full rounded border border-gray-700 bg-black px-2 font-mono" />
    </label>
    <button type="submit" disabled={busy || !/^[A-F0-9]{12}$/.test(code)}
      className="min-h-11 rounded border border-amber-700 px-3 text-amber-300 disabled:opacity-40">
      {busy ? 'Signing approval…' : 'Sign & approve box'}
    </button>
    {notice && <p role={failed ? 'alert' : 'status'} className={failed ? 'text-red-300' : 'text-green-300'}>{notice}</p>}
  </form></div>;
}
