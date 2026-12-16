import { NextRequest, NextResponse } from 'next/server';
import { employeeBindingCaller } from '@/src/lib/auth/employee-binding-caller';
import { decideEmployeeBinding, parseBindingDecision } from '@/src/lib/auth/agent-employee-binding';
import { AgentLifecycleError } from '@/src/lib/auth/agent-lifecycle-error';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await employeeBindingCaller(request);
  if ('errorResponse' in auth) return auth.errorResponse;
  let raw: unknown;
  try { raw = await request.json(); }
  catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  try {
    const input = parseBindingDecision(raw);
    const { id } = await params;
    const result = await decideEmployeeBinding(id, auth.actor, input);
    const preparation = input.action === 'accept'
      ? await (await import('@/src/lib/auth/agent-provisioner')).prepareAcceptedProvision(id) : undefined;
    return NextResponse.json({ ...result, ...preparation },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AgentLifecycleError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: 'Unable to change employee binding' }, { status: 503 });
  }
}
