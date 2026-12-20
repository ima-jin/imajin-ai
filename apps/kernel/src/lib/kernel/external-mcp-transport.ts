import {
  allowedPostmanTool, ExternalMcpError, POSTMAN_MCP_URL, type ExternalMcpCall,
} from './external-mcp-policy';
import { egressSafeFetch } from './egress-fetch';
import { parseUpstream, upstreamCallInput, upstreamCallUrl, type AppUpstream, type AppUpstreamCall } from './app-upstream-policy';
import type { RemoteCallEvidence } from './remote-mcp-audit';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const upstreamFailure = () => new ExternalMcpError(502, 'External MCP upstream unavailable');

/** Refuse echoes in keys, nested values, JSON-escaped text, URLs and base64. */
export function containsCredential(value: unknown, credential: string): boolean {
  const serialized = JSON.stringify(value);
  return [credential, JSON.stringify(credential).slice(1, -1), encodeURIComponent(credential),
    Buffer.from(credential).toString('base64'), Buffer.from(credential).toString('base64url')]
    .some(form => serialized.includes(form));
}
/** The same injection primitive for fixed MCP and registered-app passthrough. */
function credentialHeaders(credential: string, header = 'Authorization', prefix = 'Bearer ') {
  return { [header]: `${prefix}${credential}`, 'Content-Type': 'application/json' };
}

/** Response metadata is returned in JSON, never forwarded as HTTP headers. */
function upstreamResponseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ['ETag', 'Retry-After']) {
    const value = response.headers.get(name);
    if (value === null) continue;
    if (value.length > 1024 || !/^[\x20-\x7e]+$/.test(value)) throw upstreamFailure();
    headers[name] = value;
  }
  return headers;
}
/** No raw stream, arbitrary header, redirect or provider exception reaches the app. */
export async function forwardAppUpstream(target: AppUpstream, call: AppUpstreamCall, credential: string) {
  try {
    call = parseUpstream(upstreamCallInput, call);
    const url = upstreamCallUrl(target, call);
    if (containsCredential({ query: call.query, headers: call.headers }, credential)) throw upstreamFailure();
    const response = await egressSafeFetch(url, {
      method: call.method, body: call.body,
      headers: { ...call.headers, ...credentialHeaders(credential, target.credentialHeader, target.credentialPrefix) },
    }, { connector: 'app-upstream', timeoutMs: 30_000, allowPrivate: false });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw upstreamFailure();
    }
    const body = call.method === 'HEAD' || response.status === 204 ? '' : await readBounded(response, -1, false);
    const result = { status: response.status, body, headers: upstreamResponseHeaders(response) };
    let decoded: unknown = null;
    try { decoded = JSON.parse(body); } catch { /* Non-JSON upstream bodies remain bounded text. */ }
    if (containsCredential(result, credential) || containsCredential(decoded, credential)) throw upstreamFailure();
    return result;
  } catch {
    throw upstreamFailure();
  }
}
function sseMessages(text: string): unknown[] {
  // Only complete SSE events; a split JSON record is not a malformed response.
  const events = text.replaceAll('\r\n', '\n').split('\n\n');
  events.pop();
  return events.filter(event => event.split('\n').some(line => line.startsWith('data:')))
    .map(event => JSON.parse(event.split('\n').filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n')));
}
function isMatchingMessage(value: unknown, id: number): boolean {
  return !!value && typeof value === 'object' && 'id' in value && value.id === id;
}

/** Byte offset, not a decoded/re-encoded JSON digest; ignore post-result SSE traffic. */
function sseResponseEnd(bytes: Buffer, id: number): number | undefined {
  const delimiters = bytes.toString('latin1').matchAll(/\r?\n\r?\n/g);
  let start = 0;
  for (const delimiter of delimiters) {
    const end = delimiter.index + delimiter[0].length;
    if (sseMessages(bytes.subarray(start, end).toString('utf8')).some(message => isMatchingMessage(message, id))) return end;
    start = end;
  }
}

async function readBounded(response: Response, id: number, parseSse = true, evidence?: RemoteCallEvidence): Promise<string> {
  if (!response.body) throw upstreamFailure();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let responseEnd: number | undefined;
  let size = 0;
  const sse = parseSse && response.headers.get('content-type')?.includes('text/event-stream');
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void reader.cancel(); }, 30_000);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        if (!timedOut) evidence?.complete();
        break;
      }
      size += value.byteLength;
      chunks.push(value);
      if (size > MAX_RESPONSE_BYTES) throw upstreamFailure();
      if (sse) responseEnd = sseResponseEnd(Buffer.concat(chunks), id);
      if (responseEnd !== undefined) {
        evidence?.complete();
        break;
      }
    }
    if (timedOut) throw upstreamFailure();
    return Buffer.concat(chunks).subarray(0, responseEnd).toString('utf8');
  } finally {
    evidence?.chunk(Buffer.concat(chunks).subarray(0, responseEnd));
    clearTimeout(timer);
    await reader.cancel();
  }
}

/** Streamable HTTP may return either JSON or SSE; neither is streamed to callers. */
export async function readRpc(response: Response, id: number, evidence?: RemoteCallEvidence) {
  const text = await readBounded(response, id, true, evidence);
  const messages: unknown[] = response.headers.get('content-type')?.includes('text/event-stream')
    ? sseMessages(text)
    : [JSON.parse(text)];
  const message = messages.find(value => isMatchingMessage(value, id)) as { jsonrpc?: string; result?: unknown; error?: unknown } | undefined;
  if (message?.jsonrpc !== '2.0' || message.error || !message.result || typeof message.result !== 'object') {
    throw upstreamFailure();
  }
  return message.result as Record<string, unknown>;
}

/** Credential lifetime is one call; headers/session identifiers never leave here. */
export async function forwardPostmanCall(call: ExternalMcpCall, credential: string) {
  try {
    const signal = AbortSignal.timeout(30_000);
    const headers: Record<string, string> = {
      ...credentialHeaders(credential),
      Accept: 'application/json, text/event-stream',
    };
    const send = (message: unknown) => fetch(POSTMAN_MCP_URL, {
      method: 'POST', headers, body: JSON.stringify(message), signal,
      redirect: 'error', cache: 'no-store',
    });
    const initialized = await send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'imajin-kernel', version: '1.0' } },
    });
    if (!initialized.ok) throw upstreamFailure();
    const init = await readRpc(initialized, 1);
    if (init.protocolVersion !== '2025-06-18') throw upstreamFailure();
    const session = initialized.headers.get('mcp-session-id');
    if (session) headers['Mcp-Session-Id'] = session;
    headers['MCP-Protocol-Version'] = '2025-06-18';
    const notification = await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await notification.body?.cancel();
    if (!notification.ok) throw upstreamFailure();
    const response = await send({ jsonrpc: '2.0', id: 2, method: call.method, params: call.params ?? {} });
    if (!response.ok) { await response.body?.cancel(); throw upstreamFailure(); }
    const result = await readRpc(response, 2);
    if (containsCredential(result, credential) || result.isError) throw upstreamFailure();
    if (call.method === 'tools/list') {
      if (!Array.isArray(result.tools)) throw upstreamFailure();
      result.tools = result.tools.filter(tool => tool && typeof tool.name === 'string' && allowedPostmanTool(tool.name));
    }
    const envelope = { jsonrpc: '2.0', id: call.id, result };
    if (containsCredential(envelope, credential)) throw upstreamFailure();
    return envelope;
  } catch {
    // Neither provider messages nor thrown fetch errors are safe to log/return.
    throw upstreamFailure();
  }
}
