import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@imajin/auth';
import { eq } from 'drizzle-orm';
import { db, registryApps } from '@/src/db';
import { generateId } from '@/src/lib/kernel/id';
import { actAsRefusal } from '@/src/lib/notify/act-as-guard';
import { computeApprovalContentHash, getOperatorDid, isOperatorIdentity } from '@/src/lib/notify/operator-approvals';
import { recordApprovalRequested } from '@/src/lib/notify/operator-approvals-service';
import { currentAppRevocation } from '@/src/lib/apps/reinstate';
import { APPS_REINSTATE_KIND, LEGACY_REVOCATION_NOTE } from '@/src/lib/apps/reinstate-kind';

/** Propose only: the countersigned decision route performs the retained-row mutation. */
export async function POST(request: NextRequest, props: { params: Promise<{ appId: string }> }) {
  const auth = await requireAuth(request);
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const refusal = actAsRefusal(auth.identity, {});
  if (refusal) return refusal;
  const operatorDid = await getOperatorDid();
  if (!operatorDid || !isOperatorIdentity(auth.identity, operatorDid)) {
    return NextResponse.json({ error: 'Node operator required' }, { status: 403 });
  }
  const { appId } = await props.params;
  try {
    const [app] = await db.select({
      id: registryApps.id, appDid: registryApps.appDid, status: registryApps.status,
      revokedAt: registryApps.revokedAt, name: registryApps.name,
    }).from(registryApps).where(eq(registryApps.id, appId)).limit(1);
    if (!app) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (app.status !== 'revoked') return NextResponse.json({ error: 'App must be revoked' }, { status: 409 });
    if (!app.revokedAt) {
      return NextResponse.json({ error: 'Revocation timestamp required' }, { status: 409 });
    }
    const revoke = await currentAppRevocation(app);
    const proposalId = generateId('reinstate');
    const fields = {
      proposalId, source: 'apps', kind: APPS_REINSTATE_KIND,
      summary: `Restore registered app '${app.name}'`, keysTouched: [],
      detail: {
        appId, appDid: app.appDid, revocationId: revoke?.id ?? null, revokedAt: app.revokedAt.toISOString(),
        ...(!revoke && { revocationNote: LEGACY_REVOCATION_NOTE }),
      },
    };
    await recordApprovalRequested({
      ...fields, operatorDid, contentHash: computeApprovalContentHash(fields),
      notificationId: null, signerDid: operatorDid,
    });
    return NextResponse.json({ status: 'pending', proposalId }, { status: 201 });
  } catch {
    return NextResponse.json({ error: 'Reinstatement proposal unavailable' }, { status: 503 });
  }
}
