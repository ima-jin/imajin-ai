import { NextRequest, NextResponse } from 'next/server';
import { db, identities, agentProvisions } from '@/src/db';
import { requireAdmin } from '@imajin/auth';
import { and, eq, ne, or, isNotNull } from 'drizzle-orm';
import { suspendEmployeeAgents } from '@/src/lib/auth/agent-employee-binding';

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ did: string }> }
) {
  const session = await requireAdmin();
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { did } = await params;
  const decodedDid = decodeURIComponent(did);

  const result = await db.transaction(async tx => {
    const [identity] = await tx.select().from(identities).where(eq(identities.id, decodedDid)).limit(1).for('update');
    if (!identity) return null;
    const suspended = !identity.suspendedAt;
    if (!suspended && identity.subtype === 'agent') {
      const [held] = await tx.select({ id: agentProvisions.id }).from(agentProvisions).where(and(
        eq(agentProvisions.agentDid, decodedDid),
        or(ne(agentProvisions.bindingStatus, 'accepted'), isNotNull(agentProvisions.revokedAt)),
      )).limit(1);
      if (held) return { error: 'Employee binding must be accepted before resuming this agent', status: 409 };
    }
    if (suspended) await suspendEmployeeAgents(tx, decodedDid, session.id);
    await tx.update(identities).set({ suspendedAt: suspended ? new Date() : null, updatedAt: new Date() })
      .where(eq(identities.id, decodedDid));
    return { ok: true, suspended };
  });
  if (!result) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json(result);
}
