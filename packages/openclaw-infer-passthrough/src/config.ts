/**
 * Config loading (imajin-ai#1926). Two sources, deliberately kept apart:
 *
 *   - Environment variables carry every secret (the app's Ed25519 private
 *     key, and each route's break-glass direct API key) and the small set of
 *     host-wiring knobs (bind host/port, kernel base URL, timeouts).
 *   - `INFER_PROXY_ROUTES_CONFIG` points at a JSON file holding the
 *     non-secret route table (`ProviderRouteConfig[]`) — provider ids,
 *     principal DIDs, optional model prefixes, and *names* of the env vars
 *     holding each route's direct API key (never the key itself). This file
 *     is safe to commit to the gateway host's own config repo/dotfiles;
 *     nothing in it can mint a token or call a provider on its own.
 *
 * See the README for the exact env var names and the JSON shape.
 */
import { readFileSync } from 'node:fs';
import type { ProviderRouteConfig, ProxyConfig } from './types.js';
import { loadGithubChannelFile } from './github-channel.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;
const DEFAULT_KERNEL_TIMEOUT_MS = 20_000;
const DEFAULT_DIRECT_TIMEOUT_MS = 20_000;
// Mirrors apps/kernel/src/lib/mcp/oauth-config.ts's `getMcpIssuer()` default
// exactly (#2368) — same env var name, same fallback value — so a deployment
// that never split its MCP issuer off from its kernel front door needs no new
// config at all, while one that did (prod: `mcp.imajin.ai` vs `jin.imajin.ai`)
// can point this proxy at the same value the kernel itself resolves.
const DEFAULT_MCP_PUBLIC_URL = 'https://mcp.imajin.ai';

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) {
    throw new Error(`${name} is required (see packages/openclaw-infer-passthrough/README.md)`);
  }
  return value;
}

function parsePositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function isValidRoute(value: unknown, requirePrincipal: boolean): value is ProviderRouteConfig {
  if (!value || typeof value !== 'object') return false;
  const route = value as Record<string, unknown>;
  return (
    typeof route.id === 'string' &&
    route.id.length > 0 &&
    (!requirePrincipal || (typeof route.principalDid === 'string' && route.principalDid.trim().length > 0)) &&
    (route.actingAs === undefined || (typeof route.actingAs === 'string' && /^did:[a-z0-9]+:[^\s]+$/.test(route.actingAs))) &&
    (route.modelPrefixes === undefined ||
      (Array.isArray(route.modelPrefixes) && route.modelPrefixes.every((prefix) => typeof prefix === 'string' && prefix.length > 0)))
  );
}

export function loadRoutes(configPath: string, requirePrincipal = true): ProviderRouteConfig[] {
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch (err) {
    throw new Error(`Could not read routes config at ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Routes config at ${configPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!Array.isArray(parsed)) {
    throw new TypeError(`Routes config at ${configPath} must be a JSON array of route entries`);
  }

  const invalid = parsed.filter((entry) => !isValidRoute(entry, requirePrincipal));
  if (invalid.length > 0) {
    throw new Error(
      `Routes config at ${configPath} has ${invalid.length} invalid entr${invalid.length === 1 ? 'y' : 'ies'} (id and principalDid required; actingAs must be a DID; modelPrefixes must be non-empty strings)`,
    );
  }

  const routes = parsed.map((entry) => ({ principalDid: '', ...entry })) as ProviderRouteConfig[];
  const seenIds = new Set<string>();
  for (const route of routes) {
    if (seenIds.has(route.id)) {
      throw new Error(`Routes config at ${configPath} has a duplicate route id: ${route.id}`);
    }
    seenIds.add(route.id);
  }
  return routes;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  const authMode = env.INFER_PROXY_AUTH_MODE ?? 'agent';
  if (authMode !== 'agent' && authMode !== 'host-static') {
    throw new Error('INFER_PROXY_AUTH_MODE must be agent or host-static');
  }
  const hostStatic = authMode === 'host-static';
  const routesPath = env.INFER_PROXY_ROUTES_CONFIG;
  const routes = routesPath
    ? loadRoutes(routesPath, hostStatic)
    : ['openai', 'anthropic', 'mcp'].map((id) => ({
        id,
        principalDid: hostStatic ? requireEnv(env, 'INFER_PROXY_PRINCIPAL_DID') : '',
      }));
  return {
    githubChannel: env.INFER_PROXY_GITHUB_CHANNEL_CONFIG
      ? loadGithubChannelFile(env.INFER_PROXY_GITHUB_CHANNEL_CONFIG) : undefined,
    authMode,
    host: env.INFER_PROXY_HOST || DEFAULT_HOST,
    port: parsePositiveInt(env, 'INFER_PROXY_PORT', DEFAULT_PORT),
    kernelBaseUrl: requireEnv(env, 'KERNEL_BASE_URL'),
    kernelTimeoutMs: parsePositiveInt(env, 'KERNEL_TIMEOUT_MS', DEFAULT_KERNEL_TIMEOUT_MS),
    directTimeoutMs: parsePositiveInt(env, 'DIRECT_TIMEOUT_MS', DEFAULT_DIRECT_TIMEOUT_MS),
    appDid: hostStatic ? requireEnv(env, 'OPENCLAW_APP_DID') : '',
    appPrivateKey: hostStatic ? requireEnv(env, 'OPENCLAW_APP_PRIVATE_KEY') : '',
    legacyGrantIdConfigured: Object.keys(env).some((name) =>
      /^(?:INFER_PROXY|OPENCLAW)_(?:.*_)?(?:GRANT|ATTESTATION)_ID$/.test(name)),
    routes,
    mcpPublicUrl: env.MCP_PUBLIC_URL || DEFAULT_MCP_PUBLIC_URL,
  };
}

/** Resolve a route's break-glass direct API key from env, or undefined if unconfigured. */
export function resolveDirectApiKey(route: ProviderRouteConfig, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!route.directApiKeyEnvVar) return undefined;
  return env[route.directApiKeyEnvVar] || undefined;
}
