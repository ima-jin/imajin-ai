'use client';

import { useEffect, useState } from 'react';
import { getActingAs } from '@imajin/ui/server';
import type { ConnectorEntry } from '@/src/lib/kernel/connector-registry';
import { isOrgScope } from '@/src/lib/kernel/connection-principal-policy';
import { ConnectorDetail } from './ConnectorDetail';
import OrgConnectorSection from './OrgConnectorSection';
import { GithubInstallationConnection } from './GithubInstallationConnection';

/** Resolve mode before mounting any credential section; never read session DID/handle. */
export function ActingConnectorDetail({ entry }: Readonly<{ entry: ConnectorEntry }>) {
  const [context, setContext] = useState<{ orgDid: string | null; human: boolean } | null>(null);
  useEffect(() => {
    let cancelled = false;
    let revision = 0;
    const sync = async () => {
      const current = ++revision;
      setContext(null);
      const orgDid = getActingAs();
      if (!orgDid) { setContext({ orgDid: null, human: false }); return; }
      try {
        const response = await fetch('/auth/api/session', { cache: 'no-store' });
        const session = response.ok ? await response.json() : null;
        if (!cancelled && current === revision) setContext({
          orgDid, human: session?.scope === 'actor' && session?.subtype === 'human',
        });
      } catch {
        if (!cancelled && current === revision) setContext({ orgDid, human: false });
      }
    };
    void sync();
    globalThis.addEventListener('imajin:acting-as-changed', sync);
    return () => { cancelled = true; globalThis.removeEventListener('imajin:acting-as-changed', sync); };
  }, []);
  if (!context) return <p className="text-gray-400">Loading connector context…</p>;
  if (context.orgDid && entry.id === 'github') return <ActingGithubDetail key={context.orgDid}
    entry={entry} actingDid={context.orgDid} humanSession={context.human} />;
  if (context.orgDid && (entry.ingestionPattern === 'native' || entry.credentialUi?.form === 'tailscale-oauth')) return <ConnectorDetail
    key={context.orgDid} entry={entry} mode={{
      kind: 'org', orgDid: context.orgDid, canManage: context.human, members: [], statusUnavailable: false,
    }} />;
  const serviceKey = !entry.backendPending && ['static-secret', 'token-paste'].includes(entry.ingestionPattern);
  if (context.orgDid && serviceKey) return <OrgConnectorSection key={context.orgDid}
    orgDid={context.orgDid} humanSession={context.human} connectorId={entry.id} />;
  return <ConnectorDetail key={context.orgDid ?? 'personal'} entry={entry} />;
}

function ActingGithubDetail({ entry, actingDid, humanSession }: Readonly<{
  entry: ConnectorEntry; actingDid: string; humanSession: boolean;
}>) {
  const [identity, setIdentity] = useState<{ did: string; state: 'org' | 'personal' | 'error' } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    async function resolveIdentity() {
      try {
        const response = await fetch(`/auth/api/identity/${encodeURIComponent(actingDid)}`, {
          cache: 'no-store', signal: controller.signal,
        });
        if (!response.ok) throw new Error('Identity read failed');
        const data = await response.json();
        if (data.did !== actingDid || typeof data.scope !== 'string') throw new Error('Identity mismatch');
        if (!controller.signal.aborted) setIdentity({ did: actingDid, state: isOrgScope(data.scope) ? 'org' : 'personal' });
      } catch {
        if (!controller.signal.aborted) setIdentity({ did: actingDid, state: 'error' });
      }
    }
    void resolveIdentity();
    return () => controller.abort();
  }, [actingDid]);

  if (identity?.did !== actingDid) return <p className="text-gray-400">Loading connector context…</p>;
  if (identity.state === 'error') return <p role="alert" className="text-red-400">Unable to load GitHub connector identity.</p>;
  if (identity.state === 'personal') return <ConnectorDetail entry={entry} />;
  return <GithubInstallationConnection orgDid={actingDid} humanSession={humanSession} />;
}
