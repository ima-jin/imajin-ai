'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useIdentity } from '../context/IdentityContext';

interface Selector { appDid: string; upstreamId: string }
interface Declaration {
  id: string; origin: string; binding: string; permissions: string[];
}
interface ConnectionStatus {
  connected: boolean; reconnectNeeded: boolean; permissions: string[]; consentedPermissions: string[]; orgContextDid: string | null;
}
const API = '/connections/api/upstreams';
const fieldClass = 'w-full rounded-lg border border-white/20 bg-white/5 px-3 py-2 text-white';
const buttonClass = 'rounded-lg bg-amber-500 px-4 py-2 font-medium text-black disabled:opacity-50';
const personalOnly = 'Personal member session required. Switch to your personal identity; organization act-as, agent and delegated sessions cannot manage keys.';

class ConnectionRequestError extends Error {
  constructor(readonly status: number) { super('Connection request refused'); }
}
async function request(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) throw new ConnectionRequestError(response.status);
  return response;
}
function errorMessage(error: unknown) {
  if (error instanceof ConnectionRequestError && [401, 403].includes(error.status)) return personalOnly;
  if (error instanceof ConnectionRequestError && error.status === 409) {
    return 'The declaration changed or sealing is unavailable. Refresh and review before entering your key again.';
  }
  return 'Could not complete the connection request. Refresh the review and try again.';
}
function Permissions({ title, values }: Readonly<{ title: string; values: string[] }>) {
  return <section aria-label={title}>
    <h3 className="mb-2 font-medium">{title}</h3>
    {values.length ? <ul className="space-y-1 font-mono text-sm text-gray-300">
      {values.map(value => <li key={value} className="break-all">{value}</li>)}
    </ul> : <p className="text-sm text-gray-400">No recorded permissions.</p>}
  </section>;
}

function UpstreamConnection({ selector }: Readonly<{ selector: Selector }>) {
  const [review, setReview] = useState<{ declaration: Declaration; status: ConnectionStatus } | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [denied, setDenied] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const query = new URLSearchParams({ ...selector }).toString();

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const declaration = await (await request(`${API}?${query}`, { signal: controller.signal })).json();
        const status = await (await request(`${API}/connection?${query}`, { signal: controller.signal })).json();
        if (!controller.signal.aborted) setReview({ declaration, status });
      } catch (error_) {
        if (!controller.signal.aborted) {
          setError(errorMessage(error_));
          setDenied(error_ instanceof ConnectionRequestError && [401, 403].includes(error_.status));
        }
      } finally { if (!controller.signal.aborted) setBusy(false); }
    }
    void load();
    return () => { controller.abort(); };
  }, [query]);

  async function refresh() {
    setBusy(true);
    setReview(null);
    setError('');
    setNotice('');
    if (keyInput.current) keyInput.current.value = '';
    try {
      const declaration = await (await request(`${API}?${query}`)).json();
      const status = await (await request(`${API}/connection?${query}`)).json();
      setReview({ declaration, status });
      setDenied(false);
    } catch (error_) {
      setError(errorMessage(error_));
      setDenied(error_ instanceof ConnectionRequestError && [401, 403].includes(error_.status));
    } finally { setBusy(false); }
  }

  async function seal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!review || !keyInput.current || busy) return;
    const form = event.currentTarget;
    const orgContextDid = (form.elements.namedItem('orgContextDid') as HTMLInputElement).value.trim();
    // Keep the key out of React state and clear the only field before awaiting I/O.
    const body = JSON.stringify({
      ...selector, origin: review.declaration.origin, binding: review.declaration.binding,
      secret: keyInput.current.value, ...(orgContextDid ? { orgContextDid } : {}),
    });
    keyInput.current.value = '';
    setBusy(true);
    setError('');
    setNotice('');
    try {
      // Mutation responses are deliberately never rendered or stored.
      await request(`${API}/connection`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      await refresh();
      setNotice('Key sealed. The key cannot be displayed or retrieved by this page.');
    } catch (error_) {
      setReview(null);
      setError(errorMessage(error_));
      setDenied(error_ instanceof ConnectionRequestError && [401, 403].includes(error_.status));
    } finally { setBusy(false); }
  }

  async function disconnect() {
    setBusy(true);
    setError('');
    setNotice('');
    setReview(null);
    if (keyInput.current) keyInput.current.value = '';
    try {
      await request(`${API}/connection`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(selector),
      });
      setNotice('Disconnected. New app calls using this connection are refused. Already-admitted calls may finish.');
    } catch (error_) {
      setError(errorMessage(error_));
      setDenied(error_ instanceof ConnectionRequestError && [401, 403].includes(error_.status));
    } finally { setBusy(false); }
  }

  let label = 'Disconnected';
  if (review?.status.connected) label = 'Connected';
  else if (review?.status.reconnectNeeded) label = 'Disconnected — reconnect needed';

  return <section aria-label="Upstream connection" className="mt-6 space-y-5 rounded-xl border border-white/10 bg-white/5 p-5">
    <h2 className="text-xl font-semibold">Review this app upstream</h2>
    <dl className="space-y-2 break-all text-sm">
      <dt className="text-gray-400">App DID</dt><dd>{selector.appDid}</dd>
      <dt className="text-gray-400">Upstream</dt><dd>{selector.upstreamId}</dd>
    </dl>
    {busy && <output className="block">Checking connection…</output>}
    {error && <p role="alert" className="text-amber-300">{error}</p>}
    {notice && <output className="block text-gray-300">{notice}</output>}
    {review && <>
      <p className="break-all"><span className="text-gray-400">Destination: </span>{review.declaration.origin}</p>
      <Permissions title="Declared permissions — review before connecting" values={review.status.permissions} />
      <output className="block font-medium">{label}</output>
      <Permissions title="Consented permissions" values={review.status.consentedPermissions} />
      {review.status.orgContextDid && <p className="break-all text-sm">Organization context: {review.status.orgContextDid}</p>}
      <p className="text-sm text-gray-400">Sealing does not grant the app permission to act. Its separate member consent and organization standing are checked on each call.</p>
      <form onSubmit={seal} className="space-y-4">
        <label className="block text-sm"><span className="block">Organization context DID (optional)</span>
          <input name="orgContextDid" defaultValue={review.status.orgContextDid ?? ''} maxLength={256}
            pattern="did:[a-z0-9]+:[a-zA-Z0-9._:\-]+" className={fieldClass} disabled={busy} />
        </label>
        <label className="block text-sm"><span className="block">Your upstream key</span>
          <input ref={keyInput} name="upstream-key" type="password" autoComplete="new-password" required
            minLength={1} maxLength={4096} pattern="[!-~]+" spellCheck={false} autoCapitalize="none"
            className={fieldClass} disabled={busy} aria-describedby="key-custody" />
        </label>
        <p id="key-custody" className="text-sm text-gray-400">Paste once. Sent only to the kernel for sealing, never shown again. Only the kernel injects it into upstream calls.</p>
        <button className={buttonClass} disabled={busy} type="submit">Seal key for reviewed permissions</button>
      </form>
    </>}
    <div className="flex flex-wrap gap-3">
      <button type="button" onClick={refresh} disabled={busy} className="rounded-lg border border-white/20 px-4 py-2 disabled:opacity-50">Refresh review and status</button>
      {!denied && <button type="button" onClick={disconnect} disabled={busy}
        className="rounded-lg border border-red-400/40 px-4 py-2 text-red-300 disabled:opacity-50">Disconnect</button>}
    </div>
  </section>;
}

