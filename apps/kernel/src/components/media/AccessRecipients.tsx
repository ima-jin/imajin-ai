'use client';

import { useCallback, useEffect, useState } from 'react';
import { ConnectionPicker } from '@imajin/ui';
import type { FairManifestV11 } from '@imajin/fair';
import { EmailInvitePanel, type EmailInviteResult } from '../connections/EmailInvitePanel';
import { parseAccessRecipient, type RecipientOutcome } from '@/src/lib/media/grant-recipients';
import type { AccessRecipientRow } from '@/src/lib/media/access-recipients';

export function AccessRecipients({ assetId, currentDid, connectionsUrl, onManifest }: Readonly<{
  assetId: string;
  currentDid?: string;
  connectionsUrl: string;
  onManifest: (manifest: FairManifestV11) => void;
}>) {
  const [rows, setRows] = useState<AccessRecipientRow[]>([]);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState('');
  const [note, setNote] = useState('');
  const [delivery, setDelivery] = useState<'email' | 'link'>('email');
  const [result, setResult] = useState<EmailInviteResult | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const endpoint = `/media/api/assets/${encodeURIComponent(assetId)}/grants`;
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch(endpoint, { credentials: 'include', signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Unable to load recipients');
      if (!signal?.aborted) { setRows(data.recipients); setError(''); }
    } catch (error_) {
      if (!signal?.aborted) setError(error_ instanceof Error ? error_.message : 'Unable to load recipients');
    }
  }, [endpoint]);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const reload = () => { void refresh(controller.signal); };
    globalThis.addEventListener('focus', reload);
    return () => { controller.abort(); globalThis.removeEventListener('focus', reload); };
  }, [refresh, currentDid]);

  async function change(recipient: string, revoke = false) {
    if (busy) return;
    setError('');
    try {
      parseAccessRecipient(recipient);
      if (!revoke && rows.some(row => row.value === recipient || row.did === recipient)) throw new Error('This recipient already has access');
      setBusy(true);
      const response = await fetch(endpoint, {
        method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'recipients', recipient, revoke, delivery, note }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Recipients could not be saved');
      setRows(data.rows);
      onManifest(data.fairManifest);
      setValue('');
      const outcome = data.recipients as RecipientOutcome | undefined;
      const invite = outcome?.invited[0];
      if (invite) {
        const emailResult: EmailInviteResult = invite.emailSent
          ? { type: 'success' }
          : { type: 'email-failed', url: invite.url, code: invite.code };
        setResult(invite.delivery === 'link'
          ? { type: 'link', url: invite.url, code: invite.code }
          : emailResult);
      }
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Recipients could not be saved');
    } finally { setBusy(false); }
  }

  function addInput() {
    try {
      const entry = parseAccessRecipient(value);
      if (typeof entry === 'string') { void change(entry); return; }
      if (rows.some(row => row.value.toLowerCase() === entry.email)) throw new Error('This recipient already has access');
      setEmail(entry.email); setResult(null); setError('');
    } catch (error_) { setError(error_ instanceof Error ? error_.message : 'Enter a DID, connection, or email'); }
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-400">Shared with</p>
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
      {rows.map(row => (
        <div key={row.value} className="flex items-center gap-2 text-xs">
          <span title={row.did} className="flex-1 truncate text-gray-200">{row.name}</span>
          <span className="text-amber-300">{row.status}</span>
          <button type="button" disabled={busy} onClick={() => { void change(row.value, true); }}
            className="text-red-400 disabled:opacity-50" aria-label={`Revoke ${row.name}`}>Revoke</button>
        </div>
      ))}
      <div className="flex gap-2">
        <input aria-label="Recipient" value={value} onChange={event => setValue(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addInput(); } }}
          placeholder="DID or email" disabled={busy}
          className="min-w-0 flex-1 bg-black/30 border border-gray-700 rounded p-2 text-xs" />
        <button type="button" disabled={busy || !value.trim()} onClick={addInput}
          className="text-xs text-orange-400 disabled:opacity-50">Add</button>
      </div>
      <ConnectionPicker connectionsUrl={connectionsUrl} identityKey={currentDid}
        excludeDids={rows.flatMap(row => row.did ? [row.did] : [])}
        onSelect={connection => { void change(connection.did); }} disabled={busy} />
      {(email || result) && <EmailInvitePanel limitReached={false} emailResult={result}
        inviteEmail={email} setInviteEmail={setEmail} emailNote={note} setEmailNote={setNote}
        delivery={delivery} onDeliveryChange={setDelivery} sendingEmail={busy} copiedCode={copied}
        onSend={() => { void change(email); }} onCancel={() => { setEmail(''); setResult(null); }}
        onReset={() => { setResult(null); setEmail(''); setNote(''); }}
        onCopy={(url, code) => { navigator.clipboard.writeText(url).then(() => setCopied(code)).catch(() => setError('Unable to copy link')); }} />}
    </div>
  );
}
