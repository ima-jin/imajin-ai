/**
 * Shared types for the kernel-inference passthrough shim (imajin-ai#1926).
 */

/**
 * One OpenClaw "custom provider" route.
 *
 * `id` is the path segment OpenClaw's custom-provider `baseUrl` can point at
 * directly (`http://127.0.0.1:PORT/{id}/v1/chat/completions`) — the
 * unambiguous, preferred wiring, since each upstream gets its own OpenClaw
 * custom-provider entry anyway (imajin-ai#1922 Phase 1: one `BRAIN_CONNECTORS`
 * entry per provider). `modelPrefixes` is an optional override for callers that share a
 * single `baseUrl`/`/v1/chat/completions` and rely on the `model` field in the
 * request body to select a route instead.
 *
 * The kernel resolves `principalDid` to the current live authorization at
 * mint time. No grant identifier is persisted by this proxy (#3041).
 */
export interface ProviderRouteConfig {
  /** Stable route id, e.g. 'xai', 'openai', 'gemini', 'moonshot', 'anthropic'. */
  id: string;
  /** The owner DID whose sealed connector card this route spends against. */
  principalDid: string;
  /** Org selector only; kernel verifies principalDid's authority on every call. */
  actingAs?: string;
  /** @deprecated Ignored; accepted only for migrating old route files. */
  attestationId?: string;
  /** Model-id prefixes that select this route on the unprefixed `/v1/chat/completions` path. */
  modelPrefixes?: string[];
  /**
   * Break-glass direct endpoint (OpenAI-compatible `/chat/completions` base),
   * e.g. `https://api.x.ai/v1`. Omit to disable fallback for this route —
   * a kernel 5xx/timeout then surfaces the kernel's own error to the caller.
   */
  directBaseUrl?: string;
  /**
   * Name of the environment variable holding the direct provider API key.
   * Never the key itself — config files carry no secrets (imajin-ai#1926).
   */
  directApiKeyEnvVar?: string;
}

export interface ProxyConfig {
  githubChannel?: import('./github-channel.js').GithubChannelConfig;
  /** Default is agent. host-static is exclusively for separate non-agent host consumers. */
  authMode?: 'agent' | 'host-static';
  host: string;
  port: number;
  kernelBaseUrl: string;
  /** Time-to-first-byte deadline for the kernel call, in milliseconds. */
  kernelTimeoutMs: number;
  /** Time-to-first-byte deadline for a break-glass direct call, in milliseconds. */
  directTimeoutMs: number;
  appDid: string;
  /** Raw hex Ed25519 private key seed. Never logged, never echoed in any response. */
  appPrivateKey: string;
  /** Presence only; deprecated grant env values are never retained or logged. */
  legacyGrantIdConfigured?: boolean;
  routes: ProviderRouteConfig[];
  /**
   * Public origin the kernel's MCP surface is issued/verified against (#2368)
   * — must match `apps/kernel/src/lib/mcp/oauth-config.ts`'s `getMcpIssuer()`
   * (`MCP_PUBLIC_URL` there too; same name, same default), NOT `kernelBaseUrl`.
   * The `/mcp` route's app-token audience (RFC 8707) is `${mcpPublicUrl}/mcp`,
   * which in prod is a different origin than `kernelBaseUrl` (the front-door
   * `KERNEL_BASE_URL` this proxy otherwise dials for `/infer/v1/*`) — see
   * `mcp-handler.ts`.
   */
  mcpPublicUrl: string;
}

export interface MintedToken {
  token: string;
  expiresIn: number;
  scopes: string[];
}
