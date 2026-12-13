import { claimString, INSTANCE_ID } from '@/src/lib/auth/box-claims';
import { boxClaimRoute } from '@/src/lib/auth/box-claim-route';
import { observeTailnet } from '@/src/lib/auth/box-tailnet-observation';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return boxClaimRoute(request, async input => observeTailnet(
    claimString((await context.params).id, INSTANCE_ID), input,
  ));
}
