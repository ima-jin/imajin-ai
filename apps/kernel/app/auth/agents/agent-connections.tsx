'use client';

import { useState } from 'react';
import { signBrokerIntent } from './sign-broker-intent';

export interface ConnectionAgent {
  did: string;
  handle: string | null;
  name: string | null;
}
export interface AgentConnectionPair { didA: string; didB: string }
export interface AgentConnectionsData {
  ownerDid: string;
  agents: ConnectionAgent[];
  connections: AgentConnectionPair[];
}
const endpoint = '/connections/api/agent-connections';
const label = (agent: ConnectionAgent) => agent.handle ? `@${agent.handle}` : agent.name || agent.did;

export default function AgentConnections({ agent, data, onChanged }: Readonly<{
  agent: ConnectionAgent;
  data: AgentConnectionsData;
  onChanged: () => Promise<void>;
}>) {
  const [targetDid, setTargetDid] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const peers = data.connections.flatMap(pair => {
    if (pair.didA === agent.did) return [pair.didB];
    if (pair.didB === agent.did) return [pair.didA];
    return [];
  });
  const choices = data.agents.filter(choice => choice.did !== agent.did && !peers.includes(choice.did));
  const target = choices.find(choice => choice.did === targetDid);

  async function change(did: string, disconnect: boolean) {
    setPending(true);
    setError('');
    try {
      const pair = { didA: agent.did, didB: did };
      const prepared = await fetch(`${endpoint}/intent`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...pair, action: disconnect ? 'disconnect' : 'connect' }),
      });
      const intent = await prepared.json();
      if (!prepared.ok) throw new Error(intent.error || 'Could not prepare broker intent');
      const signature = await signBrokerIntent(intent, {
        ...pair, brokerDid: data.ownerDid, action: disconnect ? 'disconnect' : 'connect',
      });
      const response = await fetch(endpoint, {
        method: disconnect ? 'DELETE' : 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...pair, challengeId: intent.challengeId, signature }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || 'Could not update connection');
      }
      setConfirm(false);
      setTargetDid('');
      await onChanged();
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not update connection');
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-label={`Connections for ${label(agent)}`} className="text-sm text-gray-400 space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <span>Connections:</span>
        {peers.length === 0 && <span>none ·</span>}
        <select
          aria-label={`Connect ${label(agent)} to another agent`}
          value={targetDid}
          disabled={pending || choices.length === 0}
          onChange={event => { setTargetDid(event.target.value); setConfirm(Boolean(event.target.value)); setError(''); }}
          className="min-h-11 max-w-full min-w-0 rounded border border-gray-700 bg-black px-2 text-white disabled:opacity-50"
        >
          <option value="">Connect to another agent ▾</option>
          {choices.map(choice => <option key={choice.did} value={choice.did}>{label(choice)}</option>)}
        </select>
      </div>
      {peers.map(did => (
        <div key={did} className="flex items-center gap-2 flex-wrap">
          <span>Connected: {label(data.agents.find(peer => peer.did === did) ?? { did, handle: null, name: null })} ·</span>
          <button type="button" disabled={pending} onClick={() => { void change(did, true); }}
            className="min-h-11 text-amber-400 disabled:opacity-50">Disconnect</button>
        </div>
      ))}
      {confirm && target && (
        <dialog open aria-label="Confirm agent connection" className="static m-0 w-full rounded border border-amber-700 bg-transparent p-3 text-inherit space-y-2">
          <p>Connect {label(agent)} and {label(target)}? Both act for you. They&apos;ll be able to DM each other. You can disconnect anytime.</p>
          <div className="flex gap-4">
            <button type="button" disabled={pending} onClick={() => { void change(target.did, false); }}
              className="min-h-11 text-amber-400 disabled:opacity-50">{pending ? 'Connecting…' : 'Confirm'}</button>
            <button type="button" disabled={pending} onClick={() => { setConfirm(false); setTargetDid(''); }}
              className="min-h-11">Cancel</button>
          </div>
        </dialog>
      )}
      {error && <p role="alert" className="text-red-400">{error}</p>}
    </section>
  );
}
