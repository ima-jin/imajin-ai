import { approveBoxClaim, revokeBoxClaim, claimString, INSTANCE_ID } from '@/src/lib/auth/box-claims';
import { instanceJson, instanceRoute } from '@/src/lib/auth/instance-route';

export const dynamic = 'force-dynamic';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return instanceRoute(request, async (ownerDid, actorDid) => {
    const { id } = await context.params;
    return approveBoxClaim(ownerDid, actorDid, claimString(id, INSTANCE_ID), await instanceJson(request));
  });
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  return instanceRoute(request, async (ownerDid, actorDid) => {
    const { id } = await context.params;
    return revokeBoxClaim(ownerDid, actorDid, claimString(id, INSTANCE_ID), await instanceJson(request));
  });
}
