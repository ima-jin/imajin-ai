import { NextRequest, NextResponse } from 'next/server';
import { verifyAppToken, type AppTokenPayload } from '@/src/lib/auth/jwt';
import { getMcpResource, getProtectedResourceMetadataUrl, MCP_SCOPE_SET } from '@/src/lib/mcp/oauth-config';
import { handleMcpRpc } from '@/src/lib/mcp/server';
import { corpusAuthorizationStatus } from '@/src/lib/mcp/corpus-denial';
import { agentCardUrl } from '@/src/lib/http/node-url';
import { resolveDelegateGrantBearer } from '@/src/lib/access/delegate-grant';
import { AgentOAuthError, mcpOAuthContext } from '@/src/lib/mcp/agent-binding';
import type { McpToolContext } from '@/src/lib/mcp/types';
import { canonicalScope } from '@imajin/auth/scope-vocabulary';
import {
  headerMismatchError,
  httpStatusForModernResponse,
  isModernProtocolVersion,
  readRequestProtocolVersion,
  validateModernRequestHeaders,
} from '@/src/lib/mcp/protocol';

export const dynamic = 'force-dynamic';

/**
 * Permissive CORS for the MCP JSON-RPC surface (generic conformance fix,
 * spike #2250).
 *
 * `/mcp` is Bearer-token authenticated, never cookie-authenticated, so a
 * wildcard origin carries no CSRF/credential-leak risk — the same reasoning
 * already applied to the `.well-known/*` discovery docs. Without this, any
 * MCP client that calls the endpoint directly from a browser context (rather
 * than proxying server-side, as Claude Desktop's native app does) is blocked
 * by the browser before our own auth gate ever runs: Next's default OPTIONS
 * handler answers a preflight with only an `Allow` header and no
 * `Access-Control-Allow-*` headers, so the browser never sends the real
 * request. Not every MCP client proxies server-side, so this is a generic
 * spec-conformance gap, not a Claude- or Muse-specific patch.
 */
const MCP_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Method, Mcp-Name',
};

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: MCP_CORS_HEADERS });
}

/**
 * RFC 9728 §5.3 challenge — points Claude at the protected-resource metadata so
 * it can discover the authorization server and run the OAuth dance. Mirrors the
 * verified DFOS contract (#1166).
 */
function unauthorized(error = 'invalid_token') {
  // `onboarding` (#1899): an unknown key has no way to learn this node speaks
  // the knock flow other than being told so at the point of rejection.
  return NextResponse.json(
    { error, onboarding: agentCardUrl() },
    {
      status: 401,
      headers: {
        ...MCP_CORS_HEADERS,
        'WWW-Authenticate': `Bearer resource_metadata="${getProtectedResourceMetadataUrl()}"`,
      },
    },
  );
}

function insufficientScope(error = 'insufficient_scope') {
  return NextResponse.json(
    { error, onboarding: agentCardUrl() },
    { status: 403, headers: { ...MCP_CORS_HEADERS, 'WWW-Authenticate': `Bearer error="${error}"` } },
  );
}

type McpAuthResult = { ok: true; ctx: McpToolContext } | { ok: false; response: NextResponse };

async function authenticatedOAuthContext(request: NextRequest, payload: AppTokenPayload): Promise<McpAuthResult> {
  if (payload.actingFor && (request.headers.get('x-acting-as') !== null || request.headers.get('x-acting-for') !== null)) {
    return { ok: false, response: NextResponse.json({
      error: 'agent_binding_immutable', error_description: 'Use the consent-bound identity; consent again to change it.',
    }, { status: 403, headers: MCP_CORS_HEADERS }) };
  }
  try {
    return { ok: true, ctx: await mcpOAuthContext(payload) };
  } catch (error) {
    if (!(error instanceof AgentOAuthError)) throw error;
    return { ok: false, response: NextResponse.json({
      error: error.code, error_description: error.message,
    }, { status: error.status, headers: MCP_CORS_HEADERS }) };
  }
}

/**
 * Resolve the bearer on an `/mcp` request to a `{did, appDid, scopes}`
 * context, trying the OAuth app+jwt path first (`verifyAppToken`, unchanged)
 * and falling back to a delegate-grant static bearer (#2252) only when that
 * fails to parse/verify at all — a token that verifies as a JWT but fails
 * audience/scope checks stays on the original path's own error responses,
 * exactly as before this fallback existed.
 *
 * The delegate-grant path resolves to the PRINCIPAL's own DID carrying only
 * the bearer's granted scopes (never wider) — every downstream check below
 * (the surface-scope gate, and each tool's own `requiredScope` check in
 * `handleMcpRpc`) applies identically to both token kinds, so "the granted
 * scopes, nothing wider" falls out of reusing the exact same enforcement
 * path rather than needing a parallel one.
 */
async function authenticateMcpRequest(request: NextRequest): Promise<McpAuthResult> {
  const auth = request.headers.get('authorization');
  if (!auth?.startsWith('Bearer ')) {
    return { ok: false, response: unauthorized() };
  }
  const token = auth.slice(7);

  const payload = await verifyAppToken(token);
  if (payload) {
    if (!payload.sub || payload.aud !== getMcpResource()) {
      return { ok: false, response: unauthorized() };
    }
    return authenticatedOAuthContext(request, payload);
  }

  const bearerResult = await resolveDelegateGrantBearer(token, 'mcp');
  if (!bearerResult.ok) {
    if (bearerResult.reason === 'surface_miss') {
      return { ok: false, response: insufficientScope() };
    }
    // 'unknown' and 'expired' collapse onto the same OAuth-shaped 401 the
    // JWT path already used, but with a distinct stable error code so a
    // client debugging "why did this stop working" can tell an outright
    // bad token apart from one that aged out.
    return { ok: false, response: unauthorized(bearerResult.reason === 'expired' ? 'token_expired' : 'invalid_token') };
  }

  return {
    ok: true,
    ctx: { did: bearerResult.principalDid, appDid: `delegate:${bearerResult.bearerId}`, scopes: new Set(bearerResult.scopes) },
  };
}

