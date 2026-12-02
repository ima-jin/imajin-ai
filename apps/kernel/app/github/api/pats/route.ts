import { requireAuth, resolveActingDid } from '@imajin/auth';
import { sealPat } from '@/src/lib/github/connector';
import { connectionSlot } from '@/src/lib/kernel/connection-slots';

/** Human-only custody entrypoint. The response contains identifiers, never credentials. */
export async function POST(request: Request): Promise<Response> {
  try {
    const auth = await requireAuth(request, { service: 'github', allowMemberActAs: true });
    if ('error' in auth) return Response.json({ error: 'Authentication required' }, { status: 401 });
    if (auth.identity.subtype !== 'human' || auth.identity.actingFor) {
      return Response.json({ error: 'A direct human owner session is required' }, { status: 403 });
    }
    const body = await request.json();
    if (typeof body?.label !== 'string' || typeof body?.token !== 'string'
      || body.token.length === 0 || body.token.length > 4096) {
      return Response.json({ error: 'label and token are required' }, { status: 400 });
    }
    let label: string;
    try { label = connectionSlot(body.label); } catch {
      return Response.json({ error: 'Invalid PAT label' }, { status: 400 });
    }
    const ownerDid = auth.identity.actingAs ?? resolveActingDid(auth.identity);
    await sealPat(ownerDid, body.token, label);
    return Response.json({ label, audienceDid: `did:imajin:github-pat:${label}` }, { status: 201 });
  } catch {
    return Response.json({ error: 'PAT storage unavailable' }, { status: 400 });
  }
}
