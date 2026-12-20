/**
 * Shared low-level HTTP call to the corpus service (#1730 / #1772).
 *
 * Both consumers of the corpus service — the MCP proxy tools
 * (`mcp/tools/corpus.ts`) and the DID-dashboard client (`corpus-client.ts`) —
 * make the exact same kind of call: `METHOD /corpus/:did/<path>` with a fresh
 * `CorpusAccessClaim` attached. This module is the single place that shape
 * lives, so the two callers differ only in which error type they throw on a
 * non-2xx response (an in-band `Error` for the MCP tool-call convention vs.
 * `CorpusServiceError` for the dashboard route-handler convention).
 */
import { corpusAccessClaimHeader, type CorpusAccessScope } from './corpus-access-claim';
import { authorizeCorpusOwner, resolveCorpusDid } from './corpus-owner';
import { ConnectionRemovedError } from './connection-slots';
import { corpusDelegationAllows, type CorpusCallContext } from './corpus-call-context';

const GITHUB_OPERATIONS = new Set(['/ingest', '/sources', '/sync', '/crawl']);

async function githubCredentialHeaders(principalDid: string, ownerDid: string, path: string, body: unknown, context?: CorpusCallContext): Promise<Record<string, string>> {
  if (!GITHUB_OPERATIONS.has(path) || !body || typeof body !== 'object') return {};
  const input = body as { source?: unknown; credentialRef?: unknown };
  if (typeof input.source !== 'string' || !input.source.startsWith('github:')) return {};
  let ref = input.credentialRef;
  // Sync/crawl always use the persisted connector, never a caller's override.
  if (path === '/sync' || path === '/crawl' || ref === undefined) {
    const status = await corpusHttpRequest('GET', principalDid, 'corpus:read', '/status', undefined, ownerDid, context);
    const payload = status.payload as { sources?: { source: string; credentialRef?: string }[] } | null;
    if (!status.ok || !Array.isArray(payload?.sources)) return {};
    ref = payload?.sources?.find(source => source.source === input.source)?.credentialRef;
  }
  if (typeof ref !== 'string') return {};
  try {
    const { resolveCorpusGitHubCredential } = await import('../github/corpus-credential');
    const token = await resolveCorpusGitHubCredential(ownerDid, input.source, ref);
    return { 'X-Corpus-GitHub-Credential': token, 'X-Corpus-Credential-Ref': ref };
  } catch (err) {
    if (err instanceof ConnectionRemovedError) throw err;
    // Corpus records a safe source error. Never forward vault/provider errors.
    return {};
  }
}

function sourceIsSearchFilter(path: string, scope: CorpusAccessScope, context?: CorpusCallContext): boolean {
  return context?.searchLayer === true && path === '/search' && scope === 'corpus:read';
}

function sourceOwnerError(sources: string[], owners: string[], principalDid: string, ownerDid: string, scope: CorpusAccessScope): CorpusHttpResult | undefined {
  if (scope === 'corpus:write' && ownerDid !== principalDid && owners.every(owner => owner === principalDid)
    && sources.some(source => source.startsWith('local:'))) {
    return { ok: false, status: 403, statusText: 'Forbidden', payload: { error: 'Workspace sources belong to the principal corpus' } };
  }
  if (owners.some(owner => owner !== ownerDid)) {
    return { ok: false, status: 400, statusText: 'Mixed corpus owners', payload: { error: 'A batch must have one corpus owner' } };
  }
}

/** Base URL of the corpus service (internal network only). */
export function corpusServiceUrl(): string {
  return process.env.CORPUS_SERVICE_URL || 'http://localhost:8003';
}

function corpusRequestSources(body: unknown, filterOnly = false): string[] {
  if (filterOnly) return [];
  const records = Array.isArray(body) ? body : [body];
  return [...new Set(records.flatMap(value =>
    value !== null && typeof value === 'object' && typeof value.source === 'string' ? [value.source] : []))];
}

export interface CorpusHttpResult {
  ok: boolean;
  status: number;
  statusText: string;
  payload: unknown;
}

/**
 * Calls `/corpus/:did/<path>` on the corpus service and returns the raw
 * result (status + parsed JSON body, if any). Never throws on a non-2xx
 * response — callers decide what to raise, via `corpusErrorMessage` below.
 */
export async function corpusHttpRequest(
  method: 'GET' | 'POST' | 'DELETE',
  did: string,
  scope: CorpusAccessScope,
  path: string,
  body?: unknown,
  targetDid?: string,
  operation?: string | CorpusCallContext,
): Promise<CorpusHttpResult> {
  const context = typeof operation === 'string' ? { tool: operation } : operation;
  const principalDid = context?.memberDid ?? did;
  const actorDid = context?.actorDid ?? did;
  const sources = corpusRequestSources(body, sourceIsSearchFilter(path, scope, context));
  const owners = await Promise.all(sources.map(source => resolveCorpusDid(source, principalDid)));
  const ownerDid = targetDid ?? owners[0] ?? principalDid;
  const ownerError = sourceOwnerError(sources, owners, principalDid, ownerDid, scope);
  if (ownerError) return ownerError;
  if (!await corpusDelegationAllows(actorDid, context?.memberDid, ownerDid, scope)) {
    return { ok: false, status: 403, statusText: 'Forbidden', payload: { error: `A live member delegation including ${scope} for this corpus is required` } };
  }
  if (!await authorizeCorpusOwner(context?.memberDid ?? actorDid, ownerDid, scope)) {
    return { ok: false, status: 403, statusText: 'Forbidden', payload: { error: `Active group membership with ${scope} or an owner-issued ${scope} grant is required` } };
  }
  if ((context?.tool && targetDid !== undefined) || ownerDid !== actorDid) {
    const { recordCorpusAccess } = await import('./corpus-audit');
    await recordCorpusAccess({
      callerDid: actorDid, targetDid: ownerDid, tool: context?.tool ?? `${method} ${path}`, scope,
      ...(context?.memberDid ? { memberDid: context.memberDid } : {}),
    });
  }
  const url = `${corpusServiceUrl()}/corpus/${encodeURIComponent(ownerDid)}${path}`;
  let credentialHeaders: Record<string, string>;
  try {
    credentialHeaders = method === 'POST' && scope === 'corpus:write'
      ? await githubCredentialHeaders(did, ownerDid, path, body, context)
      : {};
  } catch (err) {
    if (!(err instanceof ConnectionRemovedError)) throw err;
    return { ok: false, status: 410, statusText: 'Connection removed', payload: { error: 'Connection removed. Select another connection explicitly.', code: 'connection_removed' } };
  }
  const response = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: await corpusAccessClaimHeader(ownerDid, scope, principalDid),
      ...credentialHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch(() => { throw new Error('Corpus service transport failed'); });

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON body (e.g. an empty error page from an intermediary). The status
    // code alone still drives the ok/error branch below.
  }

  return { ok: response.ok, status: response.status, statusText: response.statusText, payload };
}

/** Extracts a human-readable error message from a failed `CorpusHttpResult`. */
export function corpusErrorMessage(result: CorpusHttpResult): string {
  const { payload, statusText } = result;
  return payload !== null && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string'
    ? (payload as { error: string }).error
    : statusText || 'request failed';
}
