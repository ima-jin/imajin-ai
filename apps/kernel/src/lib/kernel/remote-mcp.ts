import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, connectors } from '@/src/db';
import { introspectGrant } from '@/src/lib/auth/grants';
import { authorizeExternalMcp, disconnectExternalMcp, sealExternalMcpBundle } from './external-mcp';
import { ExternalMcpError } from './external-mcp-policy';
import { checkMemberStanding, isLiveConnection } from './member-connection-gate';
import { reserveExternalMcpCall } from './external-mcp-limits';
import { auditedRemoteMcpCall } from './remote-mcp-audit';
import { containsCredential } from './external-mcp-transport';
import {
  discoverRemoteOAuth, registerRemoteClient, remotePkce, remoteAuthorizeUrl, requestedScopes,
  remoteTokenExchange, remoteTools, remoteRpc, revokeRemoteTokens, remoteUrl,
  type RemoteOAuth, type RemoteTokens, type RemoteTool,
  REMOTE_CLIENT_NAME,
} from './remote-mcp-protocol';

export const REMOTE_READ = 'remote-mcp:read';
export const REMOTE_WRITE = 'remote-mcp:write';
const refused = () => new ExternalMcpError(403, 'Remote MCP approval or live agent grant required');
export const remoteId = z.string().regex(/^[a-f0-9]{48}$/);
export interface RemoteOwner { ownerDid: string; actorDid: string }
interface Bundle {
  oauth: RemoteOAuth;
  clientId: string;
  agentDid: string;
  scopes: string[];
  phase: 'authorizing' | 'exchanging' | 'review' | 'approved';
  flow?: { state: string; verifier: string; redirectUri: string; expiresAt: number };
  tokens?: RemoteTokens;
  tools: RemoteTool[];
  approved: string[];
}
const target = (id: string) => ({ provider: `remote-mcp-${remoteId.parse(id)}`, scope: REMOTE_READ });
const publicBundle = (id: string, bundle: Bundle) => ({
  id, url: bundle.oauth.resource, agentDid: bundle.agentDid, phase: bundle.phase,
  availableScopes: bundle.oauth.scopes, readScope: bundle.oauth.readScope, scopes: bundle.scopes,
  tools: bundle.tools, approvedTools: bundle.approved, binding: reviewBinding(bundle),
});
function reviewBinding(bundle: Bundle) {
  return createHash('sha256').update(JSON.stringify({
    url: bundle.oauth.resource, agentDid: bundle.agentDid, scopes: bundle.scopes, tools: bundle.tools,
  })).digest('hex');
}
async function load(ownerDid: string, id: string) {
  const context = await authorizeExternalMcp({ memberDid: ownerDid }, target(id));
  try {
    const bundle = JSON.parse(context.credential) as Bundle;
    if (!bundle.oauth || !bundle.agentDid || !Array.isArray(bundle.tools)) throw refused();
    return { bundle, field: context.sealedKeyField };
  } finally { context.credential = ''; }
}
const save = (owner: RemoteOwner, id: string, bundle: Bundle, expectedField?: string) =>
  sealExternalMcpBundle(owner.ownerDid, bundle, target(id), {
    expectedField, loadedByDid: owner.actorDid,
    permissions: bundle.phase === 'approved'
      ? bundle.tools.filter(tool => bundle.approved.includes(tool.name)).map(tool => `${tool.readOnlyHint ? 'READ' : 'WRITE'} ${tool.name}`) : [],
  });

