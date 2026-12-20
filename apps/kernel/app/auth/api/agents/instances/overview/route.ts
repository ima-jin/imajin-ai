import { NextResponse } from 'next/server';
import { requireBusinessViewer } from '@/src/lib/auth/business-instances';
import { listInstances } from '@/src/lib/auth/instance-registry';
import { readInstanceSpend } from '@/src/lib/usage/summary';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  try {
    const viewer = await requireBusinessViewer(request);
    if ('error' in viewer) return NextResponse.json({ error: viewer.error }, { status: viewer.status, headers });
    const instances = await listInstances(viewer.ownerDid);
    const spend = await readInstanceSpend(viewer.ownerDid, instances.map(instance => instance.agentDid));
    return NextResponse.json({
      ...viewer, currency: 'USD',
      instances: instances.map(instance => ({
        ...instance, spend: spend.get(instance.agentDid) ?? { usd: 0, unpriced: 0 },
      })),
    }, { headers });
  } catch {
    return NextResponse.json({ error: 'Instance overview unavailable' }, { status: 503, headers });
  }
}
