import { NextRequest, NextResponse } from 'next/server';
import { createLogger } from '@imajin/logger';
import { corsHeaders, corsOptions } from '@/src/lib/kernel/cors';
import { coverageAllowsPublication } from '@/src/lib/usage/cost-publication';
import { readCostToDate } from '@/src/lib/usage/cost-to-date';

const log = createLogger('kernel:usage-cost-to-date');
export const dynamic = 'force-dynamic';

export function OPTIONS(request: NextRequest) {
  return corsOptions(request);
}

/** Public only for the explicitly audited principal; cookies/acting-as confer nothing. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ did: string }> }) {
  const headers = { ...corsHeaders(request), 'Cache-Control': 'no-store' };
  const { did } = await params;
  if (!/^did:imajin:[A-Za-z0-9_-]{1,128}$/.test(did)) {
    return NextResponse.json({ error: 'Invalid DID' }, { status: 400, headers });
  }
  if (!coverageAllowsPublication(did)) {
    return NextResponse.json({ error: 'Public cost publication is not enabled' }, { status: 404, headers });
  }
  try {
    const result = await readCostToDate(did);
    if (!result) {
      return NextResponse.json({ error: 'No daily rollups available' }, { status: 404, headers });
    }
    return NextResponse.json(result, { headers });
  } catch {
    log.error({}, 'Public cost projection unavailable');
    return NextResponse.json({ error: 'Cost to date unavailable' }, { status: 503, headers });
  }
}