export async function listRemoteMcp(ownerDid: string) {
  const rows = await db.select().from(connectors).where(and(eq(connectors.ownerDid, ownerDid), eq(connectors.purpose, 'inference')));
  const connections = [];
  for (const row of rows) {
    if (!row.provider.startsWith('remote-mcp-') || !isLiveConnection(row)) continue;
    const id = row.provider.slice('remote-mcp-'.length);
    if (!remoteId.safeParse(id).success) continue;
    const { bundle } = await load(ownerDid, id);
    connections.push(publicBundle(id, bundle));
  }
  return { connections };
}
/** Scope selection precedes OAuth; tool consent follows authenticated tools/list. */
export async function startRemoteMcp(owner: RemoteOwner, url: string, agentDid: string, redirectUri: string, selectedScopes?: string[]) {
  const oauth = await discoverRemoteOAuth(remoteUrl(url));
  const scopes = requestedScopes(oauth, selectedScopes);
  const clientId = await registerRemoteClient(oauth, redirectUri);
  const { verifier, challenge } = remotePkce();
  const id = createHash('sha256').update(`${oauth.resource}\n${agentDid}`).digest('hex').slice(0, 48);
  const state = `${id}.${randomBytes(32).toString('base64url')}`;
  const bundle: Bundle = {
    oauth, clientId, agentDid, scopes, phase: 'authorizing', tools: [], approved: [],
    flow: { state, verifier, redirectUri, expiresAt: Date.now() + 600_000 },
  };
  await save(owner, id, bundle);
  return { id, authorizeUrl: remoteAuthorizeUrl(oauth, clientId, redirectUri, state, challenge, scopes), scopes };
}
function verifyFlow(bundle: Bundle, state: string) {
  const expected = Buffer.from(bundle.flow?.state ?? '');
  const actual = Buffer.from(state);
  if (bundle.phase !== 'authorizing' || !bundle.flow || bundle.flow.expiresAt <= Date.now()
    || expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw refused();
  return bundle.flow;
}
export async function finishRemoteMcp(owner: RemoteOwner, state: string, code: string) {
  const id = remoteId.parse(state.split('.')[0]);
  const { bundle, field } = await load(owner.ownerDid, id);
  const flow = verifyFlow(bundle, state);
  // Claim state durably before code exchange; callbacks cannot replay across workers.
  bundle.phase = 'exchanging';
  await save(owner, id, bundle, field);
  const claimed = await load(owner.ownerDid, id);
  if (claimed.bundle.flow?.state !== state || claimed.bundle.phase !== 'exchanging') throw refused();
  const tokens = await remoteTokenExchange(bundle.oauth, bundle.clientId, bundle.scopes, {
    code, verifier: flow.verifier, redirectUri: flow.redirectUri,
  });
  try {
    bundle.tokens = tokens; bundle.scopes = tokens.scopes;
    bundle.tools = await remoteTools(bundle.oauth, tokens);
    bundle.phase = 'review'; delete bundle.flow;
    await save(owner, id, bundle, claimed.field);
  } catch (error) {
    await revokeRemoteTokens(bundle.oauth, bundle.clientId, tokens);
    throw error;
  }
  return publicBundle(id, bundle);
}
export async function approveRemoteMcp(owner: RemoteOwner, id: string, binding: string, tools: string[]) {
  const { bundle, field } = await load(owner.ownerDid, id);
  if (bundle.phase !== 'review' || binding !== reviewBinding(bundle) || !bundle.tokens) throw refused();
  if (!tools.length || new Set(tools).size !== tools.length || tools.some(name => {
    const tool = bundle.tools.find(item => item.name === name);
    return !tool || (!tool.readOnlyHint && !bundle.scopes.some(scope => scope !== bundle.oauth.readScope));
  })) throw new ExternalMcpError(400, 'Invalid remote MCP tool approval');
  bundle.approved = [...tools].sort((a, b) => a.localeCompare(b)); bundle.phase = 'approved';
  await save(owner, id, bundle, field);
  return publicBundle(id, bundle);
}
export async function disconnectRemoteMcp(owner: RemoteOwner, id: string) {
  let bundle: Bundle | undefined;
  try { bundle = (await load(owner.ownerDid, id)).bundle; }
  catch (error) { if (!(error instanceof ExternalMcpError) || error.status !== 403) throw error; }
  // Local revoke commits BEFORE optional provider network I/O.
  await disconnectExternalMcp(owner.ownerDid, target(id));
  if (bundle?.tokens) await revokeRemoteTokens(bundle.oauth, bundle.clientId, bundle.tokens);
  return { disconnected: true };
}
async function requireAgent(ownerDid: string, agentDid: string, write: boolean) {
  await checkMemberStanding(db, agentDid, null);
  const result = await introspectGrant({
    agentDid, delegatorDid: ownerDid, targetDid: ownerDid, capability: write ? REMOTE_WRITE : REMOTE_READ,
  });
  if (!result.authorized || !result.grantId) throw refused();
  return result.grantId;
}
async function freshBundle(ownerDid: string, id: string, agentDid: string) {
  let current = await load(ownerDid, id);
  const bundle = current.bundle;
  if (bundle.phase !== 'approved' || bundle.agentDid !== agentDid || !bundle.tokens) throw refused();
  if (bundle.tokens.expiresAt <= Date.now() + 30_000) {
    if (!bundle.tokens.refreshToken) throw refused();
    const tokens = await remoteTokenExchange(bundle.oauth, bundle.clientId, bundle.scopes, { refreshToken: bundle.tokens.refreshToken });
    try {
      bundle.tokens = tokens; bundle.scopes = tokens.scopes;
      await save({ ownerDid, actorDid: agentDid }, id, bundle, current.field);
    } catch (error) {
      await revokeRemoteTokens(bundle.oauth, bundle.clientId, tokens);
      throw error;
    }
    current = await load(ownerDid, id);
  }
  return current;
}
/** Event observers may use only explicitly approved read-only tools and the live read grant. */
export async function requireRemoteMcpRead(ownerDid: string, id: string, name: string) {
  const { bundle } = await load(ownerDid, id);
  if (bundle.phase !== 'approved' || !bundle.approved.includes(name)
    || !bundle.tools.some(tool => tool.name === name && tool.readOnlyHint)) throw refused();
  await requireAgent(ownerDid, bundle.agentDid, false);
  return { agentDid: bundle.agentDid };
}
export async function invokeRemoteMcp(ownerDid: string, agentDid: string, id: string, name: string, args: Record<string, unknown>, readOnly = false) {
  const release = reserveExternalMcpCall(ownerDid, agentDid);
  try {
    const readGrantId = await requireAgent(ownerDid, agentDid, false);
    const { bundle } = await freshBundle(ownerDid, id, agentDid);
    const tool = bundle.tools.find(item => item.name === name);
    if (!tool || !bundle.approved.includes(name)) throw refused();
    const write = !tool.readOnlyHint;
    if (readOnly && write) throw refused();
    if (write && !bundle.scopes.some(scope => scope !== bundle.oauth.readScope)) throw refused();
    const grantId = await requireAgent(ownerDid, agentDid, write);
    // Refresh is not admission: re-read approval/custody immediately before egress.
    const latest = await load(ownerDid, id);
    if (latest.bundle.phase !== 'approved' || reviewBinding(latest.bundle) !== reviewBinding(bundle)
      || !latest.bundle.approved.includes(name)) throw refused();
    // Never persist an injected custody credential, even if a caller somehow echoes it.
    if ([bundle.tokens!.accessToken, bundle.tokens!.refreshToken]
      .some(token => token && containsCredential(args, token))) throw refused();
    return await auditedRemoteMcpCall({
      agentDid, actingForDid: ownerDid, grantId, readGrantId, connectionId: id,
      connectionName: REMOTE_CLIENT_NAME, server: bundle.oauth.resource, tool: name, arguments: args,
    }, evidence => remoteRpc(bundle.oauth, bundle.tokens!, 'tools/call', { name, arguments: args }, evidence));
  } finally { release(); }
}
