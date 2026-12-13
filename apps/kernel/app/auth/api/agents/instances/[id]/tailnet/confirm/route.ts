import { claimString, INSTANCE_ID } from '@/src/lib/auth/box-claims';
import { instanceJson, instanceRoute } from '@/src/lib/auth/instance-route';
import { confirmTailnet } from '@/src/lib/auth/box-tailnet-observation';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return instanceRoute(request, async (ownerDid, actorDid) => confirmTailnet(
    ownerDid, actorDid, claimString((await context.params).id, INSTANCE_ID), await instanceJson(request),
  ));
}
