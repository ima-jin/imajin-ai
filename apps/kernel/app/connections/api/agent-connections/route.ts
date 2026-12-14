import { NextRequest, NextResponse } from 'next/server';
import { requireGrantPrincipal } from '@/src/lib/auth/grant-principal';
import {
  AgentConnectionError, changeAgentConnection, parseAgentPair, readAgentConnections,
} from '@/src/lib/connections/agent-connections';
import { createLogger } from '@imajin/logger';

const log = createLogger('kernel');

async function handle(request: NextRequest, method: 'GET' | 'POST' | 'DELETE') {
  const auth = await requireGrantPrincipal(request);
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status });
  try {
    if (method === 'GET') return NextResponse.json(await readAgentConnections(auth.identity));
    const body: unknown = await request.json().catch(() => null);
    const pair = parseAgentPair(body);
    return NextResponse.json(await changeAgentConnection(auth.identity, pair, method === 'DELETE'), {
      status: method === 'POST' ? 201 : 200,
    });
  } catch (error) {
    if (error instanceof AgentConnectionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    log.error({ code: 'AGENT_CONNECTION_FAILED' }, 'Agent connection operation failed');
    return NextResponse.json({ error: 'Agent connection could not be saved' }, { status: 503 });
  }
}

export const GET = (request: NextRequest) => handle(request, 'GET');
export const POST = (request: NextRequest) => handle(request, 'POST');
export const DELETE = (request: NextRequest) => handle(request, 'DELETE');
