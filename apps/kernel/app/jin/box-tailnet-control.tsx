'use client';

import { useEffect, useState } from 'react';
import { getActingAsHeaders } from '@imajin/ui/server';
import type { BoxClaimTransport } from './box-claim-control';

export type TailnetView = {
  configured: boolean;
  config?: { tailnet: string; tag: string };
  observation?: { payload: { joined: boolean; tagApplied: boolean; ips: string[]; dnsName: string | null; sshdListening: boolean } } | null;
  check?: {
    status: string; verification: string; locallyReady: boolean; observationId: string | null;
    confirmedAt: string | null; fix: { who: string; href: string; snippet: string };
  };
};
type Props = { instanceId: string; ownerDid: string; transport: BoxClaimTransport };

export function BoxTailnetControl({ instanceId, ownerDid, transport }: Readonly<Props>) {
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = useState<TailnetView | null>(null);
  const [tailnet, setTailnet] = useState('');
  const [tag, setTag] = useState('tag:jin');
  const [authKey, setAuthKey] = useState('');
  const [tagged, setTagged] = useState(false);
  const [preauthorized, setPreauthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const url = `/auth/api/agents/instances/${encodeURIComponent(instanceId)}/tailnet`;
  const headers = () => ({ ...getActingAsHeaders(), 'Content-Type': 'application/json' });

  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const response = await transport.fetch(url, { headers: getActingAsHeaders(),
          credentials: 'include', cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('unavailable');
        const data = await response.json();
        if (!controller.signal.aborted) setView(data);
      } catch { if (!controller.signal.aborted) { setView(null); setNotice('Tailnet status unavailable. Refresh before proceeding.'); } }
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 10_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [expanded, transport, url]);

  async function seal(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true); setNotice('');
    try {
      const response = await transport.fetch(url, { method: 'POST', credentials: 'include',
        headers: headers(), body: JSON.stringify({ tailnet, tag, authKey, tagged, preauthorized }) });
      if (!response.ok) throw new Error('refused');
      setView({ configured: true, config: { tailnet, tag } });
      setNotice('Sealed in the kernel vault. Approve the box code next; this page can never retrieve the key.');
    } catch { setNotice('Sealing refused. Check your current owner identity and seal before approving the claim.'); }
    finally { setAuthKey(''); setBusy(false); }
  }

  async function confirm() {
    setBusy(true); setNotice('');
    try {
      const response = await transport.fetch(`${url}/confirm`, { method: 'POST', credentials: 'include',
        headers: headers(), body: JSON.stringify({ observationId: view?.check?.observationId }) });
      if (!response.ok) throw new Error('refused');
      const refreshed = await transport.fetch(url, { credentials: 'include', headers: getActingAsHeaders(), cache: 'no-store' });
      if (!refreshed.ok) throw new Error('unavailable');
      setView(await refreshed.json());
      setNotice('Connection confirmed by you, not remotely probed by Imajin.');
    } catch { setView(null); setNotice('Confirmation refused or stale. Refresh and test your connection again.'); }
    finally { setBusy(false); }
  }

  const observation = view?.observation?.payload;
  const check = view?.check;
  return <details className="rounded border border-gray-700 p-3" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer text-amber-300">Tailnet access</summary>
    {expanded && <div className="space-y-3">
      <p>Owner: {ownerDid}. Your tailnet rules stay yours. Imajin never requests policy write access.</p>
      {view?.configured ? <div className="space-y-2">
        <p>Sealed enrollment · Tailnet: {view.config?.tailnet} · Tag: {view.config?.tag}</p>
        {observation && <dl>
          <dt>Box observations</dt>
          <dd>Joined: {observation.joined ? 'yes' : 'no'} · Tag applied: {observation.tagApplied ? 'yes' : 'no'}</dd>
          <dd>Tailnet addresses: {observation.ips.join(', ') || 'not observed'}</dd>
          <dd>MagicDNS: {observation.dnsName || 'not observed'}</dd>
          <dd>Local SSH listener: {observation.sshdListening ? 'yes' : 'no'}</dd>
        </dl>}
        <p>Owner → box :22: {check?.status === 'passed' ? 'Passed — owner-confirmed' : 'Pending — owner confirmation required'}.</p>
        <p>The box cannot prove an inbound connection from your device. Test SSH from your own device, then confirm.
          Confirmation expires after 15 minutes; local observations expire after 150 seconds.</p>
        {check && <>
          <p>With Tailscale&apos;s default allow-all rules, no policy change is needed. If access is blocked, the fix belongs to {check.fix.who}.</p>
          <a href={check.fix.href} target="_blank" rel="noreferrer" className="inline-block min-h-11 py-3 text-amber-300 underline">
            Open your Tailscale access controls
          </a>
          <p>Select tailnet {view.config?.tailnet}. Merge this rule, and the tagOwners entry only if needed; never replace your policy.</p>
          <pre className="overflow-x-auto rounded bg-black p-3 text-xs">{check.fix.snippet}</pre>
          <button type="button" disabled={busy || !check.locallyReady} onClick={() => { void confirm(); }}
            className="min-h-11 rounded border border-amber-700 px-3 text-amber-300 disabled:opacity-40">I can connect</button>
          {!check.locallyReady && <p>Waiting for a fresh joined, tagged box with a local SSH listener.</p>}
        </>}
      </div> : view && <form onSubmit={seal} aria-label="Seal tailnet enrollment key" className="space-y-3">
        <p>Seal before approving the box code. Use a tagged, pre-approved enrollment key, never an API token or OAuth secret.
          The box verifies the tailnet and tag after joining.</p>
        <label className="block">Tailnet name (exact name shown by Tailscale){' '}
          <input value={tailnet} onChange={event => setTailnet(event.target.value)} required maxLength={253}
            className="min-h-11 max-w-full rounded border border-gray-600 bg-black px-2" />
        </label>
        <label className="block">Box tag{' '}
          <input value={tag} onChange={event => setTag(event.target.value)} required pattern={String.raw`tag:[a-z][a-z0-9\-]{0,62}`}
            className="min-h-11 max-w-full rounded border border-gray-600 bg-black px-2" />
        </label>
        <label className="block">Tailnet auth key{' '}
          <input type="password" value={authKey} onChange={event => setAuthKey(event.target.value)}
            autoComplete="off" spellCheck={false} required maxLength={261}
            className="min-h-11 max-w-full rounded border border-gray-600 bg-black px-2" />
        </label>
        <label className="block"><input type="checkbox" checked={tagged} onChange={event => setTagged(event.target.checked)} required />
          {' '}This enrollment key applies the box tag above.</label>
        <label className="block"><input type="checkbox" checked={preauthorized} onChange={event => setPreauthorized(event.target.checked)} required />
          {' '}This key is pre-authorized (pre-approved).</label>
        <button type="submit" disabled={busy || !tagged || !preauthorized}
          className="min-h-11 rounded border border-amber-700 px-3 text-amber-300 disabled:opacity-40">Seal tailnet key</button>
      </form>}
      {notice && <output className="block">{notice}</output>}
    </div>}
  </details>;
}
