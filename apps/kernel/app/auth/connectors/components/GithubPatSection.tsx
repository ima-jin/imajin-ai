'use client';

import { useEffect, useState } from 'react';
import { getActingAs } from '@imajin/ui/server';
import { connectionSlot } from '@/src/lib/kernel/connection-slots';

interface PatLabel { label: string; audienceDid: string }
const endpoint = '/github/api/pats';
const inputClass = 'block w-full rounded-lg border border-white/20 bg-black/30 px-3 py-2 text-sm text-white';
const buttonClass = 'rounded-lg border border-white/20 px-3 py-2 text-sm text-gray-200 hover:bg-white/10 disabled:opacity-50';

export function GithubPatSection() {
  const [context, setContext] = useState<{ actingDid: string | null; pats: PatLabel[] } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let revision = 0;
    const sync = async () => {
      const current = ++revision;
      setContext(null);
      setError('');
      setNotice('');
      const actingDid = getActingAs();
      try {
        const response = await fetch(endpoint, {
          cache: 'no-store', headers: actingDid ? { 'X-Acting-As': actingDid } : {},
        });
        if (!response.ok) return;
        const data = await response.json();
        if (current === revision) setContext({ actingDid, pats: data.pats });
      } catch { /* Custody controls stay hidden when owner authority is unavailable. */ }
    };
    void sync();
    globalThis.addEventListener('imajin:acting-as-changed', sync);
    return () => { revision++; globalThis.removeEventListener('imajin:acting-as-changed', sync); };
  }, []);

  async function seal(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!context || busy) return;
    const form = event.currentTarget;
    const tokenInput = form.elements.namedItem('token') as HTMLInputElement;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const labelInput = form.elements.namedItem('label') as HTMLInputElement;
      const label = connectionSlot(labelInput.value);
      // Uncontrolled and write-only: no token in React state, even on failure.
      const pending = fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(context.actingDid ? { 'X-Acting-As': context.actingDid } : {}) },
        body: JSON.stringify({ label, token: tokenInput.value }),
      });
      tokenInput.value = '';
      const response = await pending;
      if (!response.ok) throw new Error('seal');
      const data = await response.json() as PatLabel;
      if (getActingAs() !== context.actingDid) return;
      setContext(current => current && ({
        ...current, pats: [...current.pats.filter(pat => pat.label !== data.label), { label: data.label, audienceDid: data.audienceDid }],
      }));
      setNotice(`Sealed PAT audience: ${data.audienceDid}`);
      form.reset();
    } catch {
      setError('Could not seal PAT. Use a valid label and try again.');
    } finally { tokenInput.value = ''; setBusy(false); }
  }

  async function remove(pat: PatLabel) {
    if (!context || busy || !window.confirm(`Remove PAT "${pat.label}"? All credentials and grants in this GitHub connection slot will be revoked; history is retained.`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const removal = pat.label === 'primary' ? '' : '&remove=true';
      const response = await fetch(`/github/api/disconnect?slot=${encodeURIComponent(pat.label)}${removal}`, {
        method: 'POST', headers: context.actingDid ? { 'X-Acting-As': context.actingDid } : {},
      });
      if (!response.ok) throw new Error('remove');
      if (getActingAs() !== context.actingDid) return;
      setContext(current => current && ({ ...current, pats: current.pats.filter(item => item.label !== pat.label) }));
      setNotice(`Removed PAT: ${pat.label}`);
    } catch { setError('Could not remove PAT. Try again.'); }
    finally { setBusy(false); }
  }

  if (!context) return null;
  return (
    <section aria-label="Fine-grained GitHub PATs" className="mt-6 space-y-4 rounded-xl border border-white/10 bg-white/5 p-4 sm:p-6">
      <h2 className="text-lg font-semibold text-white">Add a fine-grained PAT</h2>
      <p className="text-sm text-gray-400">OAuth is the primary connection. For least-privilege agent access, seal a separate fine-grained PAT with only the repositories and permissions it needs.</p>
      <form onSubmit={event => { void seal(event); }} className="space-y-3">
        <label className="block text-sm text-gray-300">
          <span className="block">PAT label</span>
          <input name="label" required maxLength={64} pattern="[a-z0-9][a-z0-9_\-]{0,63}" disabled={busy} className={inputClass} />
        </label>
        <p className="text-xs text-gray-400">Use 1–64 lowercase letters, numbers, hyphens or underscores. Use a separate slot to avoid sharing its disconnect lifecycle with OAuth.</p>
        <label className="block text-sm text-gray-300">
          <span className="block">Fine-grained token</span>
          <input name="token" type="password" required maxLength={4096} autoComplete="off" spellCheck={false} disabled={busy} className={inputClass} />
        </label>
        <button type="submit" disabled={busy} className={buttonClass}>{busy ? 'Saving…' : 'Seal PAT'}</button>
      </form>
      <ul aria-label="Sealed PATs" className="space-y-3">
        {context.pats.map(pat => <li key={pat.label} className="space-y-1">
          <p className="break-all text-sm text-white">{pat.label}</p>
          <p className="break-all font-mono text-xs text-gray-400">{pat.audienceDid}</p>
          <button type="button" disabled={busy} className={buttonClass} onClick={() => { void remove(pat); }} aria-label={`Remove PAT ${pat.label}`}>Remove</button>
        </li>)}
      </ul>
      {context.pats.length === 0 && <p className="text-sm text-gray-400">No sealed PATs.</p>}
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      {notice && <output className="block break-all text-sm text-amber-300">{notice}</output>}
    </section>
  );
}
