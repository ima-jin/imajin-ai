import { NextResponse, type NextRequest } from 'next/server';
import { requireAppAuth, requireAuth } from '@imajin/auth';
import { SESSION_COOKIE_NAME } from '@imajin/config';
import { and, eq, isNull } from 'drizzle-orm';
import { db, identities } from '@/src/db';
import { listGrantsForAgent } from '@/src/lib/auth/grants';
import { corsHeaders } from '@/src/lib/kernel/cors';

export const dynamic = 'force-dynamic';

/** Header-only view: selectors never change the subject of a self read. */
function selfCredential(request: Request): Request {
  const headers = new Headers();
  const bearer = request.headers.get('authorization');
  if (bearer) {
    headers.set('authorization', bearer);
  } else {
    const cookie = request.headers.get('cookie')?.split(';')
      .find(value => value.trim().startsWith(`${SESSION_COOKIE_NAME}=`));
    if (cookie) headers.set('cookie', cookie.trim());
  }
  return { headers } as Request;
}

async function credentialSubject(request: Request): Promise<{ did: string } | { error: string; status: number }> {
  if (request.headers.has('authorization')) {
    const app = await requireAppAuth(request);
    if ('appAuth' in app) {
      const { userDid, appDid, isServiceToken } = app.appAuth;
      return !isServiceToken && userDid && userDid === appDid
        ? { did: userDid }
        : { error: 'Agent credential required', status: 403 };
    }
    if (!app.notAppToken) return app;
  }
  const auth = await requireAuth(request, { service: 'auth' });
  return 'error' in auth ? auth : { did: auth.identity.id };
}

/** Authenticate the agent itself, without requiring any delegated capability. */
async function callingAgent(request: Request): Promise<{ did: string } | { error: string; status: number }> {
  const subject = await credentialSubject(selfCredential(request));
  if ('error' in subject) return subject;
  const [agent] = await db.select({ id: identities.id, subtype: identities.subtype })
    .from(identities).where(and(eq(identities.id, subject.did), isNull(identities.suspendedAt))).limit(1);
  return agent?.subtype === 'agent'
    ? { did: agent.id }
    : { error: 'Agent credential required', status: 403 };
}

/** GET /auth/api/agents/me/grants — no grant is required to inspect one's own grants. */
export async function GET(request: NextRequest) {
  const headers = {
    ...corsHeaders(request),
    'Cache-Control': 'private, no-store',
    Vary: 'Cookie, Authorization',
  };
  try {
    const agent = await callingAgent(request);
    if ('error' in agent) return NextResponse.json({ error: agent.error }, { status: agent.status, headers });
    const include = new URL(request.url).searchParams.getAll('include');
    if (include.length > 1 || (include.length === 1 && include[0] !== 'expired')) {
      return NextResponse.json({ error: 'include must be expired when supplied' }, { status: 400, headers });
    }
    const grants = await listGrantsForAgent(agent.did, include[0] === 'expired');
    return NextResponse.json({ agentDid: agent.did, grants }, { headers });
  } catch {
    // Store/auth exceptions can contain credentials or bound query values.
    return NextResponse.json({ error: 'Agent grants unavailable' }, { status: 503, headers });
  }
}

export { corsOptions as OPTIONS } from '@/src/lib/kernel/cors';
