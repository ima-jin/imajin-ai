import type { NextRequest } from 'next/server';
import { corsHeaders } from '@/src/lib/kernel/cors';
import { warpActingDid } from '@/src/lib/warp/route-context';
import { warpErrorResponse } from '@/src/lib/warp/route-errors';
import { getWarpEnvironment } from '@/src/lib/warp/environments';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const cors = corsHeaders(request);
  const acting = await warpActingDid(request, cors);
  if ('response' in acting) return acting.response;
  const { id } = await props.params;
  try {
    return await getWarpEnvironment(acting.did, id, cors, acting.caller);
  } catch (error) {
    return warpErrorResponse(error, cors);
  }
}

export { corsOptions as OPTIONS } from '@/src/lib/kernel/cors';
