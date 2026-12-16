import { NextRequest, NextResponse } from 'next/server';
import { employeeBindingCaller } from '@/src/lib/auth/employee-binding-caller';
import { listEmployeeAgents } from '@/src/lib/auth/agent-employee-binding';

export async function GET(request: NextRequest) {
  const auth = await employeeBindingCaller(request);
  if ('errorResponse' in auth) return auth.errorResponse;
  try {
    return NextResponse.json({ employeeDid: auth.actor.id, agents: await listEmployeeAgents(auth.actor.id) },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Unable to list employee agents' }, { status: 503 });
  }
}