type RpcMessage = Parameters<typeof handleMcpRpc>[0];

/** True when this POST is speaking a MODERN revision (2026-07-28+). */
function isModernRequest(request: NextRequest, msg: RpcMessage | null): boolean {
  return (
    isModernProtocolVersion(request.headers.get('mcp-protocol-version')) ||
    (msg !== null && isModernProtocolVersion(readRequestProtocolVersion(msg)))
  );
}

/**
 * POST /mcp — MCP JSON-RPC endpoint (Streamable HTTP).
 *
 * THIS SKETCH ONLY does the auth gate, per the build sequence in #1166:
 *   1. unauthenticated → 401 + WWW-Authenticate pointer (above)
 *   2. bearer present → verify IN-PROCESS via verifyAppToken (EdDSA, no
 *      round-trip), then enforce `aud === getMcpResource()` (RFC 8707 audience
 *      binding) and the read scope.
 *
 * Token-seam note: we deliberately do NOT call requireAuth() here. Its Bearer
 * path round-trips to AUTH_SERVICE_URL/api/validate (the session/opaque-token
 * validator), which does not recognize our app+jwt access token. verifyAppToken
 * is the matching local verifier. The media READ tools (next step) will call the
 * in-process lib (src/lib/media/routes/*) with `payload.sub` as the DID, NOT
 * HTTP self-calls through requireAuth.
 *
 * Dispatch is wired via src/lib/mcp/server.ts and the tool registry
 * (src/lib/mcp/tools); each tool calls the in-process lib with ctx.did. SSE
 * streaming is not offered (JSON responses only) — permitted in every revision,
 * which lets the server answer a request with a single JSON object.
 *
 * Era handling (#1474): this endpoint is dual-era. A request declaring
 * `2026-07-28` (header + `_meta`) gets the modern transport rules — mirrored
 * headers are validated, and JSON-RPC errors map onto 400/404 so a dual-era
 * client can tell us apart from a legacy server. Anything else is served with
 * legacy rules and an unconditional 200. See src/lib/mcp/protocol.ts for why
 * the two eras cannot share one code path.
 */
export async function POST(request: NextRequest) {
  const authResult = await authenticateMcpRequest(request);
  if (!authResult.ok) {
    return authResult.response;
  }
  const { scopes } = authResult.ctx;

  // Surface gate: the token must carry at least one recognized MCP scope to reach
  // the MCP surface at all. The authoritative read-vs-write decision is per-tool in
  // handleMcpRpc (each McpTool.requiredScope), so a write-only token can reach the
  // write tools and a read-only token cannot call them (#1170).
  const tokenScopes = Array.from(scopes);
  const hasRecognizedScope = tokenScopes.some((s) => MCP_SCOPE_SET.has(canonicalScope(s)));
  if (!hasRecognizedScope) {
    return insufficientScope();
  }

  // Authenticated + audience-bound + media-scoped. Parse + dispatch JSON-RPC.
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      { status: 400, headers: MCP_CORS_HEADERS },
    );
  }

  const ctx = authResult.ctx;

  // Echo the protocol version header back when the client sends one.
  const protocolHeader = request.headers.get('mcp-protocol-version');
  const headers: Record<string, string> = {
    ...MCP_CORS_HEADERS,
    ...(protocolHeader ? { 'MCP-Protocol-Version': protocolHeader } : {}),
  };

  // JSON-RPC batch. Batching is gone from the modern transport ("the body of the
  // HTTP POST MUST be a single JSON-RPC request or notification"), so this path
  // exists only for legacy clients and is not header-validated.
  if (Array.isArray(body)) {
    const responses = (
      await Promise.all((body as RpcMessage[]).map((m) => handleMcpRpc(m, ctx)))
    ).filter((r): r is object => r !== null);
    return responses.length === 0
      ? new NextResponse(null, { status: 202, headers })
      : NextResponse.json(responses, { status: responses.some(response => corpusAuthorizationStatus(response) === 403) ? 403 : 200, headers });
  }

  const msg = body as RpcMessage;
  const modern = isModernRequest(request, msg);

  // 2026-07-28 §Server Validation: whoever reads the body MUST prove the
  // mirrored headers agree with it, so an intermediary routing on `Mcp-Name`
  // and a server executing `params.name` can never disagree. Applies to modern
  // requests only — earlier revisions define none of these headers.
  if (modern) {
    const mismatch = validateModernRequestHeaders(msg, (name) => request.headers.get(name));
    if (mismatch) {
      return NextResponse.json(headerMismatchError(msg?.id ?? null, mismatch), {
        status: 400,
        headers,
      });
    }
  }

  const response = await handleMcpRpc(msg, ctx);
  if (response === null) {
    return new NextResponse(null, { status: 202, headers });
  }
  return NextResponse.json(response, {
    status: corpusAuthorizationStatus(response) ?? (modern ? httpStatusForModernResponse(response) : 200),
    headers,
  });
}

/**
 * GET was the Streamable HTTP server→client SSE stream, which we never offered
 * and which 2026-07-28 removed outright. 405 is what the spec prescribes.
 */
export function GET() {
  return new NextResponse('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
}

/**
 * DELETE terminated a protocol-level session in `2025-03-26`…`2025-11-25`.
 * We were always stateless and 2026-07-28 removed sessions entirely, so the
 * spec's answer for an older client that tries it is 405.
 */
export function DELETE() {
  return new NextResponse('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
}
