import { createInstance, listInstances, validateInstanceInput } from '@/src/lib/auth/instance-registry';
import { instanceJson, instanceRoute } from '@/src/lib/auth/instance-route';

export async function POST(request: Request) {
  return instanceRoute(request, async (ownerDid, actorDid) =>
    createInstance(ownerDid, actorDid, validateInstanceInput(await instanceJson(request))), 201);
}

export async function GET(request: Request) {
  return instanceRoute(request, async ownerDid => ({ instances: await listInstances(ownerDid) }));
}
