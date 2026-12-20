import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { egressSafeFetch } from './egress-fetch';
import { ExternalMcpError } from './external-mcp-policy';
import { containsCredential, readRpc } from './external-mcp-transport';
import type { RemoteCallEvidence } from './remote-mcp-audit';

export const REMOTE_CLIENT_NAME = 'Imajin kernel';
const fail = () => new ExternalMcpError(502, 'Remote MCP exchange unavailable');
const scopeName = z.string().min(1).max(128).regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/);
const scopeList = z.array(scopeName).min(1).max(64).refine(values => new Set(values).size === values.length);
const secret = z.string().min(16).max(8192).regex(/^[\x21-\x7e]+$/);
const initializeMessage = () => ({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'imajin-kernel', version: '1.0' } },
});
export const remoteTool = z.object({
  name: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.-]+$/),
  readOnlyHint: z.boolean(),
});
export type RemoteTool = z.infer<typeof remoteTool>;
export interface RemoteOAuth {
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  revocationEndpoint?: string;
  scopes: string[];
  readScope: string;
}
export interface RemoteTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scopes: string[];
}

/** No userinfo, query credentials, fragments or insecure endpoints, on ANY hop. */
export function remoteUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (raw.length > 2048 || url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) throw fail();
    return url.href;
  } catch { throw new ExternalMcpError(400, 'A credential-free HTTPS MCP URL is required'); }
}
async function send(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  try {
    const response = await egressSafeFetch(remoteUrl(url), init, {
      connector: 'remote-mcp', timeoutMs: 30_000, allowPrivate: false,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw fail();
    }
    return response;
  } catch { throw fail(); }
}
async function json(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok || !response.body) { await response.body?.cancel(); throw fail(); }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const timer = setTimeout(() => { void reader.cancel(); }, 30_000);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 262_144) throw fail();
      chunks.push(value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail();
    return value as Record<string, unknown>;
  } finally { clearTimeout(timer); await reader.cancel(); }
}
const requiredUrl = z.string().transform(remoteUrl);
const resourceMetadata = z.object({
  resource: requiredUrl, authorization_servers: z.array(requiredUrl).min(1).max(8),
  scopes_supported: scopeList,
});
const serverMetadata = z.object({
  issuer: requiredUrl, authorization_endpoint: requiredUrl, token_endpoint: requiredUrl,
  registration_endpoint: requiredUrl, revocation_endpoint: requiredUrl.optional(),
  code_challenge_methods_supported: z.array(z.string()).refine(methods => methods.includes('S256')),
  response_types_supported: z.array(z.string()).refine(types => types.includes('code')),
  grant_types_supported: z.array(z.string()).refine(types => ['authorization_code', 'refresh_token'].every(type => types.includes(type))),
  token_endpoint_auth_methods_supported: z.array(z.string()).refine(methods => methods.includes('none')),
  scopes_supported: scopeList.optional(),
});

