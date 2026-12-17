'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { SummaryCard } from '@imajin/ui';
import { getActingAsHeaders } from '@imajin/ui/server';
import { useActingProjection } from './acting-projection';
import type { AgentKeyProvider } from '@/src/lib/inference/agent-keys';
import type { InferenceKeySource } from '@/src/lib/inference/turn-speaker';

interface KeyRecord {
  provider: AgentKeyProvider;
  status: string;
  history: { action: string; at: string }[];
}
export interface AgentKeysData {
  principalDid: string;
  agentDid: string;
  own: KeyRecord[];
  org: { did: string | null; keys: { provider: string; status: string; loadedAt: string | null }[] };
  turns: {
    id: string; turnId: string | null; provider: string; keySource: string | null;
    speakerDid: string | null; speakerReferenceId: string | null; createdAt: string;
  }[];
}
const sources: Record<InferenceKeySource, string> = {
  speaker_personal: "Speaker's personal key",
  agent_own: "Agent's own key",
  speaker_org_grant: "Speaker's grant on the org key",
  org: 'Org key',
};
function sourceLabel(value: string | null) {
  return value && Object.hasOwn(sources, value) ? sources[value as InferenceKeySource] : 'Not recorded';
}
function acceptsKeys(value: unknown): value is AgentKeysData {
  const body = value as AgentKeysData | null;
  return !!body && typeof body.principalDid === 'string' && typeof body.agentDid === 'string'
    && Array.isArray(body.own) && Array.isArray(body.turns) && !!body.org && Array.isArray(body.org.keys);
}

export function KeyResolutionOrder() {
  return <div className="space-y-2 text-gray-400">
    <p>The human who prompted the turn decides the key: speaker&apos;s personal key → the agent&apos;s own key → the speaker&apos;s grant on the org key → the org key.</p>
    <p>Turns with no human speaker (cron, heartbeat) use the agent&apos;s own key, then the org&apos;s.</p>
    <p>Nothing falls through to a key the speaker has no relationship to. The kernel verifies the speaker reference; this panel does not choose a key.</p>
  </div>;
}

const buttonClass = 'min-h-11 border border-gray-700 px-3 text-amber-300 disabled:opacity-40';
const keysChanged = 'imajin:agent-keys-changed';
function AgentKeyControl({ record, path, refresh }: Readonly<{
  record: KeyRecord; path: string; refresh: () => void;
}>) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function submit(method: 'POST' | 'DELETE', body: Record<string, unknown>) {
    setBusy(true); setNotice('');
    try {
      const response = await fetch(path, {
        method, credentials: 'include', cache: 'no-store',
        headers: { ...getActingAsHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      // Do not parse or echo mutation bodies, including error responses.
      setNotice(response.ok ? 'Key record updated.' : 'Key operation refused or unavailable. Refresh to retry.');
      if (response.ok) refresh();
    } catch {
      setNotice('Key operation unavailable. Refresh to retry.');
    } finally {
      setBusy(false);
    }
  }
  function seal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const token = fields.get('token');
    const modelId = fields.get('modelId');
    // Write-only, uncontrolled password input: clear before any network await.
    form.reset();
    void submit('POST', { provider: record.provider, token, ...(modelId ? { modelId } : {}) });
  }
  return <div className="space-y-3 border border-gray-800 p-3">
    <p><strong>{record.provider}</strong> · Agent&apos;s own key: {record.status === 'ready' ? 'sealed' : record.status}</p>
    <form onSubmit={seal} className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1"><span>Agent key</span>
        <input name="token" type="password" autoComplete="new-password" required maxLength={16_384}
          disabled={busy} className="min-h-11 border border-gray-700 bg-gray-950 px-2" />
      </label>
      <label className="grid gap-1"><span>Model ID (optional)</span>
        <input name="modelId" maxLength={200} disabled={busy}
          className="min-h-11 border border-gray-700 bg-gray-950 px-2" />
      </label>
      <button type="submit" disabled={busy} className={buttonClass}>Seal agent key</button>
      {(record.status !== 'absent') && <button type="button" disabled={busy} className={buttonClass}
        onClick={() => void submit('DELETE', { provider: record.provider })}>Remove agent key</button>}
    </form>
    {notice && <output className="block">{notice}</output>}
    <details><summary className="min-h-11 cursor-pointer py-3">Custody history ({record.history.length})</summary>
      {record.history.length === 0 ? <p>No custody events recorded.</p> : <ul>{record.history.map((event, index) =>
        <li key={`${event.at}:${index}`}>{event.action} · {event.at}</li>)}</ul>}
    </details>
  </div>;
}

/** Metadata visibility, never key visibility. Auth stays in the route, not these controls. */
export function AgentKeysPanel({ agentDid, provider }: Readonly<{ agentDid: string; provider?: string }>) {
  const path = `/jin/api/agents/${encodeURIComponent(agentDid)}/keys`;
  const { data, error } = useActingProjection(path, 30_000, acceptsKeys, keysChanged);
  const refresh = () => globalThis.dispatchEvent(new Event(keysChanged));
  if (!data && !error) return null;
  const own = data?.own.filter(record => !provider || record.provider === provider) ?? [];
  return <SummaryCard title="Keys" aria-label={`Keys for ${agentDid}`} needsAction={error}
    className="space-y-4 text-xs [overflow-wrap:anywhere]">
    <KeyResolutionOrder />
    {error && <p role="alert">Agent key metadata unavailable.</p>}
    <button type="button" onClick={refresh} className={buttonClass}>Refresh keys</button>
    {data && <>
      <p>Agent: {data.agentDid} · Viewing as: {data.principalDid}</p>
      <p>Only controllers can seal or remove this agent&apos;s own key. Values are never shown or copied back.</p>
      {own.map(record => <AgentKeyControl key={`${data.principalDid}:${record.provider}`}
        record={record} path={path} refresh={refresh} />)}
      <p>Sealing does not grant inference scopes. An enabled inference scope and a selected model are still required.</p>
      <div className="space-y-2">
        <h4 className="font-semibold">Org fallback</h4>
        <p>{data.org.did ?? 'No organization binding'}</p>
        {data.org.keys.filter(record => !provider || record.provider === provider).map(record =>
          <p key={record.provider}>{record.provider} · {record.status} · {record.loadedAt}</p>)}
        {data.org.keys.length === 0 && <p>No loaded org inference key recorded.</p>}
        <p>Loaded is custody metadata, not proof of runtime access. Live assignment, grants and service checks still apply.</p>
        <Link href="/auth/connectors" className="inline-block min-h-11 py-3 text-amber-300 underline">Org service keys and connector controls</Link>
      </div>
      <div className="space-y-2">
        <h4 className="font-semibold">Recent turns — key used</h4>
        {data.turns.length === 0 && <p>No recent turns recorded.</p>}
        <ul className="space-y-3">{data.turns.filter(turn => !provider || turn.provider === provider).map(turn =>
          <li key={turn.id} className="border-l-2 border-gray-700 pl-3">
            <p>{turn.turnId ?? turn.id} · {turn.provider} · {turn.createdAt}</p>
            <p>{sourceLabel(turn.keySource)} · keySource: {turn.keySource ?? 'not recorded'}</p>
            <p>Speaker: {turn.speakerDid ?? (turn.keySource ? 'No human speaker (cron, heartbeat)' : 'Not recorded')}</p>
            <p>Speaker reference: {turn.speakerReferenceId ?? 'Not recorded'}</p>
          </li>)}</ul>
      </div>
    </>}
  </SummaryCard>;
}
