import { NextRequest, NextResponse } from 'next/server';
import { requireAppAuth } from '@imajin/auth';
import { controlAccess } from '@/src/lib/auth/control-access';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

/** No owner/user selectors, internal credentials, or caller-supplied identity headers. */
export async function GET(request: NextRequest) {
  if (!request.headers.get('authorization')?.startsWith('Bearer ')) {
    return NextResponse.json({ error: 'App token required' }, { status: 401, headers });
  }
  try {
    const result = await requireAppAuth(request, { scope: 'identity:read', service: 'auth' });
    if ('error' in result) {
      return NextResponse.json({ error: result.error }, { status: result.status, headers });
    }
    const did = await controlAccess(result.appAuth);
    return did
      ? NextResponse.json({ did }, { headers })
      : NextResponse.json({ error: 'Control UI access refused' }, { status: 403, headers });
  } catch {
    return NextResponse.json({ error: 'Control UI authorization unavailable' }, { status: 503, headers });
  }
}
