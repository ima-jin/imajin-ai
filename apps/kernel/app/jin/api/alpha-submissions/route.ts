import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@imajin/auth';
import { z } from 'zod';
import { getOperatorDid, isOperatorIdentity } from '@/src/lib/notify/operator-approvals';
import { isAlphaIntent } from '@/src/lib/alpha/contract';
import { listAlphaSubmissions, triageAlphaSubmissions } from '@/src/lib/alpha/store';
import { readAlphaBody } from '@/src/lib/alpha/read-body';

export const dynamic = 'force-dynamic';
const HEADERS = { 'Cache-Control': 'no-store' };

async function operatorGate(request: NextRequest) {
  const auth = await requireAuth(request);
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status, headers: HEADERS });
  const operator = await getOperatorDid();
  // Reuse the direct operator gate. Org act-as never grants operator access,
  // including when the personal session belongs to the node operator.
  if (!operator || auth.identity.actingAs || !isOperatorIdentity(auth.identity, operator)) {
    return NextResponse.json({ error: 'Node operator required in personal context' }, { status: 403, headers: HEADERS });
  }
  return operator;
}

export async function GET(request: NextRequest) {
  const operator = await operatorGate(request);
  if (typeof operator !== 'string') return operator;
  const intent = request.nextUrl.searchParams.get('intent');
  const spam = request.nextUrl.searchParams.get('showSpam');
  const offsetRaw = request.nextUrl.searchParams.get('offset') ?? '0';
  const offset = Number(offsetRaw);
  if ((spam !== null && spam !== 'true' && spam !== 'false')
    || (intent !== null && !isAlphaIntent(intent)) || !/^\d{1,9}$/.test(offsetRaw) || !Number.isSafeInteger(offset)) {
    return NextResponse.json({ error: 'Invalid intent or offset' }, { status: 400, headers: HEADERS });
  }
  try {
    return NextResponse.json(await listAlphaSubmissions(intent ?? undefined, offset, spam === 'true'), { headers: HEADERS });
  } catch {
    return NextResponse.json({ error: 'Alpha requests unavailable' }, { status: 503, headers: HEADERS });
  }
}

const mutation = z.object({ ids: z.array(z.uuid()).min(1).max(50) }).strict();
async function mutate(request: NextRequest, action: 'mark_spam' | 'delete') {
  const operator = await operatorGate(request);
  if (typeof operator !== 'string') return operator;
  const origin = request.headers.get('origin');
  if ((origin && origin !== request.nextUrl.origin)
    || !request.headers.get('content-type')?.startsWith('application/json')) {
    return NextResponse.json({ error: 'Same-origin JSON required' }, { status: 403, headers: HEADERS });
  }
  let body: unknown;
  try { body = await readAlphaBody(request); }
  catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400, headers: HEADERS }); }
  const parsed = mutation.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: 'Provide 1–50 request IDs' }, { status: 400, headers: HEADERS });
  try {
    const affected = await triageAlphaSubmissions([...new Set(parsed.data.ids)], action, operator);
    return NextResponse.json({ affected }, { headers: HEADERS });
  } catch {
    return NextResponse.json({ error: 'Could not update alpha requests' }, { status: 503, headers: HEADERS });
  }
}

export function PATCH(request: NextRequest) { return mutate(request, 'mark_spam'); }
export function DELETE(request: NextRequest) { return mutate(request, 'delete'); }
