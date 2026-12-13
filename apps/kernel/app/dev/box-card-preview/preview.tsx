'use client';

import { useState } from 'react';
import { crypto } from '@imajin/auth';
import { BoxProvisioningCard } from '@/app/jin/box-provisioning-card';
import { ownerBoxView } from '@/src/lib/cards/owner-box';
import { boxFixture } from '@/src/lib/cards/__tests__/owner-box-fixture';

/** Fictional in-memory fixture. No live APIs, vault, provisioning or identity assertions. */
export function BoxCardPreview() {
  const [mode, setMode] = useState('fresh');
  const [personal, setPersonal] = useState(false);
  const [keys] = useState(() => crypto.generateKeypair());
  const now = Date.now();
  const snapshot = boxFixture(now);
  if (personal) snapshot.instance.ownerDid = 'did:imajin:sample-personal';
  if (mode === 'claim') snapshot.claim = 'unclaimed';
  if (mode === 'waiting') snapshot.claim = 'approved';
  if (mode === 'claim' || mode === 'waiting') snapshot.observations = [];
  if (mode === 'redeploy') snapshot.observations.push({
    type: 'instance.install.requested', receivedAt: now,
    payload: { template: snapshot.instance.template, requestId: 'att_fixture', generation: 1 },
  });
  const view = ownerBoxView({ ...snapshot, now: mode === 'stale' ? now + 300_001 : now });
  return <main className="min-h-screen space-y-4 bg-[#0a0a0a] p-6 text-gray-100">
    <h1 className="text-xl font-semibold">Owner-box provisioning — fictional fixture</h1>
    <p>Real CardKind renderer and controls, in-memory observations only. No live provisioning or vault access.</p>
    <div className="flex flex-wrap gap-3">
      <label>Observation scenario <select aria-label="Observation scenario" value={mode}
        onChange={event => setMode(event.target.value)} className="min-h-11 border bg-black p-2" style={{ colorScheme: 'dark' }}>
        <option value="fresh">Fresh observations</option><option value="stale">Stale observations</option>
        <option value="redeploy">New request, no observations</option><option value="claim">Unclaimed box</option>
        <option value="waiting">Approved, awaiting exchange</option>
      </select></label>
      <label><input type="checkbox" checked={personal} onChange={event => setPersonal(event.target.checked)} /> Fictional personal owner label</label>
    </div>
    {mode === 'claim' && <p>Fictional console code: ABCDEF123456</p>}
    <BoxProvisioningCard key={`${mode}:${personal}`} card={view}
      request={async () => { setMode('redeploy'); return Response.json({ requestId: 'att_fixture' }); }}
      claimTransport={{ readKey: () => keys, fetch: async (_url, init) => {
        if (init?.method === 'POST') { setMode('waiting'); return Response.json({ status: 'approved' }); }
        return Response.json({ instances: [snapshot.instance] });
      } }} />
  </main>;
}
