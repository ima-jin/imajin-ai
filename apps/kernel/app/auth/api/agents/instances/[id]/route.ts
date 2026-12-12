import { getInstance, transitionInstance, InstanceError } from '@/src/lib/auth/instance-registry';
import { instanceJson, instanceRoute } from '@/src/lib/auth/instance-route';
import { installHistory } from '@/src/lib/auth/box-install';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  return instanceRoute(request, async ownerDid => {
    const id = (await context.params).id;
    return { ...await getInstance(ownerDid, id), installEvents: await installHistory(id) };
  });
}

/** Desired lifecycle only. A provisioner consumes signed events, never kernel RPC. */
export async function POST(request: Request, context: Context) {
  return instanceRoute(request, async (ownerDid, actorDid) => {
    const body = await instanceJson(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 1 || !('action' in body)) throw new InstanceError('action required', 400);
    const states = { start: 'started', stop: 'stopped', destroy: 'destroyed' } as const;
    const action = (body as { action: unknown }).action;
    if (action !== 'start' && action !== 'stop' && action !== 'destroy') throw new InstanceError('Unsupported action', 400);
    return transitionInstance(ownerDid, actorDid, (await context.params).id, states[action]);
  });
}
