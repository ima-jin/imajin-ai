import { NextResponse, type NextRequest } from 'next/server';
import { requireAuth } from '@imajin/auth';
import { z } from 'zod';
import { resolveNativeConnectorOwner } from './native-connector-owner';
import { externalConnectionBody } from './external-mcp-route';
import { ExternalMcpError, memberDidSchema } from './external-mcp-policy';
import { isAgentCapableSubtype } from './connection-principal-policy';
import { discoverRemoteOAuth, remoteUrl } from './remote-mcp-protocol';
import {
  listRemoteMcp, startRemoteMcp, finishRemoteMcp, approveRemoteMcp, disconnectRemoteMcp,
  invokeRemoteMcp, remoteId,
} from './remote-mcp';
import { reserveExternalMcpCall } from './external-mcp-limits';
import { eventLogAdapter } from './event-log-adapter';
import { registerEventLog, readEventLog } from './event-log';

const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('register-event-log'), id: remoteId, adapter: eventLogAdapter }).strict(),
  z.object({
    action: z.literal('event-log-records'), contextId: z.string().regex(/^[a-f0-9]{64}$/),
    before: z.string().min(1).max(128).optional(),
  }).strict(),
  z.object({ action: z.literal('discover'), url: z.string().max(2048) }).strict(),
  z.object({
    action: z.literal('start'), url: z.string().max(2048), agentDid: memberDidSchema,
    scopes: z.array(z.string().min(1).max(128)).min(1).max(64).optional(),
  }).strict(),
  z.object({
    action: z.literal('callback'), state: z.string().regex(/^[a-f0-9]{48}\.[a-zA-Z0-9_-]{43}$/),
    code: z.string().min(1).max(4096),
  }).strict(),
  z.object({
    action: z.literal('approve'), id: remoteId, binding: z.string().regex(/^[a-f0-9]{64}$/),
    tools: z.array(z.string().min(1).max(128)).min(1).max(256),
  }).strict(),
  z.object({ action: z.literal('revoke'), id: remoteId }).strict(),
]);
const callInput = z.object({
  ownerDid: memberDidSchema, id: remoteId, name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).default({}),
}).strict();

function callbackUri() {
  // Operator-owned canonical origin, never Host/forwarded headers.
  const origin = new URL(process.env.APP_URL!);
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && origin.hostname === 'localhost')) {
    throw new ExternalMcpError(503, 'Canonical callback origin unavailable');
  }
  return `${origin.origin}/auth/connectors/remote`;
}
async function management(request: NextRequest) {
  const origin = request.headers.get('origin');
  if (request.method !== 'GET' && origin && origin !== new URL(process.env.APP_URL!).origin) {
    throw new ExternalMcpError(403, 'Same-origin connector management required');
  }
  const owner = await resolveNativeConnectorOwner(request);
  if (!owner.ok) throw new ExternalMcpError(owner.status, 'Direct connector owner session required');
  const auth = await requireAuth(request, { sessionOnly: true, service: 'connections' });
  if ('error' in auth) throw new ExternalMcpError(auth.status, 'Direct connector owner session required');
  const context = { ownerDid: owner.ownerDid, actorDid: auth.identity.id };
  if (request.method === 'GET') return listRemoteMcp(context.ownerDid);
  const parsed = input.safeParse(await externalConnectionBody(request));
  if (!parsed.success) throw new ExternalMcpError(400, 'Invalid remote MCP request');
  const body = parsed.data;
  if (body.action === 'register-event-log') return registerEventLog(context, body.id, body.adapter);
  if (body.action === 'event-log-records') return readEventLog(context.ownerDid, body.contextId, body.before);
  if (body.action === 'revoke') return disconnectRemoteMcp(context, body.id);
  if (body.action === 'approve') return approveRemoteMcp(context, body.id, body.binding, body.tools);
  const release = reserveExternalMcpCall(context.ownerDid);
  try {
    if (body.action === 'callback') return await finishRemoteMcp(context, body.state, body.code);
    if (body.action === 'start') return await startRemoteMcp(context, remoteUrl(body.url), body.agentDid, callbackUri(), body.scopes);
    const oauth = await discoverRemoteOAuth(remoteUrl(body.url));
    return { url: oauth.resource, scopes: oauth.scopes, readScope: oauth.readScope };
  } finally { release(); }
}
async function invocation(request: NextRequest) {
  const auth = await requireAuth(request, { service: 'connections' });
  if ('error' in auth) throw new ExternalMcpError(auth.status, 'Agent authentication required');
  if (!isAgentCapableSubtype(auth.identity.subtype) || auth.identity.actingAs || auth.identity.actingFor) {
    throw new ExternalMcpError(403, 'Authenticate as the invoking agent');
  }
  const parsed = callInput.safeParse(await externalConnectionBody(request));
  if (!parsed.success) throw new ExternalMcpError(400, 'Invalid remote MCP call');
  const body = parsed.data;
  return invokeRemoteMcp(body.ownerDid, auth.identity.id, body.id, body.name, body.arguments);
}
export async function remoteMcpRoute(request: NextRequest, rpc = false) {
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    return NextResponse.json(await (rpc ? invocation(request) : management(request)), { headers });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof ExternalMcpError ? error.message : 'Remote MCP unavailable',
    }, { status: error instanceof ExternalMcpError ? error.status : 503, headers });
  }
}
