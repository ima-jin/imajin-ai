import { NextRequest, NextResponse } from 'next/server';
import { corsHeaders } from '@/src/lib/kernel/cors';
import { approvalRetirementSchema, retireSignerApproval } from '@/src/lib/notify/approval-retirement';

/** Signature-authenticated, not an operator decision and never an execution callback. */
export async function POST(request: NextRequest) {
  const headers = { ...corsHeaders(request), 'Cache-Control': 'no-store' };
  let body: unknown;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400, headers });
  }
  const parsed = approvalRetirementSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid signed retirement report' }, { status: 400, headers });
  try {
    const result = await retireSignerApproval(parsed.data);
    return NextResponse.json(result, { status: result.ok ? 200 : result.status, headers });
  } catch {
    return NextResponse.json({ error: 'Signed retirement unavailable' }, { status: 503, headers });
  }
}

export { corsOptions as OPTIONS } from '@/src/lib/kernel/cors';
