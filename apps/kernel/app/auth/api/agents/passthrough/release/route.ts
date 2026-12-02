import { NextResponse } from 'next/server';
import { authorizePassthroughAgent, approvedPassthroughRelease } from '@/src/lib/auth/passthrough-release';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const status = await authorizePassthroughAgent(request);
  if (status !== 200) return NextResponse.json({ error: 'Calling provisioned agent credential required' }, { status });
  try {
    const { release } = await approvedPassthroughRelease();
    return NextResponse.json(release, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Production-approved artifact unavailable' }, { status: 503 });
  }
}
