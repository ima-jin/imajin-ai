'use client';

import { useEffect, useState } from 'react';
import { buildPublicUrl } from '@imajin/config';

interface Instance {
  instanceId: string; agentDid: string; name: string; handle: string;
  template: string; target: string; harness: string; state: string;
  spend: { usd: number | null; unpriced: number };
}
interface Overview {
  ownerDid: string; canManage: boolean; instances: Instance[];
}
const ROOT = '/auth/api/agents/instances';
const inputStyle = 'block w-full border border-zinc-700 bg-black p-2 text-white';
const buttonStyle = 'border border-zinc-600 px-4 py-2 font-mono text-sm disabled:opacity-40';

export default function BusinessAgents({ ownerDid }: Readonly<{ ownerDid: string }>) {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [destroyId, setDestroyId] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch(`${ROOT}/overview?orgDid=${encodeURIComponent(ownerDid)}`, {
          credentials: 'include', cache: 'no-store', signal: controller.signal,
        });
        if (!response.ok) throw new Error('Cannot read business agents. Check your membership and auth service access.');
        const next: Overview = await response.json();
        if (next.ownerDid !== ownerDid) throw new Error('Business identity changed. Reload this page.');
        if (!controller.signal.aborted) { setData(next); setError(''); }
      } catch {
        if (!controller.signal.aborted) {
          setData(null);
          setError('Cannot read business agents. Check your membership and auth service access.');
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 5000);
      }
    }
    setData(null);
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [ownerDid, revision]);

  async function publish(path: string, body: unknown) {
    setBusy(true); setError('');
    try {
      const response = await fetch(path, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-acting-as': ownerDid },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const failure = await response.json();
        throw new Error(failure.error || 'Lifecycle request refused');
      }
      setDestroyId(null);
      setRevision(value => value + 1);
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Lifecycle request unavailable');
    } finally { setBusy(false); }
  }

  function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    if (!fields.get('handle')) fields.delete('handle');
    void publish(ROOT, Object.fromEntries(fields));
  }

  return (
    <main className="mx-auto max-w-3xl space-y-6 p-6 text-zinc-100">
      <header>
        <h1 className="font-mono text-2xl font-bold">Agents</h1>
        <p className="break-all text-sm text-zinc-400">Business: {ownerDid}</p>
      </header>
      <p className="text-sm text-zinc-400">
        Status is the requested lifecycle state from signed events, not runtime health.
        Runtime deployment depends on a provisioner. Spend to date is metered USD from usage.incurred.
      </p>
      {error && <p role="alert" className="border border-red-700 p-4 text-red-400">{error}</p>}
      {!data && !error && <output className="block">Loading business agents…</output>}
      {data?.canManage && (
        <form onSubmit={create} className="space-y-3 border border-zinc-700 bg-[#12121a] p-4">
          <h2 className="font-mono text-lg">Create instance</h2>
          <label className="block">Name<input className={inputStyle} name="name" required maxLength={100} /></label>
          <label className="block">Handle (optional)<input className={inputStyle} name="handle" maxLength={64} placeholder="business-helper-jin" /></label>
          <label className="block"><span>Template</span>
            <input className={inputStyle} name="template" required maxLength={512} placeholder="owner/repo@commit:path" />
          </label>
          <p className="text-xs text-zinc-400">Select an existing template by its repository reference. Owner-box installs require a full commit SHA.</p>
          <label className="block"><span>Target</span>
            <select className={inputStyle} name="target"><option value="imajin-ml">imajin-ml</option><option value="owner-box">Owner box</option></select>
          </label>
          <label className="block"><span>Harness</span>
            <select className={inputStyle} name="harness"><option value="nanoclaw">NanoClaw</option><option value="openclaw">OpenClaw</option></select>
          </label>
          <button type="submit" className={`${buttonStyle} bg-violet-700`} disabled={busy}>Create instance</button>
        </form>
      )}
      {data?.instances.length === 0 && <p>No instances yet.</p>}
      <ul className="space-y-4" aria-label="Business instances">
        {data?.instances.map(instance => (
          <li key={instance.instanceId} className="space-y-3 border border-zinc-700 bg-[#12121a] p-4">
            <h2 className="font-mono text-lg">{instance.name} <span className="text-sm text-zinc-400">@{instance.handle}</span></h2>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              <dt>Template</dt><dd className="break-all font-mono">{instance.template}</dd>
              <dt>Target</dt><dd>{instance.target} · {instance.harness}</dd>
              <dt>Requested status</dt><dd><output>{instance.state}</output></dd>
              <dt>Spend to date</dt><dd>{instance.spend.usd === null ? 'Unpriced' : `$${instance.spend.usd.toFixed(4)} USD`}
                {instance.spend.unpriced > 0 && ` · ${instance.spend.unpriced} unpriced usage records (total incomplete)`}</dd>
            </dl>
            <a className="inline-block text-violet-300 underline" href={`${buildPublicUrl('chat')}/start?did=${encodeURIComponent(instance.agentDid)}`}>Open chat</a>
            {data.canManage && (
              <div className="flex flex-wrap gap-3">
                <button type="button" className={buttonStyle} disabled={busy || instance.state === 'started'}
                  onClick={() => void publish(`${ROOT}/${encodeURIComponent(instance.instanceId)}`, { action: 'start' })}>Start</button>
                <button type="button" className={buttonStyle} disabled={busy || instance.state !== 'started'}
                  onClick={() => void publish(`${ROOT}/${encodeURIComponent(instance.instanceId)}`, { action: 'stop' })}>Stop</button>
                <button type="button" className={`${buttonStyle} text-red-400`} disabled={busy}
                  onClick={() => setDestroyId(instance.instanceId)}>Destroy</button>
                {destroyId === instance.instanceId && (
                  <div className="w-full space-x-3 border border-red-800 p-3">
                    <p>Destroy this instance? Its signed history and usage will be retained.</p>
                    <button type="button" className={buttonStyle} disabled={busy}
                      onClick={() => void publish(`${ROOT}/${encodeURIComponent(instance.instanceId)}`, { action: 'destroy' })}>Confirm destroy</button>
                    <button type="button" className={buttonStyle} disabled={busy} onClick={() => setDestroyId(null)}>Cancel</button>
                  </div>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </main>
  );
}
