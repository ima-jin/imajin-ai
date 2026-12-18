'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ConnectionSlots, slotRoute, useConnectionSlot, useRefreshConnections } from './ConnectionSlots';
import { sectionHeaders } from './ConnectorMode';
import type { VaultFieldStatus } from '@/src/lib/vault/field-status';
import { useSlotConfirmation } from './SlotGrants';

interface Status { ownerDid: string; slot: string; credentialStatus: VaultFieldStatus; activeScopes: string[]; canManage: boolean }
const inputClass = 'mt-1 w-full rounded-lg border border-white/20 bg-black/30 px-3 py-2 text-sm text-white';
const buttonClass = 'rounded-lg border border-white/20 px-4 py-2 text-sm text-white hover:bg-white/10 disabled:opacity-50';

function installationLabel(status: Status | null): string {
  if (!status) return 'Loading installation…';
  if (status.credentialStatus === 'ready') return 'Installation: Connected';
  if (status.credentialStatus === 'pending-grant') return 'Installation: Awaiting custody approval';
  if (status.credentialStatus === 'unverifiable') return 'Installation: Credential verification unavailable';
  return 'Installation: Not connected';
}

async function readStatus(orgDid: string, slot: string): Promise<Status> {
  const response = await fetch(slotRoute('/github/api/installations', slot), {
    headers: sectionHeaders(orgDid), cache: 'no-store',
  });
  if (!response.ok) throw new Error('Organization installation unavailable. A current human GitHub-service owner or admin is required.');
  const status: Status = await response.json();
  if (status.ownerDid !== orgDid || status.slot !== slot || status.canManage !== true
    || !Array.isArray(status.activeScopes)
    || !['ready', 'absent', 'pending-grant', 'unverifiable'].includes(status.credentialStatus)) {
    throw new Error('Organization installation status unavailable.');
  }
  return status;
}

