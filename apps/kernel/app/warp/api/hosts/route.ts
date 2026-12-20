import { NextResponse, type NextRequest } from 'next/server';
import { resolveNativeConnectorOwner } from '@/src/lib/kernel/native-connector-owner';
import { externalConnectionBody } from '@/src/lib/kernel/external-mcp-route';
import { corsHeaders } from '@/src/lib/kernel/cors';
import { readWorkerHosts, writeWorkerHosts } from '@/src/lib/warp/hosts';
import { warpErrorResponse } from '@/src/lib/warp/route-errors';

/** Registration is human owner/org-admin management, never runtime-agent authority. */
async function manage(request: NextRequest, write: boolean) {
  const headers = { ...corsHeaders(request), 'Cache-Control': 'no-store' };
  const owner = await resolveNativeConnectorOwner(request);
  if (!owner.ok) return NextResponse.json({ error: owner.error }, { status: owner.status, headers });
  try {
    if (!write) return NextResponse.json({ hosts: await readWorkerHosts(owner.ownerDid) }, { headers });
    const body = await externalConnectionBody(request) as { hosts?: unknown } | null;
    const hosts = await writeWorkerHosts(owner.ownerDid, body?.hosts);
    return NextResponse.json({ hosts }, { headers });
  } catch (error) {
    return warpErrorResponse(error, headers);
  }
}

export const GET = (request: NextRequest) => manage(request, false);
export const PUT = (request: NextRequest) => manage(request, true);
export { corsOptions as OPTIONS } from '@/src/lib/kernel/cors';
