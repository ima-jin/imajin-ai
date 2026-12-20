import { NextResponse, type NextRequest } from 'next/server';
import { resolveEffectiveDid } from '@imajin/auth';
import { getClientIP, rateLimit } from '@imajin/config';
import { resolveNativeConnectorOwner } from '@/src/lib/kernel/native-connector-owner';
import { corsHeaders } from '@/src/lib/kernel/cors';
import { connect, connectionStatus, readInventory, receiveWebhook, revoke } from './service';
import { TailscaleError } from './protocol';

/** Stream bound, not just a caller-supplied Content-Length. */
export async function boundedBody(request: Request, max = 16_384): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) throw new TailscaleError(400, 'A body is required');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > max) throw new TailscaleError(413, 'Request body too large');
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel();
  }
}

type Handler = (request: NextRequest) => Promise<unknown>;

/** Errors are allowlisted; secret-bearing upstream/vault errors never leave this boundary. */
function safeRoute(handler: Handler, status = 200) {
  return async (request: NextRequest) => {
    const headers = { ...corsHeaders(request), 'Cache-Control': 'no-store' };
    try {
      return NextResponse.json(await handler(request), { status, headers });
    } catch (error) {
      return NextResponse.json({
        error: error instanceof TailscaleError ? error.message : 'Tailscale operation unavailable',
      }, { status: error instanceof TailscaleError ? error.status : 503, headers });
    }
  };
}

async function owner(request: NextRequest): Promise<string> {
  const result = await resolveNativeConnectorOwner(request);
  if (!result.ok) throw new TailscaleError(result.status, result.error);
  if (request.nextUrl.searchParams.has('slot')) {
    throw new TailscaleError(400, 'Tailscale inventory is principal-scoped; slots are not supported');
  }
  return result.ownerDid;
}

export const statusRoute = safeRoute(async request => connectionStatus(await owner(request)));
export const sealRoute = safeRoute(async request => {
  const did = await owner(request);
  if (rateLimit(`tailscale-connect:${did}`, 10, 60_000).limited) {
    throw new TailscaleError(429, 'Too many connection attempts');
  }
  let body: unknown;
  try { body = JSON.parse(await boundedBody(request)); } catch (error) {
    if (error instanceof TailscaleError) throw error;
    throw new TailscaleError(400, 'Invalid JSON body');
  }
  return connect(did, body);
}, 201);
export const revokeRoute = safeRoute(async request => revoke(await owner(request)));
export const inventoryRoute = safeRoute(async request => {
  const result = await resolveEffectiveDid(request, { scope: 'tailscale:read', service: 'connections' });
  if (!result.ok) throw new TailscaleError(result.status, result.error);
  if (request.nextUrl.searchParams.size > 0) throw new TailscaleError(400, 'Inventory has no principal or slot selector');
  return readInventory(result.effectiveDid);
});
export const webhookRoute = safeRoute(async request => {
  if (rateLimit(`tailscale-webhook:${getClientIP(request)}`, 60, 60_000).limited) {
    throw new TailscaleError(429, 'Too many webhook requests');
  }
  const did = request.nextUrl.searchParams.get('principal');
  if (!did || !/^did:[a-z0-9]+:[a-zA-Z0-9:_-]{1,256}$/.test(did)) {
    throw new TailscaleError(400, 'A valid principal DID is required');
  }
  return receiveWebhook(did, await boundedBody(request, 262_144), request.headers.get('Tailscale-Webhook-Signature'));
});
