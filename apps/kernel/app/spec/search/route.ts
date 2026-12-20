import { NextRequest, NextResponse } from 'next/server';
import { parse } from 'yaml';
import { GET as kernelSpec } from '@/app/api/spec/route';
import { resolveReachDiscovery } from '@/src/lib/auth/reach-discovery';
import { resolveReachRecipient } from '@/src/lib/access/reach-bearer';
import { reachOpenApi } from '@/src/lib/kernel/reach-openapi';
import { loadSearchSpecs, searchSpecSources } from '@/src/lib/kernel/spec-search';

export const dynamic = 'force-dynamic';

const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const query = params.get('q')?.trim();
  const reach = params.get('reach')?.trim();
  if (!query || query.length > 200) {
    return NextResponse.json({ error: 'q must contain 1 to 200 characters' }, { status: 400, headers });
  }
  if (params.has('reach') && (!reach || reach.length > 256)) {
    return NextResponse.json({ error: 'reach must contain 1 to 256 characters' }, { status: 400, headers });
  }
  try {
    let catalogue;
    if (reach) {
      const card = await resolveReachDiscovery(reach);
      const principal = card && await resolveReachRecipient(card.principalDid);
      if (!principal) {
        return NextResponse.json({ error: 'Reach recipient not found' }, { status: 404, headers });
      }
      catalogue = {
        sources: [{
          service: 'auth',
          endpoint: `/reach/${encodeURIComponent(principal.id)}/openapi.json`,
          document: reachOpenApi(principal.id, principal),
        }],
        unavailableServices: [],
      };
    } else {
      const root = kernelSpec();
      catalogue = await loadSearchSpecs({
        service: 'kernel', endpoint: '/spec', document: parse(await root.text()),
      });
    }
    const results = searchSpecSources(catalogue.sources, query);
    return NextResponse.json({
      query, count: results.length, results,
      unavailableServices: catalogue.unavailableServices,
    }, { headers });
  } catch {
    return NextResponse.json({ error: 'Spec search unavailable' }, { status: 503, headers });
  }
}

export function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...headers,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept',
    },
  });
}
