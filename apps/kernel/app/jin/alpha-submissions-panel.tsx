'use client';

import { SummaryCard } from '@imajin/ui';

import { useEffect, useRef, useState } from 'react';
import { getActingAsHeaders } from '@imajin/ui/server';
import { ALPHA_CHOICES, isAlphaIntent, type AlphaSubmissionsPage } from '@/src/lib/alpha/contract';
import { JinList, JinListPages } from './jin-list';

function isPage(body: unknown): body is AlphaSubmissionsPage {
  if (!body || typeof body !== 'object' || !('submissions' in body) || !('hasMore' in body)) return false;
  return typeof body.hasMore === 'boolean' && Array.isArray(body.submissions) && body.submissions.every(row =>
    row && ['id', 'name', 'email', 'company', 'purpose', 'createdAt'].every(field => typeof row[field] === 'string')
    && isAlphaIntent(row.intent) && Number.isFinite(Date.parse(row.createdAt)));
}

export function AlphaSubmissionsPanel() {
  const [intent, setIntent] = useState('');
  const [showSpam, setShowSpam] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<AlphaSubmissionsPage | null>(null);
  const [error, setError] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const scopeChanged = () => {
      request.current?.abort();
      setPage(null); setError(false); setOffset(0); setSelected([]); setRevision(value => value + 1);
    };
    const storageChanged = (event: StorageEvent) => {
      if (event.key === null || event.key === 'imajin:acting-as') scopeChanged();
    };
    globalThis.addEventListener('imajin:session-changed', scopeChanged);
    globalThis.addEventListener('imajin:acting-as-changed', scopeChanged);
    globalThis.addEventListener('storage', storageChanged);
    return () => {
      globalThis.removeEventListener('imajin:session-changed', scopeChanged);
      globalThis.removeEventListener('imajin:acting-as-changed', scopeChanged);
      globalThis.removeEventListener('storage', storageChanged);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    setPage(null); setError(false); setSelected([]); setActionError('');
    const query = new URLSearchParams({ offset: String(offset) });
    if (intent) query.set('intent', intent);
    if (showSpam) query.set('showSpam', 'true');
    async function load() {
      try {
        const response = await fetch(`/jin/api/alpha-submissions?${query}`, {
          credentials: 'include', cache: 'no-store', headers: getActingAsHeaders(), signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) { setPage(null); return; }
        if (!response.ok) throw new Error('Unavailable');
        const data: unknown = await response.json();
        if (!isPage(data)) throw new Error('Invalid response');
        if (!controller.signal.aborted) setPage(data);
      } catch {
        if (!controller.signal.aborted) { setPage(null); setError(true); }
      }
    }
    void load();
    return () => controller.abort();
  }, [intent, offset, revision, showSpam]);

  async function triage(ids: string[], action: 'mark_spam' | 'delete') {
    if (busy || ids.length === 0) return;
    if (action === 'delete' && !globalThis.confirm(`Permanently delete ${ids.length} alpha request(s)? This cannot be undone.`)) return;
    const currentScope = request.current;
    setBusy(true); setActionError('');
    try {
      const response = await fetch('/jin/api/alpha-submissions', {
        method: action === 'delete' ? 'DELETE' : 'PATCH', credentials: 'include',
        headers: { ...getActingAsHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }), signal: currentScope?.signal,
      });
      if (currentScope?.signal.aborted) return;
      if (response.status === 401 || response.status === 403) { setPage(null); setSelected([]); return; }
      if (!response.ok) throw new Error('Unavailable');
      setSelected([]); setOffset(0); setRevision(value => value + 1);
    } catch {
      if (!currentScope?.signal.aborted) setActionError('Could not update alpha requests. Refresh and try again.');
    } finally { setBusy(false); }
  }

  if (!page && !error) return null;
  return <SummaryCard title="Alpha requests" count={page?.submissions.length} needsAction={error} id="alpha-submissions" aria-label="Alpha requests" className="min-w-0 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <p className="text-xs text-gray-400">Newest first · private operator intake</p></div>
      <label className="text-xs text-gray-400">Request type{' '}
        <select className="ml-2 min-h-11 rounded border border-gray-700 bg-gray-900 px-2 text-gray-100"
          value={intent} onChange={event => { setIntent(event.target.value); setOffset(0); }}>
          <option value="">All requests</option>
          {ALPHA_CHOICES.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>
      </label>
      <button type="button" className="min-h-11 px-2 text-xs text-gray-400"
        onClick={() => setRevision(value => value + 1)}>Refresh alpha requests</button>
      <label className="text-xs text-gray-400 flex min-h-11 items-center gap-2">
        <input type="checkbox" checked={showSpam} onChange={event => { setShowSpam(event.target.checked); setOffset(0); }} />
        <span>Show suspected spam</span>
      </label>
    </div>
    {error && <p role="alert" className="text-sm text-red-300">Alpha requests unavailable. Refresh to try again.</p>}
    {actionError && <p role="alert" className="text-sm text-red-300">{actionError}</p>}
    {page && <>
      {page.submissions.length > 0 && <div className="flex flex-wrap min-h-11 items-center gap-4 text-sm">
        <label className="flex items-center gap-2"><input type="checkbox" aria-label="Select all alpha requests" disabled={busy}
          checked={selected.length === page.submissions.length}
          onChange={event => setSelected(event.target.checked ? page.submissions.map(row => row.id) : [])} /><span>Select all</span></label>
        <span>{selected.length} selected</span>
        <button type="button" disabled={busy || !selected.length} onClick={() => void triage(selected, 'mark_spam')}>Mark selected spam</button>
        <button type="button" disabled={busy || !selected.length} onClick={() => void triage(selected, 'delete')}>Delete selected</button>
      </div>}
      {page.submissions.length === 0 && <p className="text-sm text-gray-400">No matching alpha requests.</p>}
      <JinList>{page.submissions.map(row => <li key={row.id} className="min-w-0 rounded-lg border border-gray-800 p-3 [overflow-wrap:anywhere]">
        <div className="flex min-h-11 items-center gap-4 text-sm">
          <input type="checkbox" aria-label={`Select ${row.company}`} disabled={busy} checked={selected.includes(row.id)}
            onChange={event => setSelected(ids => event.target.checked ? [...ids, row.id] : ids.filter(id => id !== row.id))} />
          {row.status === 'suspected_spam' && <span className="text-amber-300">Suspected spam</span>}
          <button type="button" disabled={busy || row.status === 'suspected_spam'} onClick={() => void triage([row.id], 'mark_spam')}>Mark spam</button>
          <button type="button" disabled={busy} onClick={() => void triage([row.id], 'delete')}>Delete</button>
        </div>
        <details>
          <summary className="min-h-11 cursor-pointer py-2 text-sm">
            {row.company} · {ALPHA_CHOICES.find(choice => choice.value === row.intent)?.label}
            <time className="ml-3 text-xs text-gray-400" dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</time>
          </summary>
          <dl className="space-y-2 text-sm text-gray-300">
            <div><dt className="text-gray-500">Name</dt><dd>{row.name}</dd></div>
            <div><dt className="text-gray-500">Work email</dt><dd>{row.email}</dd></div>
            <div><dt className="text-gray-500">What will your agents do for people?</dt><dd className="whitespace-pre-wrap">{row.purpose}</dd></div>
          </dl>
        </details>
      </li>)}</JinList>
      <JinListPages label="Alpha request pages" offset={offset} hasMore={page.hasMore} onOffset={setOffset}
        newer="Newer requests" older="Older requests" />
    </>}
  </SummaryCard>;
}
