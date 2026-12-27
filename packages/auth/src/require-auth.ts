import { createLogger } from '@imajin/logger';
import { getVaultInternalApiKey } from "./internal-post";
import { VAULT_NOT_READY } from "./vault-not-ready";
const log = createLogger('auth');

import { NextResponse } from "next/server.js";
import { SESSION_COOKIE_NAME } from "@imajin/config";
import type { Identity, AuthResult, AuthError } from "./types";
import { resolveSessionData, sessionIdentity } from "./session-resolver";
import { internalFetch, InternalFetchError } from "./internal-fetch.cjs";

const getAuthUrl = () => process.env.AUTH_SERVICE_URL!;

/**
 * This node's public origin, for the onboarding discovery pointer added to
 * 401/403 error bodies (#1899). Mirrors apps/kernel's `nodeUrl()` resolution
 * order exactly (`APP_URL` -> `NEXT_PUBLIC_BASE_URL` -> service-prefix
 * convention) so the URL this package hands back always matches the one the
 * agent card itself advertises. Duplicated rather than imported: this
 * package must not depend on apps/kernel (same package-boundary rule as
 * packages/bus, which must not import apps/kernel either).
 */
function nodeOrigin(): string {
  const explicit = process.env.APP_URL || process.env.NEXT_PUBLIC_BASE_URL;
  if (explicit) {
    try {
      const { origin } = new URL(explicit);
      if (origin !== "null") return origin;
    } catch {
      // Malformed env var — fall through to the service-prefix convention.
    }
  }
  const prefix = process.env.NEXT_PUBLIC_SERVICE_PREFIX ?? "https://";
  const domain = process.env.NEXT_PUBLIC_DOMAIN ?? "imajin.ai";
  const scheme = prefix.startsWith("http://") ? "http" : "https";
  const prefixHost = stripTrailingSlashes(prefix.replace(/^https?:\/\//, ""));
  const host = prefixHost.includes(".") ? prefixHost : domain;
  return `${scheme}://${host}`;
}

/** Connector-only selection may use the existing live agent-delegation record. */
async function delegatedActingAs(callerDid: string, principalDid: string): Promise<ActingAsResult> {
  const internalKey = process.env.AUTH_INTERNAL_API_KEY;
  if (!internalKey) return { valid: false };
  const response = await internalFetch(`${getAuthUrl()}/api/internal/verify-delegation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-key": internalKey },
    body: JSON.stringify({ agentDid: callerDid, principalDid }),
    cache: "no-store",
  });
  if (!response.ok) return { valid: false };
  const data = await response.json();
  return data.allowed === true ? { valid: true, role: 'agent', allowedServices: null } : { valid: false };
}

/**
 * Trim trailing slashes without a regex — `/\/+$/` was flagged as
 * super-linear on attacker-controlled input (SonarCloud typescript:S8786).
 * `NEXT_PUBLIC_SERVICE_PREFIX` is operator-configured, not request input,
 * but this is just as clear and has no backtracking risk at all.
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

/** URL of this node's agent card — see {@link nodeOrigin} for why it is derived here. */
export function agentCardUrl(): string {
  return `${nodeOrigin()}/.well-known/agent.json`;
}

/**
 * Build the standard JSON error response for an {@link AuthError} returned by
 * `requireAuth()` / `requireHardDID()` (#1899). Every rejection carries an
 * `onboarding` pointer to the agent card so a caller — human or a stranger's
 * agent holding an unknown or ungranted key — learns how to become a known
 * one, without changing the status code or weakening the underlying check.
 */
export function authErrorResponse(authError: AuthError): NextResponse {
  return NextResponse.json(
    { error: authError.error, onboarding: agentCardUrl() },
    { status: authError.status },
  );
}

/** Parse a single cookie value from a raw Cookie header string */
function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const match = new RegExp(String.raw`(?:^|;\s*)${name}=([^;]*)`).exec(cookieHeader);
  return match ? decodeURIComponent(match[1]) : null;
}

export interface AuthOptions {
  /** Connector invocation routes enforce a separate per-member key grant after selection. */
  allowMemberActAs?: boolean;
  sessionOnly?: boolean; // If true, accept only a user session cookie, never a Bearer credential
  verifyChain?: boolean; // If true, also verify the chain is valid (not just session)
  service?: string;      // If set, validate that acting-as controller has access to this service
  permissions?: string[]; // If set, restrict what acting-as roles can do (e.g. ['read'])
}

/**
 * Extract session cookie value from a cookie header string.
 */
function extractSessionCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(";").map((c) => c.trim());
  const match = cookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`));
  if (!match) return null;
  return match.split("=")[1] || null;
}

/**
 * Validate a session cookie against auth service.
 */
async function validateSessionCookie(
  token: string
): Promise<AuthResult | AuthError> {
  const started = Date.now();
  try {
    const data = await resolveSessionData(token);
    if (!data) {
      return { error: "Invalid or expired session", status: 401 };
    }
    const identity = sessionIdentity(data);

    if (!identity.id) {
      return { error: "Invalid session data", status: 401 };
    }

    return { identity };
  } catch (error) {
    log.error({
      causeCode: error instanceof InternalFetchError ? error.code : 'SESSION_RESOLVER_FAILED',
      targetPath: error instanceof InternalFetchError ? error.targetPath : '/auth/api/session',
      durationMs: Date.now() - started,
    }, "[AUTH] Session validation failed");
    return { error: "Auth service unavailable", status: 503 };
  }
}

/**
 * Validate a Bearer token against auth service.
 */
async function validateBearerToken(
  token: string
): Promise<AuthResult | AuthError> {
  try {
    const response = await internalFetch(`${getAuthUrl()}/api/validate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });

    if (!response.ok) {
      return { error: "Invalid or expired token", status: 401 };
    }

    const data = await response.json();
    if (!data.valid || !data.identity) {
      return { error: "Invalid token", status: 401 };
    }

    return { identity: data.identity };
  } catch (error) {
    log.error({ err: String(error) }, "[AUTH] Token validation failed");
    return { error: "Auth service unavailable", status: 503 };
  }
}

export interface ActingAsResult {
  valid: boolean;
  notReady?: boolean;
  role?: string;                     // e.g. 'owner', 'admin', 'agent'
  allowedServices?: string[] | null; // null = full access
}

/**
 * Validate that a caller is an active owner or admin controller of a group DID.
 * Checks controller service restrictions when the caller supplies a service.
 * Uses the internal API to avoid recursive auth checks.
 *
 * Exported (#2639) so the kernel's app-token mint can run this SAME gate once, at
 * issuance, instead of growing a second group-authority check. `requireAuth`
 * still calls it per request via `applyActingAs`.
 */
export async function validateActingAs(
  callerDid: string,
  groupDid: string,
  service?: string,
  options?: { allowMember?: boolean },
): Promise<ActingAsResult> {
  const authUrl = getAuthUrl();
  const internalApiKey = getVaultInternalApiKey();
  if (!internalApiKey) {
    return { valid: false, notReady: true };
  }
  try {
    const res = await internalFetch(
      `${authUrl}/api/groups/${encodeURIComponent(groupDid)}/controllers/${encodeURIComponent(callerDid)}`,
      {
        headers: { Authorization: `Bearer ${internalApiKey}` },
        cache: "no-store",
      }
    );
    if (!res.ok) return { valid: false };
    const data = await res.json();
    const roles = options?.allowMember ? ["owner", "admin", "maintainer", "agent", "member"] : ["owner", "admin", "maintainer", "agent"];
    if (data.valid !== true) {
      return options?.allowMember ? await delegatedActingAs(callerDid, groupDid) : { valid: false };
    }
    if (!roles.includes(data.role)) {
      return { valid: false };
    }

    const allowedServices: string[] | null = data.allowedServices ?? null;

    // Empty/malformed restrictions grant nothing. Preserve optional-service
    // compatibility for legacy direct callers; resolveEffectiveDid requires it.
    if (allowedServices !== null && (
      !Array.isArray(allowedServices) || allowedServices.length === 0 ||
      (service !== undefined && !allowedServices.includes(service))
    )) {
      return { valid: false };
    }

    return { valid: true, role: data.role, allowedServices };
  } catch (err) {
    log.error({ err: String(err) }, "[AUTH] Act-as validation failed");
    return { valid: false };
  }
}

/**
 * Authenticate via session cookie first, falling back to a Bearer token.
 */
async function authenticateRequest(request: Request, sessionOnly = false): Promise<AuthResult | AuthError> {
  const cookieHeader = request.headers.get("cookie");
  const sessionToken = extractSessionCookie(cookieHeader);
  if (sessionToken) {
    if (sessionOnly && !hasSessionTokenHeader(sessionToken)) {
      return { error: "User session required", status: 401 };
    }
    return validateSessionCookie(sessionToken);
  }
  if (sessionOnly) return { error: "User session required", status: 401 };

  const auth = request.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    return validateBearerToken(auth.slice(7));
  }

  return { error: "Not authenticated", status: 401 };
}
/**
 * Reject credential-type confusion before the auth service verifies the JWT.
 * Session JWTs have no typ (legacy/current mint) or JWT; app tokens declare
 * app+jwt / app-service+jwt and cannot become sessions by moving into a cookie.
 * This unverified header check grants nothing: validateSessionCookie still
 * validates signature, expiry and identity via the canonical session endpoint.
 */
function hasSessionTokenHeader(token: string): boolean {
  try {
    const [header, payload, signature] = token.split(".");
    if (!header || !payload || !signature) return false;
    const parsed: unknown = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const typ = (parsed as { typ?: unknown }).typ;
    return typ === undefined || typ === "JWT";
  } catch {
    return false;
  }
}

/**
 * When requested, verify the identity's chain and record the result on it.
 * Mutates `identity` in place; never fails the overall auth flow.
 */
async function applyChainVerification(identity: Identity): Promise<void> {
  try {
    const chainRes = await internalFetch(
      `${getAuthUrl()}/api/identity/${encodeURIComponent(identity.id)}/verify`
    );
    if (chainRes.ok) {
      const chainData = await chainRes.json();
      identity.chainVerified = chainData.chain?.valid ?? false;
    } else {
      identity.chainVerified = false;
    }
  } catch (err) {
    log.error({ err: String(err) }, "[AUTH] Chain verification failed");
    identity.chainVerified = false;
  }
}

/** Read the X-Acting-As value from header, NextRequest cookie API, or raw Cookie header. */
function extractActingAsValue(request: Request): string | null {
  return request.headers.get("x-acting-as")
    || (request as { cookies?: { get?: (name: string) => { value?: string } | undefined } }).cookies?.get?.("x-acting-as")?.value
    || parseCookieValue(request.headers.get("cookie"), "x-acting-as")
    || null;
}

/**
 * Handle X-Acting-As header/cookie for group identity impersonation.
 * Mutates `identity` in place on success; returns an {@link AuthError} on rejection.
 */
async function applyActingAs(
  request: Request,
  identity: Identity,
  options?: AuthOptions
): Promise<AuthError | undefined> {
  const actingAs = extractActingAsValue(request);
  if (!actingAs) return undefined;

  const actingAsResult = await validateActingAs(identity.actingFor ?? identity.id, actingAs, options?.service, {
    allowMember: options?.allowMemberActAs,
  });
  if (actingAsResult.notReady) return VAULT_NOT_READY;
  if (!actingAsResult.valid) {
    return { error: "Not authorized to act as this group", status: 403 };
  }

  identity.actingAs = actingAs;
  identity.actingAsRole = actingAsResult.role;
  identity.actingAsServices = actingAsResult.allowedServices ?? undefined;
  return undefined;
}

/**
 * Handle X-Acting-For header for agent delegation (separate from group acting-as).
 * Mutates `identity` in place on success; returns an {@link AuthError} on rejection.
 */
async function applyActingFor(
  request: Request,
  identity: Identity,
  options?: AuthOptions
): Promise<AuthError | undefined> {
  const actingFor = request.headers.get("x-acting-for");
  if (!actingFor) return undefined;

  const authorized = await resolveAgentDelegationAuthority(identity.id, actingFor, options?.service);
  if (!authorized) {
    return { error: "Not authorized to act for this identity", status: 403 };
  }

  identity.actingFor = actingFor;
  identity.actingForRole = 'agent';
  return undefined;
}

/**
 * Require authentication. Checks session cookie first, then Bearer token.
 * Also handles X-Acting-As header for group identity impersonation.
 *
 * Works with both `Request` and `NextRequest`.
 */
export async function requireAuth(
  request: Request,
  options?: AuthOptions
): Promise<AuthResult | AuthError> {
  const result = await authenticateRequest(request, options?.sessionOnly);
  if (!("identity" in result) || !result.identity) {
    return result;
  }
  if (extractActingAsValue(request) && !getVaultInternalApiKey()) return VAULT_NOT_READY;

  if (options?.verifyChain) {
    await applyChainVerification(result.identity);
  }

  const actingForError = await applyActingFor(request, result.identity, options);
  if (actingForError) return actingForError;
  const actingAsError = await applyActingAs(request, result.identity, options);
  if (actingAsError) return actingAsError;

  return result;
}

/**
 * Resolve whether `agentDid` may act for `principalDid` under X-Acting-For
 * (#1887 dual-read migration). Calls the same grants-first-with-
 * membership-fallback endpoint kernel's ws-server uses for `register_also`
 * (`/auth/api/internal/verify-delegation`, backed by
 * `apps/kernel/src/lib/auth/agent-authority.ts`), so both call sites move to
 * grants-first resolution together.
 *
 * Exported (#2748) so `requireSessionOrAppToken` runs this SAME check for
 * standalone apps instead of growing a second delegation verifier; not part
 * of the package root's public surface.
 *
 * Falls back to the legacy membership-only check (`validateActingAs`
 * against role='agent') when the dual-read endpoint itself is unreachable
 * or `AUTH_INTERNAL_API_KEY` is unset in this service's environment — a
 * missing/misconfigured key must never turn into an authorization
 * regression for services that haven't been given that secret.
 */
export async function resolveAgentDelegationAuthority(
  agentDid: string,
  principalDid: string,
  service?: string
): Promise<boolean> {
  const internalKey = process.env.AUTH_INTERNAL_API_KEY;
  if (internalKey) {
    try {
      const res = await internalFetch(`${getAuthUrl()}/api/internal/verify-delegation`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-internal-key": internalKey },
        body: JSON.stringify({ agentDid, principalDid }),
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        return data.allowed === true;
      }
      log.warn({ status: res.status }, "[AUTH] verify-delegation call failed — falling back to legacy membership check");
    } catch (err) {
      log.error({ err: String(err) }, "[AUTH] verify-delegation call errored — falling back to legacy membership check");
    }
  }

  // Legacy fallback path (pre-#1887): unscoped role='agent' membership check.
  const legacy = await validateActingAs(agentDid, principalDid, service);
  return legacy.valid && legacy.role === 'agent';
}
