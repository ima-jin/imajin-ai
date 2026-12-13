import { claimString, INSTANCE_ID } from '@/src/lib/auth/box-claims';
import { instanceJson, instanceRoute } from '@/src/lib/auth/instance-route';
import { saveTailnetSettings } from '@/src/lib/auth/box-tailnet-settings';
import { tailnetReadiness } from '@/src/lib/auth/box-tailnet-observation';

type Context = { params: Promise<{ id: string }> };
export async function GET(request: Request, context: Context) {
  return instanceRoute(request, async ownerDid => tailnetReadiness(
    ownerDid, claimString((await context.params).id, INSTANCE_ID),
  ));
}
export async function POST(request: Request, context: Context) {
  return instanceRoute(request, async (ownerDid, actorDid) => saveTailnetSettings(
    ownerDid, actorDid, claimString((await context.params).id, INSTANCE_ID), await instanceJson(request),
  ), 201);
}
