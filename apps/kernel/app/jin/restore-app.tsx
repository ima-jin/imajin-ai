'use client';

import { useEffect, useRef, useState } from 'react';
import type { RegisteredApp } from '@/src/lib/apps/registered-apps';
import { approvalCardAnchorId, requestApprovalsRefresh } from './approval-anchor';

const RESTORE_ERROR = 'Restore could not be proposed. Refresh before trying again.';

async function restoreFailure(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  return body && typeof body === 'object' && 'error' in body
    && typeof body.error === 'string' && body.error.trim() ? body.error : RESTORE_ERROR;
}

export function RestoreApp({ app, onUnauthorized }: Readonly<{ app: RegisteredApp; onUnauthorized: () => void }>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [proposalId, setProposalId] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const restore = async () => {
    if (request.current || proposalId) return;
    if (!globalThis.confirm(`Restore ${app.name}? This proposes reinstating the same app identity. Nothing changes until you countersign in Operator approvals. Its history will be kept.`)) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true); setError('');
    try {
      const response = await fetch(`/api/admin/registry/apps/${encodeURIComponent(app.id)}/reinstate`, {
        method: 'POST', credentials: 'include', signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        const reason = await restoreFailure(response);
        if (controller.signal.aborted) return;
        setError(reason);
        if (response.status === 401 || response.status === 403) onUnauthorized();
        return;
      }
      const body: unknown = await response.json();
      if (controller.signal.aborted) return;
      if (!body || typeof body !== 'object' || !('proposalId' in body)
        || typeof body.proposalId !== 'string' || !body.proposalId) throw new Error('Invalid proposal');
      setProposalId(body.proposalId);
      requestApprovalsRefresh();
    } catch {
      if (!controller.signal.aborted) setError(RESTORE_ERROR);
    } finally {
      if (!controller.signal.aborted) { request.current = null; setBusy(false); }
    }
  };
  return <div>
    <button type="button" disabled={busy || !!proposalId} onClick={() => void restore()}
      className="min-h-11 border border-gray-700 px-3 text-amber-300 disabled:opacity-50">
      {busy ? 'Proposing…' : 'Restore'}
    </button>
    {proposalId && <output className="block py-2 text-amber-300">
      Proposal pending — nothing changes until you countersign in{' '}
      <a className="underline" href={`#${approvalCardAnchorId(proposalId)}`}>Operator approvals</a>.
    </output>}
    {error && <p role="alert" className="text-red-400">{error}</p>}
  </div>;
}
