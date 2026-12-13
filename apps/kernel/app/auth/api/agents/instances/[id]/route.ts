import { getInstance, transitionInstance, InstanceError } from '@/src/lib/auth/instance-registry';
import { instanceJson, instanceRoute } from '@/src/lib/auth/instance-route';
import { installHistory } from '@/src/lib/auth/box-install';
import { readTailnetReadiness } from '@/src/lib/auth/box-tailnet-observation';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  return instanceRoute(request, async ownerDid => {
    const id = (await context.params).id;
    const result = await getInstance(ownerDid, id);
    const tailnetReadiness = result.instance.target === 'owner-box' ? await readTailnetReadiness(id) : undefined;
    return { ...result, installEvents: await installHistory(id),
      ...(tailnetReadiness?.configured ? { tailnetReadiness } : {}) };
  }, 200, true);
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
