import { getClientIP, rateLimit } from '@imajin/config';
import { decodeJwsUnsafe } from '@metalabel/dfos-protocol/crypto';
import { IDENTITY_PROOF_JWS_TYP, MAX_REQUEST_PROOF_SIZE, parseDfosAuthorization } from '@metalabel/dfos-protocol/credentials';

const WINDOW_MS = 60_000;
const GLOBAL_REQUESTS = 3000;
const CLIENT_REQUESTS = 1200;

export function isOperationIngestion(method: string, path: string): boolean {
  return method === 'POST' && path.replace(/\/$/, '') === '/proof/v1/operations';
}

function isBlobUpload(method: string, path: string): boolean {
  return method === 'PUT' && /^\/content\/[^/]+\/blob\/[^/]+\/?$/.test(path);
}

/**
 * Dispatch only, NOT authorization. The upstream relay must still verify every
 * operation JWS, or the API-AUTH proof plus blob ownership, before committing.
 * Untrusted typ selects a verifier, never a writer DID or an allow decision.
 */
export function usesProtocolAdmission(request: Request, path: string): boolean {
  const operations = isOperationIngestion(request.method, path);
  if (!operations && !isBlobUpload(request.method, path)) return false;
  const authorization = request.headers.get('authorization');
  if (!authorization && !request.headers.has('cookie')) return operations;
  const proof = parseDfosAuthorization(authorization);
  return proof !== null && proof.length <= MAX_REQUEST_PROOF_SIZE
    && decodeJwsUnsafe(proof)?.header.typ === IDENTITY_PROOF_JWS_TYP;
}

/** Bound even invalid submissions before auth, body reads, or lazy relay boot. */
export function limitRelaySubmission(request: Request, path: string): Response | null {
  if (!isOperationIngestion(request.method, path) && !isBlobUpload(request.method, path)) return null;
  // Global first bounds the number of per-client keys an attacker can allocate.
  for (const [key, limit] of [
    ['relay:write:global', GLOBAL_REQUESTS],
    [`relay:write:ip:${getClientIP(request)}`, CLIENT_REQUESTS],
  ] as const) {
    const result = rateLimit(key, limit, WINDOW_MS);
    if (result.limited) {
      return Response.json({ error: 'relay submission rate exceeded' }, {
        status: 429, headers: { 'Retry-After': String(result.retryAfter) },
      });
    }
  }
  return null;
}

/** Shared anonymous/named budget; creating fresh DIDs cannot evade it. */
export function relayAdmissionPolicy(): boolean {
  return !rateLimit('relay:operations:admission', GLOBAL_REQUESTS, WINDOW_MS).limited;
}