export default function UpstreamConnectionsPage() {
  const { loading, isLoggedIn } = useIdentity();
  const [selector, setSelector] = useState<Selector | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(globalThis.location.search);
    const appDid = params.get('appDid');
    const upstreamId = params.get('upstreamId');
    if (appDid && upstreamId) {
      setSelector({ appDid, upstreamId });
    }
  }, []);
  if (loading) return <output className="block">Loading session…</output>;
  if (!isLoggedIn) return <p role="alert">Sign in with your personal member session to manage app upstream connections.</p>;
  function select(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = event.currentTarget.elements;
    setSelector({
      appDid: (fields.namedItem('appDid') as HTMLInputElement).value.trim(),
      upstreamId: (fields.namedItem('upstreamId') as HTMLInputElement).value.trim(),
    });
  }
  return <div className="mx-auto max-w-2xl">
    <a href="/connections" className="text-amber-400">← Connections</a>
    <h1 className="my-4 text-3xl font-bold">App upstream connections</h1>
    <p className="mb-5 text-gray-400">Review the destination and exact calls an app declares before sealing your own key. Personal member sessions only.</p>
    <form onSubmit={select} className="space-y-4">
      <label className="block text-sm"><span className="block">App DID</span>
        <input name="appDid" defaultValue={selector?.appDid ?? ''} required maxLength={256} pattern="did:[a-z0-9]+:[a-zA-Z0-9._:\-]+" className={fieldClass} />
      </label>
      <label className="block text-sm"><span className="block">Upstream ID</span>
        <input name="upstreamId" defaultValue={selector?.upstreamId ?? ''} required maxLength={64} pattern="[a-z][a-z0-9\-]{0,63}" className={fieldClass} />
      </label>
      <button type="submit" className={buttonClass}>Review upstream</button>
    </form>
    {selector && <UpstreamConnection key={JSON.stringify(selector)} selector={selector} />}
    <p className="mt-8 text-sm text-gray-400">Postman MCP uses a separate connection (provider external-mcp-postman, primary slot), not an app destination-bound slot. This page does not change or disconnect that separate connection.</p>
  </div>;
}