function InstallationForm({ orgDid }: Readonly<{ orgDid: string }>) {
  const slot = useConnectionSlot();
  const refreshConnections = useRefreshConnections();
  const confirmSlot = useSlotConfirmation();
  const form = useRef<HTMLFormElement>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [scopes, setScopes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const refresh = useCallback(async () => {
    const next = await readStatus(orgDid, slot);
    setStatus(next);
    setScopes(next.activeScopes);
    refreshConnections();
  }, [orgDid, slot, refreshConnections]);
  useEffect(() => {
    let active = true;
    const mountedForm = form.current;
    void readStatus(orgDid, slot).then(next => {
      if (!active) return;
      setStatus(next);
      setScopes(next.activeScopes);
    }).catch(() => { if (active) setError('Installation status unavailable. No credentials have been submitted.'); });
    return () => { active = false; mountedForm?.reset(); };
  }, [orgDid, slot]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await fetch('/github/api/installations', {
        method: 'POST', headers: sectionHeaders(orgDid),
        body: JSON.stringify({ slot, appId: fields.get('appId'), installationId: fields.get('installationId'),
          privateKeyPem: fields.get('privateKeyPem') }),
      });
      if (!response.ok) throw new Error('setup');
      await refresh();
      setNotice('Installation stored in the kernel. Enable connector scopes below, then grant this connection to your agents.');
    } catch { setError('Installation setup unavailable. Check your org-admin access and App installation, then try again.'); }
    finally { form.current?.reset(); setBusy(false); }
  }

  function toggleScope(scope: string, checked: boolean) {
    setScopes(current => checked ? [...current, scope] : current.filter(value => value !== scope));
  }

  async function saveScopes() {
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await fetch(slotRoute('/github/api/scope-manifest', slot), {
        method: 'POST', headers: sectionHeaders(orgDid), body: JSON.stringify({ scopes }),
      });
      if (!response.ok) throw new Error('scope');
      await refresh();
      setNotice('Connector scopes saved for this organization connection.');
    } catch { setError('Connector scopes could not be saved. The installation remains stored.'); }
    finally { setBusy(false); }
  }

  async function disconnect() {
    setBusy(true); setError(''); setNotice('');
    try {
      if (!await confirmSlot(`Disconnect the GitHub installation for ${orgDid}, slot ${slot}? Its next call will be refused.`)) return;
      const response = await fetch(slotRoute('/github/api/disconnect', slot), { method: 'POST', headers: sectionHeaders(orgDid) });
      if (!response.ok) throw new Error('disconnect');
      await refresh();
      setNotice('Organization installation disconnected.');
    } catch { setError('Installation could not be disconnected. Try again.'); }
    finally { setBusy(false); }
  }

  return <section aria-label="GitHub App installation" className="space-y-4 rounded-xl border border-white/10 bg-white/5 p-4 sm:p-6">
    <h2 className="text-lg font-semibold text-white">GitHub App installation</h2>
    <p className="break-all text-sm text-gray-300">Organization: {orgDid} · Slot: {slot}</p>
    <p className="text-sm text-gray-400">The organization chooses repositories and permissions in GitHub. App credentials stay sealed in the kernel; installation tokens never reach an agent box.</p>
    <output className="block text-sm text-gray-300">
      {installationLabel(status)}
    </output>
    <form ref={form} onSubmit={submit} className="space-y-3" aria-label="Connect organization installation">
      <fieldset disabled={busy || !status} className="space-y-3">
        <label className="block text-sm text-gray-300"><span>App ID</span>
          <input name="appId" required pattern="[1-9][0-9]{0,19}" autoComplete="off" className={inputClass} />
        </label>
        <label className="block text-sm text-gray-300"><span>Installation ID</span>
          <input name="installationId" required pattern="[1-9][0-9]{0,19}" autoComplete="off" className={inputClass} />
        </label>
        <label className="block text-sm text-gray-300"><span>App private key (PEM)</span>
          <textarea name="privateKeyPem" required maxLength={16384} rows={4} autoComplete="off" spellCheck={false} className={`${inputClass} font-mono`} />
        </label>
        <p className="text-xs text-gray-400">Enter the App key from your operator workstation only. It is write-only and cleared after every submission.</p>
        <button type="submit" className={buttonClass}>{busy ? 'Working…' : 'Connect GitHub App installation'}</button>
      </fieldset>
    </form>
    <fieldset disabled={busy || !status || !['ready', 'pending-grant'].includes(status.credentialStatus)} className="space-y-3 border-t border-white/10 pt-4">
      <legend className="text-sm font-medium text-white">Connector scopes</legend>
      {['github:read', 'github:write'].map(scope => <label key={scope} className="flex items-center gap-2 text-sm text-gray-300">
        <input type="checkbox" checked={scopes.includes(scope)} onChange={event => toggleScope(scope, event.target.checked)} />{scope}
      </label>)}
      <p className="text-xs text-gray-400">These enable connector delegation; GitHub alone decides what the installation permits.</p>
      <button type="button" onClick={() => { void saveScopes(); }} className={buttonClass}>Save connector scopes</button>
    </fieldset>
    <p className="break-all text-xs text-gray-400">Agent grant audience: <code>{`did:imajin:github-installation:${slot}`}</code></p>
    {status && status.credentialStatus !== 'absent' && <button type="button" disabled={busy}
      onClick={() => { void disconnect(); }} className={buttonClass}>Disconnect installation</button>}
    {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    {notice && <output className="block text-sm text-green-400">{notice}</output>}
  </section>;
}

/** Resolve live management authority before mounting any slot mutation or credential control. */
export function GithubInstallationConnection({ orgDid, humanSession }: Readonly<{ orgDid: string; humanSession: boolean }>) {
  const [authorizedOrg, setAuthorizedOrg] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!humanSession) return;
    let active = true;
    void readStatus(orgDid, 'primary').then(() => { if (active) setAuthorizedOrg(orgDid); })
      .catch(() => { if (active) setError('Only a current human organization owner or admin with GitHub-service access can connect an installation.'); });
    return () => { active = false; };
  }, [orgDid, humanSession]);
  if (!humanSession) return <p className="text-gray-400">A direct human org-admin session is required to connect a GitHub App installation.</p>;
  if (error) return <p role="alert" className="text-red-400">{error}</p>;
  if (authorizedOrg !== orgDid) return <p className="text-gray-400">Checking organization installation access…</p>;
  return <Suspense fallback={<p className="text-gray-400">Loading connections…</p>}>
    <ConnectionSlots connectorId="github" actingDid={orgDid}>{() => <InstallationForm orgDid={orgDid} />}</ConnectionSlots>
  </Suspense>;
}
