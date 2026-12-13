'use client';

import { useMemo, useState } from 'react';
import { BoxTailnetControl } from '../../jin/box-tailnet-control';
import type { BoxClaimTransport } from '../../jin/box-claim-control';
import { tailnetPolicyFix } from '../../../../../deploy/owner-box/tailnet-contract.mjs';

/** Isolated transport fixture. It neither retains input values nor contacts a provider. */
export function TailnetPreview() {
  const [scenario, setScenario] = useState('seal');
  const transport = useMemo<BoxClaimTransport>(() => {
    let confirmed = false;
    let sealed = scenario !== 'seal' && scenario !== 'refused';
    return {
      readKey: () => { throw new Error('No signing key is needed by this fixture'); },
      fetch: (url, init) => Promise.resolve().then(() => {
        if (init?.method === 'POST') {
          if (scenario === 'refused') return Response.json({}, { status: 403 });
          if (String(url).endsWith('/confirm')) confirmed = true;
          else sealed = true;
          return Response.json({}, { status: 201 });
        }
        return Response.json({ configured: sealed,
          ...(sealed ? {
            config: { tailnet: 'fixture.example', tag: 'tag:fixture-box' },
            // RFC 5737 documentation address: the isolated UI fixture never probes it.
            observation: { payload: { joined: true, tagApplied: true, ips: ['192.0.2.10'],
              dnsName: 'box.fixture.ts.net.', sshdListening: scenario !== 'no-ssh' } },
            check: { status: confirmed ? 'passed' : 'pending', verification: 'owner-confirmed',
              locallyReady: scenario !== 'no-ssh', observationId: `tnobs_${'a'.repeat(32)}`,
              confirmedAt: confirmed ? new Date().toISOString() : null, fix: tailnetPolicyFix('tag:fixture-box') },
          } : {}) });
      }),
    };
  }, [scenario]);
  return <main className="min-h-screen space-y-4 bg-[#0a0a0a] p-6 text-gray-100">
    <h1 className="text-xl font-semibold">Owner-box tailnet — isolated fixture</h1>
    <p>No live vault, Tailscale network, auth key or policy write. Enter only a synthetic value.</p>
    <label>Fixture scenario{' '}
      <select value={scenario} onChange={event => setScenario(event.target.value)}
        className="min-h-11 rounded border border-gray-600 bg-black px-2">
        <option value="seal">Seal enrollment</option><option value="joined">Joined box</option>
        <option value="no-ssh">Missing SSH listener</option><option value="refused">Non-owner refusal</option>
      </select>
    </label>
    <BoxTailnetControl key={scenario} instanceId="inst_fixture" ownerDid="did:imajin:fixture-owner" transport={transport} />
  </main>;
}