/** RFC 9728 resource challenge, then RFC 8414 issuer-path metadata. */
export async function discoverRemoteOAuth(rawUrl: string): Promise<RemoteOAuth> {
  try {
    const resource = remoteUrl(rawUrl);
    // Streamable HTTP servers may reject GET when they do not offer an SSE stream.
    const challenge = await send(resource, {
      method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify(initializeMessage()),
    });
    const header = challenge.headers.get('www-authenticate') ?? '';
    await challenge.body?.cancel();
    const lowerHeader = header.toLowerCase();
    const bearer = lowerHeader.search(/\bbearer /);
    const metadataKey = 'resource_metadata="';
    const parameter = lowerHeader.indexOf(metadataKey, bearer + 7);
    const start = parameter + metadataKey.length;
    const end = header.indexOf('"', start);
    if (challenge.status !== 401 || bearer < 0 || parameter < 0 || end <= start) throw fail();
    const metadata = resourceMetadata.parse(await json(await send(header.slice(start, end))));
    if (metadata.resource !== resource) throw fail();
    const issuer = new URL(metadata.authorization_servers[0]);
    const metadataUrl = `${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname === '/' ? '' : issuer.pathname}`;
    const server = serverMetadata.parse(await json(await send(metadataUrl)));
    if (server.issuer !== issuer.href) throw fail();
    const scopes = metadata.scopes_supported.filter(scope => !server.scopes_supported || server.scopes_supported.includes(scope));
    // Unknown scope vocabularies fail closed rather than guessing a write default.
    const readScope = scopes.find(scope => scope === 'read') ?? scopes.find(scope => /[:/.]read$/.test(scope));
    if (!readScope) throw fail();
    return {
      resource, issuer: server.issuer, authorizationEndpoint: server.authorization_endpoint,
      tokenEndpoint: server.token_endpoint, registrationEndpoint: server.registration_endpoint,
      revocationEndpoint: server.revocation_endpoint, scopes, readScope,
    };
  } catch { throw fail(); }
}
export function requestedScopes(oauth: RemoteOAuth, requested?: string[]): string[] {
  const parsed = scopeList.safeParse(requested ?? [oauth.readScope]);
  if (!parsed.success || !parsed.data.includes(oauth.readScope) || parsed.data.some(scope => !oauth.scopes.includes(scope))) {
    throw new ExternalMcpError(400, 'Invalid remote MCP scopes');
  }
  return [...parsed.data].sort((a, b) => a.localeCompare(b));
}
export async function registerRemoteClient(oauth: RemoteOAuth, redirectUri: string): Promise<string> {
  const result = await json(await send(oauth.registrationEndpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: REMOTE_CLIENT_NAME, redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    }),
  }));
  const parsed = z.object({
    client_id: z.string().min(1).max(1024),
    token_endpoint_auth_method: z.literal('none').optional(),
    redirect_uris: z.array(z.string()).optional(),
  }).safeParse(result);
  if (!parsed.success || result.client_secret || parsed.data.redirect_uris?.some(uri => uri !== redirectUri)) throw fail();
  return parsed.data.client_id;
}
export function remotePkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}
export function remoteAuthorizeUrl(oauth: RemoteOAuth, clientId: string, redirectUri: string, state: string, challenge: string, scopes: string[]) {
  const url = new URL(oauth.authorizationEndpoint);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state,
    code_challenge: challenge, code_challenge_method: 'S256',
    scope: requestedScopes(oauth, scopes).join(' '), resource: oauth.resource,
  }).toString();
  return url.href;
}
export async function remoteTokenExchange(
  oauth: RemoteOAuth, clientId: string, scopes: string[],
  grant: { code: string; verifier: string; redirectUri: string } | { refreshToken: string },
): Promise<RemoteTokens> {
  try {
    const body = new URLSearchParams({ client_id: clientId, resource: oauth.resource });
    if ('code' in grant) {
      body.set('grant_type', 'authorization_code'); body.set('code', grant.code);
      body.set('code_verifier', grant.verifier); body.set('redirect_uri', grant.redirectUri);
    } else {
      body.set('grant_type', 'refresh_token'); body.set('refresh_token', grant.refreshToken);
      body.set('scope', scopes.join(' '));
    }
    const result = z.object({
      access_token: secret, refresh_token: secret.optional(), token_type: z.string().regex(/^Bearer$/i),
      expires_in: z.number().int().positive().max(31_536_000),
      scope: z.string().optional(),
    }).parse(await json(await send(oauth.tokenEndpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
    })));
    const granted = result.scope === undefined ? scopes : scopeList.parse(result.scope.split(' '));
    if (granted.some(scope => !scopes.includes(scope)) || !granted.includes(oauth.readScope)) throw fail();
    return {
      accessToken: result.access_token,
      refreshToken: result.refresh_token ?? ('refreshToken' in grant ? grant.refreshToken : undefined),
      expiresAt: Date.now() + result.expires_in * 1000, scopes: granted,
    };
  } catch { throw fail(); }
}
export async function revokeRemoteTokens(oauth: RemoteOAuth, clientId: string, tokens: RemoteTokens) {
  if (!oauth.revocationEndpoint) return;
  for (const token of [tokens.refreshToken, tokens.accessToken].filter((value): value is string => !!value)) {
    try {
      const response = await send(oauth.revocationEndpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, token }).toString(),
      });
      await response.body?.cancel();
    } catch { /* Local custody revocation is authoritative even if the server is down. */ }
  }
}

/** Fresh private MCP session; no bearer, session id or provider exception leaves this module. */
export async function remoteRpc(
  oauth: RemoteOAuth, tokens: RemoteTokens, method: 'tools/list' | 'tools/call',
  params: Record<string, unknown> = {}, evidence?: RemoteCallEvidence,
) {
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${tokens.accessToken}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    const post = (message: unknown) => send(oauth.resource, { method: 'POST', headers, body: JSON.stringify(message) });
    const initial = await post(initializeMessage());
    if (!initial.ok) { await initial.body?.cancel(); throw fail(); }
    const init = await readRpc(initial, 1);
    if (init.protocolVersion !== '2025-06-18') throw fail();
    const session = initial.headers.get('mcp-session-id');
    if (session) headers['Mcp-Session-Id'] = session;
    headers['MCP-Protocol-Version'] = '2025-06-18';
    const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await notification.body?.cancel();
    if (!notification.ok) throw fail();
    const response = await post({ jsonrpc: '2.0', id: 2, method, params });
    evidence?.response(response.status);
    const result = await readRpc(response, 2, evidence);
    if (!response.ok) throw fail();
    if ([tokens.accessToken, tokens.refreshToken].some(token => token && containsCredential(result, token))) throw fail();
    return result;
  } catch { throw fail(); }
}
export async function remoteTools(oauth: RemoteOAuth, tokens: RemoteTokens): Promise<RemoteTool[]> {
  const tools: RemoteTool[] = [];
  let cursor: string | undefined;
  do {
    const result = await remoteRpc(oauth, tokens, 'tools/list', cursor ? { cursor } : {});
    const parsed = z.object({
      tools: z.array(z.object({
        name: remoteTool.shape.name, annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
      })).max(256),
      nextCursor: z.string().min(1).max(1024).optional(),
    }).safeParse(result);
    if (!parsed.success) throw fail();
    tools.push(...parsed.data.tools.map(tool => ({ name: tool.name, readOnlyHint: tool.annotations?.readOnlyHint === true })));
    if (tools.length > 256 || new Set(tools.map(tool => tool.name)).size !== tools.length) throw fail();
    cursor = parsed.data.nextCursor;
    if (cursor && !parsed.data.tools.length) throw fail();
  } while (cursor);
  return tools.sort((a, b) => a.name.localeCompare(b.name));
}
