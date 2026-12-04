import { NextRequest, NextResponse } from 'next/server';
import { renderFormToken } from '@/src/lib/public-form-guard';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

export async function GET(request: NextRequest) {
  const scope = request.nextUrl.searchParams.get('scope');
  if (scope !== 'subscribe' && scope !== 'profile-register') {
    return NextResponse.json({ error: 'Unknown form' }, { status: 400, headers });
  }
  try {
    return NextResponse.json({ token: await renderFormToken(scope) }, { headers });
  } catch {
    return NextResponse.json({ error: 'Form unavailable' }, { status: 503, headers });
  }
}
