'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { sectionHeaders, useConnectorMode } from './ConnectorMode';

interface Status {
  secretSealed: boolean;
  credentialPending: boolean;
  connected: boolean;
  stale: boolean;
  tailnet: string | null;
  tags: string[];
  webhookPath: string;
  lastSuccessAt: string | null;
  devices: { id: string; hostname: string }[];
}

const ROUTE = '/tailscale/api/seal';
const inputClass = 'block w-full rounded border border-white/20 bg-black/20 p-2 text-white';
const fields = [
  ['tailnet', 'Tailnet', 'text', 'e.g. veteze.github'],
  ['tags', 'Opted-in tags (comma-separated)', 'text', 'tag:jin, tag:warp-worker'],
  ['clientId', 'OAuth client ID', 'password', 'Client ID'],
  ['clientSecret', 'OAuth client secret', 'password', 'Read-only devices OAuth client secret'],
  ['webhookSecret', 'Webhook signing secret', 'password', 'From the Tailscale webhook endpoint'],
] as const;

/** No credential is read back, kept in React state, or retained in the form after submission. */
export function TailscaleConnectorCard() {
  const mode = useConnectorMode();
  const orgDid = mode.kind === 'org' ? mode.orgDid : null;
  const denied = mode.kind === 'org' && !mode.canManage;
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(ROUTE, { headers: sectionHeaders(orgDid), cache: 'no-store', signal });
    if (!response.ok) throw new Error('Unable to load Tailscale connector for this identity');
    const data = await response.json() as Status;
    if (!signal?.aborted) setStatus(data);
  }, [orgDid]);

  useEffect(() => {
    if (denied) return;
    const controller = new AbortController();
    void refresh(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError('Unable to load Tailscale connector for this identity');
    });
    return () => controller.abort();
  }, [refresh, denied]);

  async function mutate(method: 'POST' | 'DELETE', body?: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(ROUTE, {
        method, headers: sectionHeaders(orgDid), ...(body ? { body: JSON.stringify(body) } : {}),
      });
      // Do not render server/provider error text: a credential must never become an error label.
      if (!response.ok) throw new Error('Tailscale operation failed; check permissions and read-only OAuth configuration');
      await refresh();
    } catch {
      setError('Tailscale operation failed; check permissions and read-only OAuth configuration');
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const body: Record<string, unknown> = Object.fromEntries(fields.map(([key]) => [key, values.get(key)]));
    body.tags = String(body.tags).split(',').map(tag => tag.trim()).filter(Boolean);
    form.reset();
    await mutate('POST', body);
  }

  if (denied) return <p role="alert">A direct human owner or organization admin session is required.</p>;
  const sealed = status?.secretSealed || status?.credentialPending;
  return <article aria-label="Tailscale connector" className="space-y-4 rounded-xl border border-white/10 bg-white/5 p-6">
    <h2 className="text-lg font-semibold text-white">Tailscale</h2>
    {orgDid && <p className="break-all text-sm text-gray-400">Managing Tailscale for {orgDid}, not your personal identity.</p>}
    <p className="text-sm text-gray-400">Only explicitly opted-in tagged devices sync. Personal and untagged devices never enter inventory.
      Create a Tailscale OAuth client with Devices Core: Read only (<code>devices:core:read</code>), not a personal API token.</p>
    <p className="text-sm text-gray-400">In Tailscale → Settings → Webhooks, add an endpoint with destination None,
      subscribe to Tailnet management, then paste its signing secret below. No Tailscale configuration is changed by Imajin.</p>
    {status && <p className="break-all text-sm text-gray-400">Webhook URL: <code>{new URL(status.webhookPath, globalThis.location.origin).href}</code></p>}
    {error && <p role="alert" className="text-red-400">{error}</p>}
    {!status && !error && <p>Loading connector…</p>}
    {status && <>
      <output className="block text-sm text-gray-300">
        {sealed ? 'OAuth credential sealed — never shown again.' : 'Disconnected.'}
        {' '}{status.credentialPending ? 'Waiting for owner approval.' : ''}
        {' '}Inventory: {status.stale ? 'stale' : 'fresh'}.
      </output>
      {sealed ? <>
        <p className="text-sm text-gray-400">{status.tailnet} · {status.tags.join(', ')} · {status.devices.length} tagged devices</p>
        <p className="text-xs text-gray-500">Last successful sync: {status.lastSuccessAt ?? 'never'}. Poll backstop: 15 minutes; stale after 3 missed intervals.</p>
        <ul className="text-sm text-gray-300">{status.devices.map(device => <li key={device.id}>{device.hostname}</li>)}</ul>
        <button type="button" disabled={busy} onClick={() => { void mutate('DELETE'); }}
          className="rounded border border-red-400/40 px-4 py-2 text-red-300">Revoke Tailscale</button>
      </> : <form onSubmit={submit} className="space-y-3">
        <fieldset disabled={busy} className="space-y-3">
          {fields.map(([key, label, type, placeholder]) => <label key={key} className="block text-sm text-gray-300">
            {label}<input name={key} type={type} placeholder={placeholder} required autoComplete="off"
              maxLength={key === 'tags' ? 3232 : 2048} className={inputClass} />
          </label>)}
          <p className="text-xs text-gray-400">Connect seals both secrets and grants <code>tailscale:read</code> for this principal.
            Revoking stops sync immediately; signed history is retained. To change tags or rotate credentials, revoke and reconnect.</p>
          <button type="submit" className="rounded bg-amber-500 px-4 py-2 font-medium text-black">Connect Tailscale</button>
        </fieldset>
      </form>}
    </>}
  </article>;
}
