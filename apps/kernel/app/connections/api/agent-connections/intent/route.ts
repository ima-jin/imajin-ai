import { NextRequest, NextResponse } from 'next/server';
import { requireGrantPrincipal } from '@/src/lib/auth/grant-principal';
import {
  AgentConnectionError, parseAgentPair, prepareAgentConnection,
} from '@/src/lib/connections/agent-connections';
import { createLogger } from '@imajin/logger';

const log = createLogger('kernel');

export async function POST(request: NextRequest) {
  const headers = { 'Cache-Control': 'no-store' };
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status, headers });
  try {
    const body = await request.json().catch(() => null);
    const pair = parseAgentPair(body);
    if (body.action !== 'connect' && body.action !== 'disconnect') {
      throw new AgentConnectionError('Expected connect or disconnect action', 400);
    }
    return NextResponse.json(await prepareAgentConnection(auth.identity, pair, body.action === 'disconnect'), { headers });
  } catch (error) {
    if (error instanceof AgentConnectionError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers });
    }
    log.error({ code: 'AGENT_CONNECTION_INTENT_FAILED' }, 'Agent connection intent failed');
    return NextResponse.json({ error: 'Could not prepare broker intent' }, { status: 503, headers });
  }
}
