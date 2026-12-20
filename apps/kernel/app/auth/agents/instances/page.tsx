import { headers } from 'next/headers';
import { requireBusinessViewer } from '@/src/lib/auth/business-instances';
import BusinessAgents from './business-agents';

export default async function BusinessAgentsPage({
  searchParams,
}: Readonly<{ searchParams: Promise<{ orgDid?: string }> }>) {
  const { orgDid } = await searchParams;
  const url = new URL('https://kernel.local/auth/agents/instances');
  if (orgDid) url.searchParams.set('orgDid', orgDid);
  const viewer = await requireBusinessViewer(new Request(url, { headers: await headers() }));
  if ('error' in viewer) return <p role="alert" className="p-8 text-red-400">{viewer.error}</p>;
  return <BusinessAgents key={viewer.ownerDid} ownerDid={viewer.ownerDid} />;
}
