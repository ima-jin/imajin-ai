import { instanceJson, instanceRoute } from '@/src/lib/auth/instance-route';
import { requestInstall } from '@/src/lib/auth/box-install';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return instanceRoute(request, async (ownerDid, actorDid) =>
    requestInstall(ownerDid, actorDid, (await context.params).id, await instanceJson(request)), 201);
}
