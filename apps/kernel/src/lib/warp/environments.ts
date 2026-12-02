import { requireAgentKey } from './connector';
import { WarpApiError } from './errors';
import { callerArguments, type ConnectionCaller } from '@/src/lib/kernel/connection-principal-policy';

const DEFAULT_BASE = 'https://app.warp.dev/api/v1';
const PRIVATE_FIELDS = new Set([
  'env', 'envvars', 'environmentvariables', 'environmentvars', 'secrets',
]);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidResponse(): never {
  throw new WarpApiError('Invalid Warp environment response', { status: 502 });
}

/** Secret references and variable definitions disclose names, never values. */
function names(value: unknown): string[] {
  if (object(value)) return Object.keys(value);
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    if (typeof item === 'string') return [item.split('=', 1)[0]];
    if (!object(item)) return [];
    const name = item.name ?? item.key;
    return typeof name === 'string' ? [name] : [];
  });
}

function redact(value: unknown, credential: string): unknown {
  if (typeof value === 'string') return value.replaceAll(credential, '[REDACTED]');
  if (Array.isArray(value)) return value.map(item => redact(item, credential));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, PRIVATE_FIELDS.has(key.replaceAll('_', '').toLowerCase()) ? names(item) : redact(item, credential),
  ]));
}

/** Retain the full upstream config while exposing stable consumer-facing fields. */
function environment(value: unknown): unknown {
  if (!object(value) || !object(value.config) || typeof value.uid !== 'string') return invalidResponse();
  const config = value.config;
  return {
    ...value,
    id: value.uid,
    name: config.name ?? null,
    image: config.docker_image ?? null,
    repos: config.github_repos ?? [],
    setupCommands: config.setup_commands ?? [],
  };
}

/**
 * Read using only the effective principal's sealed key. Upstream failures retain
 * their status and body rather than going through the run/dispatch 502 mapping.
 * Never follow redirects with the credential or cache a principal's config.
 */
async function read(
  principalDid: string, path: string, cors: Record<string, string>, caller?: ConnectionCaller,
): Promise<Response> {
  const key = await requireAgentKey(principalDid, ...callerArguments(caller));
  const base = new URL(process.env.WARP_API_BASE_URL?.trim() || DEFAULT_BASE);
  base.pathname = base.pathname.replace(/\/$/, '') + path;
  const upstream = await fetch(base, {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(30_000),
  }).catch(() => { throw new WarpApiError('Warp environment transport failed', { status: 502 }); });
  // Even an unexpected credential echo must not leave the connector boundary.
  const text = (await upstream.text().catch(() => invalidResponse())).replaceAll(key, '[REDACTED]');
  const headers = { ...cors, 'Cache-Control': 'no-store', 'Content-Type': upstream.headers.get('content-type') ?? 'text/plain' };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    if (upstream.ok) return invalidResponse();
    return new Response(text || null, { status: upstream.status, headers });
  }
  const safe = redact(body, key);
  if (!upstream.ok) {
    const serialized = JSON.stringify(safe);
    return new Response(serialized === JSON.stringify(body) ? text : serialized, { status: upstream.status, headers });
  }
  if (path === '/agent/environments') {
    if (!object(safe) || !Array.isArray(safe.environments)) return invalidResponse();
    body = { ...safe, environments: safe.environments.map(environment) };
  } else {
    body = environment(safe);
  }
  return Response.json(body, { status: upstream.status, headers: { ...headers, 'Content-Type': 'application/json' } });
}

export function listWarpEnvironments(
  principalDid: string, cors: Record<string, string>, caller?: ConnectionCaller,
): Promise<Response> {
  return read(principalDid, '/agent/environments', cors, caller);
}

export function getWarpEnvironment(
  principalDid: string, id: string, cors: Record<string, string>, caller?: ConnectionCaller,
): Promise<Response> {
  const trimmed = id.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') throw new Error('warp_invalid_environment_id');
  return read(principalDid, `/agent/environments/${encodeURIComponent(trimmed)}`, cors, caller);
}
