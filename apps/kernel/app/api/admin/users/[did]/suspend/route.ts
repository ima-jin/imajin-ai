import { NextRequest, NextResponse } from 'next/server';
import { db, identities } from '@/src/db';
import { requireAdmin } from '@imajin/auth';
import { eq } from 'drizzle-orm';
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
    if (suspended) await suspendEmployeeAgents(tx, decodedDid, session.id);
    await tx.update(identities).set({ suspendedAt: suspended ? new Date() : null, updatedAt: new Date() })
      .where(eq(identities.id, decodedDid));
    return { ok: true, suspended };
  });
  return result ? NextResponse.json(result) : NextResponse.json({ error: 'Not found' }, { status: 404 });
}
