import * as jose from 'jose';
import { webcrypto } from 'node:crypto';
import { createLogger } from '@imajin/logger';
import { normalizeTier, type IdentityTier } from '@imajin/auth';

const log = createLogger('kernel');

const JWT_ISSUER = 'auth.imajin.ai';
const JWT_EXPIRY = '24h';

interface KeyPair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

// Get or generate the key pair
async function loadKeyPair(): Promise<KeyPair> {
  const privateKeyHex = process.env.AUTH_PRIVATE_KEY;

  if (!privateKeyHex && process.env.NODE_ENV === 'production') {
    // The ephemeral-keypair fallback below is a development convenience that is
    // actively harmful in production: the key exists only in process memory, so
    // every restart silently invalidates all outstanding session and app tokens,
    // and no other process (or replica) can verify tokens this one signed.
    // Refuse to boot rather than mint tokens nobody else can validate.
    throw new Error(
      'AUTH_PRIVATE_KEY is required in production: refusing to generate an ephemeral JWT signing key. ' +
      'An ephemeral key invalidates every existing session on restart and cannot be verified by any other process. ' +
      'Ensure the process environment carries AUTH_PRIVATE_KEY (node server.js does NOT load .env.local by itself).',
    );
  }

  if (privateKeyHex) {
    const privateKeyBytes = Buffer.from(privateKeyHex, 'hex');
    
    // Import as extractable so we can derive the public key
    const privateKey = await webcrypto.subtle.importKey(
      'pkcs8',
      privateKeyBytes,
      { name: 'Ed25519' },
      true,
      ['sign']
    );
    
    // Export as JWK, extract public component
    const jwk = await webcrypto.subtle.exportKey('jwk', privateKey);
    const publicKey = await webcrypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x },
      { name: 'Ed25519' },
      true,
      ['verify']
    );
    
    // Re-import private key as non-extractable for jose signing
    const signingKey = await jose.importPKCS8(
      `-----BEGIN PRIVATE KEY-----\n${privateKeyBytes.toString('base64')}\n-----END PRIVATE KEY-----`,
      'EdDSA'
    );
    
    // Import public key for jose verification via SPKI
    const spkiBytes = await webcrypto.subtle.exportKey('spki', publicKey);
    const spkiPem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spkiBytes).toString('base64')}\n-----END PUBLIC KEY-----`;
    const verifyKey = await jose.importSPKI(spkiPem, 'EdDSA');
    
    return { privateKey: signingKey, publicKey: verifyKey };
  }
  
  // For development only: generate an ephemeral key pair. Production is gated above.
  return jose.generateKeyPair('EdDSA');
}

// Cache the key pair
let keyPairPromise: Promise<KeyPair> | null = null;

function getKeyPair(): Promise<KeyPair> {
  keyPairPromise ??= loadKeyPair();
  return keyPairPromise;
}

export interface SessionPayload {
  sub: string;      // DID
  handle?: string;  // @username
  scope: string;    // 'actor' | 'family' | 'community' | 'business'
  subtype?: string; // scope-dependent: 'human' | 'agent' | 'device' | etc.
  name?: string;
  tier?: IdentityTier; // identity tier
  keyId?: string;   // which key created this session
  keyRole?: string; // 'auth' | 'assert' | 'controller'
}

/**
 * Create a signed JWT for a session
 */
export async function createSessionToken(payload: SessionPayload): Promise<string> {
  const { privateKey } = await getKeyPair();

  return await new jose.SignJWT({
    handle: payload.handle,
    scope: payload.scope,
    subtype: payload.subtype,
    name: payload.name,
    tier: payload.tier || 'soft',
    ...(payload.keyId ? { keyId: payload.keyId } : {}),
    ...(payload.keyRole ? { keyRole: payload.keyRole } : {}),
  })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setSubject(payload.sub)
    .setIssuer(JWT_ISSUER)
    .setIssuedAt()
    .setExpirationTime(JWT_EXPIRY)
    .sign(privateKey);
}

/**
 * Verify and decode a session token
 */
export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  try {
    const { publicKey } = await getKeyPair();

    const { payload } = await jose.jwtVerify(token, publicKey, {
      issuer: JWT_ISSUER,
    });

    const tier = normalizeTier(payload.tier as string);
    return {
      sub: payload.sub as string,
      handle: payload.handle as string | undefined,
      scope: (payload.scope as string) || 'actor',
      subtype: payload.subtype as string | undefined,
      name: payload.name as string | undefined,
      tier,
      keyId: payload.keyId as string | undefined,
      keyRole: payload.keyRole as string | undefined,
    };
  } catch (error) {
    log.error({ err: String(error) }, 'JWT verification failed');
    return null;
  }
}

// ============================================================================
// App tokens (#1069 / #799 P3) — short-lived, scoped, app-bound delegated tokens.
//
// Minted by POST /auth/api/apps/token after the app proves possession of its
// keypair and the kernel validates the user's app.authorized attestation.
// Services verify these LOCALLY against the kernel public key (same EdDSA key
// as session tokens) — no per-call round-trip to the kernel.
// ============================================================================

const APP_TOKEN_EXPIRY_SECONDS = 600; // 10 minutes

/** Audience stamped on app+jwt / app-service+jwt tokens that name none (#1141). */
export const APP_TOKEN_DEFAULT_AUDIENCE = 'imajin:apps';

export interface AppTokenPayload {
  sub: string;           // user DID (resource owner); empty string for service tokens
  azp: string;           // authorized party = app DID
  scope: string;         // space-delimited granted scopes
  aud?: string;          // optional target service/audience
  attestationId: string; // source app.authorized attestation; empty string for service tokens
  isServiceToken?: boolean; // true when typ='app-service+jwt' (no user delegation)
  /** Fixed MCP assigned principal, signed at consent; never a request selector. */
  actingFor?: string;
  /** Immutable credential selection for GitHub agent tokens. */
  githubGrant?: import('../github/connection-binding').GithubTokenBinding;
}

/**
 * Mint a short-lived app token. Caller MUST have already validated the
 * attestation and the app's proof-of-possession.
 */
export async function createAppToken(payload: AppTokenPayload, expiresIn = APP_TOKEN_EXPIRY_SECONDS): Promise<string> {
  const { privateKey } = await getKeyPair();

  return new jose.SignJWT({
    azp: payload.azp,
    scope: payload.scope,
    attestationId: payload.attestationId,
    ...(payload.actingFor ? { acting_for: payload.actingFor } : {}),
    ...(payload.githubGrant ? { github_grant: payload.githubGrant } : {}),
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'app+jwt' })
    .setSubject(payload.sub)
    .setIssuer(JWT_ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${expiresIn}s`)
    .setAudience(payload.aud ?? APP_TOKEN_DEFAULT_AUDIENCE)
    .sign(privateKey);
}

/**
 * Mint a short-lived app-tier (keyholder) service token. No user delegation —
 * sub = azp = appDid. Used by registered daemons (e.g. broker-agent) that
 * authenticate as the app itself rather than on behalf of a specific user.
 */
export async function createAppServiceToken(payload: {
  azp: string;
  scope: string;
  aud?: string;
}): Promise<string> {
  const { privateKey } = await getKeyPair();
  return new jose.SignJWT({
    azp: payload.azp,
    scope: payload.scope,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'app-service+jwt' })
    .setSubject(payload.azp)
    .setIssuer(JWT_ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${APP_TOKEN_EXPIRY_SECONDS}s`)
    .setAudience(payload.aud ?? APP_TOKEN_DEFAULT_AUDIENCE)
    .sign(privateKey);
}

const VALID_APP_TOKEN_TYPES = new Set(['app+jwt', 'app-service+jwt']);

/**
 * Verify an app token locally. Returns the payload or null.
 * Accepts both user-delegated (app+jwt) and keyholder service (app-service+jwt) tokens.
 * Does NOT check revocation — short TTL bounds the revocation window; callers
 * needing instant revocation should fall back to the attestation-validate path.
 */
export async function verifyAppToken(token: string): Promise<AppTokenPayload | null> {
  try {
    const { publicKey } = await getKeyPair();
    const { payload, protectedHeader } = await jose.jwtVerify(token, publicKey, {
      issuer: JWT_ISSUER,
    });
    if (!VALID_APP_TOKEN_TYPES.has(protectedHeader.typ as string)) return null;
    const isServiceToken = protectedHeader.typ === 'app-service+jwt';
    return {
      sub: payload.sub as string,
      azp: payload.azp as string,
      scope: (payload.scope as string) || '',
      aud: payload.aud as string | undefined,
      attestationId: (payload.attestationId as string) ?? '',
      isServiceToken,
      ...(typeof payload.acting_for === 'string' && payload.acting_for ? { actingFor: payload.acting_for } : {}),
      ...(payload.github_grant !== undefined ? { githubGrant: payload.github_grant as AppTokenPayload['githubGrant'] } : {}),
    };
  } catch (error) {
    log.error({ err: String(error) }, 'App token verification failed');
    return null;
  }
}

export interface AppServiceCaller {
  /** The app DID — the token's `sub` and `azp`. Never a user. */
  appDid: string;
  /** Scopes the kernel minted onto the token (see POST /auth/api/apps/token/service). */
  scopes: string[];
}

/**
 * Verify an app's OWN service token (`typ: app-service+jwt`, #2747) for routes
 * that let an app act as itself. Unlike {@link verifyAppToken} this accepts ONLY
 * the service type — a user-delegated `app+jwt` is refused — and additionally
 * requires the kernel's default app-token audience and `sub === azp`, so the
 * caller identity is always the app DID and can never be a user's.
 * Does NOT check the registry; callers that need revocation to bite before the
 * token's TTL do that themselves (see `resolveAppServiceCaller`).
 */
export async function verifyAppServiceToken(token: string): Promise<AppServiceCaller | null> {
  // Cheap shape check: legacy Bearer PATs are opaque, not JWTs — skip them
  // without a signature attempt (and its error log).
  if (token.split('.').length !== 3) return null;
  const claims = await verifyAppToken(token);
  if (!claims?.isServiceToken) return null;
  if (claims.aud !== APP_TOKEN_DEFAULT_AUDIENCE) return null;
  if (!claims.sub || claims.sub !== claims.azp) return null;
  return { appDid: claims.azp, scopes: claims.scope.split(' ').filter(Boolean) };
}

// ============================================================================
// Session-scoped app tokens (#1069 Phase 1) — minted directly from a caller's
// first-party session via POST /auth/api/tokens/app, NOT from an app DID +
// attestation. This is the other half of the #1069 app-token model:
//   - /auth/api/apps/token       -> third-party app presents appDid + a
//     user's app.authorized attestation (see createAppToken above).
//   - /auth/api/tokens/app       -> first-party caller with a valid session
//     mints a token scoped to the app host they're about to visit, so that
//     app can stop reading the shared session cookie directly.
//
// Deliberately a distinct `typ` (no `azp` / `attestationId` claims): there is
// no third-party app DID or consent attestation in this flow, so a token
// minted here must never be accepted by a verifier expecting those claims,
// and vice versa.
// ============================================================================

const SESSION_APP_TOKEN_EXPIRY_SECONDS = 600; // 10 minutes — matches the design sketch's <=10min bound

export interface SessionAppTokenPayload {
  sub: string;      // caller's DID, from their verified session
  /**
   * Target app host this token is scoped to. An array (#2663) carries several
   * audiences, so one token satisfies the app and the services it depends on;
   * the primary audience must come first.
   */
  aud: string | string[];
  scopes: string[]; // requested scopes, already clamped to the SCOPES vocabulary by the caller
  /**
   * Group DID the token acts as (#2639 / #2644). The caller MUST have already
   * verified the user's group authority and the app's operator act-as approval
   * (see /auth/api/tokens/app) — this function only signs the claim.
   */
  actingAs?: string;
}

/**
 * Mint a short-lived (10min) session-scoped app token. Caller MUST have
 * already verified the requester's session (see /auth/api/tokens/app).
 */
export async function createSessionAppToken(payload: SessionAppTokenPayload): Promise<string> {
  const { privateKey } = await getKeyPair();

  return new jose.SignJWT({
    scope: payload.scopes.join(' '),
    ...(payload.actingAs ? { acting_as: payload.actingAs } : {}),
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'session-app+jwt' })
    .setSubject(payload.sub)
    .setIssuer(JWT_ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_APP_TOKEN_EXPIRY_SECONDS}s`)
    // A one-element list is written as a plain string so single-audience
    // tokens stay byte-for-byte what they were before #2663.
    .setAudience(Array.isArray(payload.aud) && payload.aud.length === 1 ? payload.aud[0] : payload.aud)
    .sign(privateKey);
}

export interface SessionAppTokenClaims {
  sub: string;
  /** Primary audience — the first `aud` entry. */
  aud: string;
  /** Every audience the token carries (#2663); always includes `aud`. */
  auds: string[];
  scopes: string[];
  /** Verified act-as (group DID) claim, when the token carries one (#2639). */
  actingAs?: string;
}

/**
 * Verify a session-app token locally (EdDSA signature + expiry + `typ`).
 * When `expectedAud` is supplied, it must match one of the token's audiences
 * exactly — a token minted for one app must never verify for another. A token
 * with several audiences (#2663) verifies for each of them.
 */
export async function verifySessionAppTokenLocal(
  token: string,
  expectedAud?: string,
): Promise<SessionAppTokenClaims | null> {
  try {
    const { publicKey } = await getKeyPair();
    const { payload, protectedHeader } = await jose.jwtVerify(token, publicKey, {
      issuer: JWT_ISSUER,
      ...(expectedAud ? { audience: expectedAud } : {}),
    });
    if (protectedHeader.typ !== 'session-app+jwt') return null;
    const auds = (Array.isArray(payload.aud) ? payload.aud : [payload.aud]).filter(
      (a): a is string => typeof a === 'string' && a.length > 0,
    );
    // When the caller named an audience, report that one as `aud` — it is the
    // audience this verification succeeded for, even on a multi-audience token.
    const aud = expectedAud && auds.includes(expectedAud) ? expectedAud : auds[0];
    if (!aud) return null;
    return {
      sub: payload.sub as string,
      aud,
      auds,
      scopes: payload.scope ? (payload.scope as string).split(' ').filter(Boolean) : [],
      ...(typeof payload.acting_as === 'string' && payload.acting_as ? { actingAs: payload.acting_as } : {}),
    };
  } catch (error) {
    log.error({ err: String(error) }, 'Session app token verification failed');
    return null;
  }
}

// Re-export from @imajin/config — auth's own callers can keep importing from here
export { getSessionCookieOptions } from '@imajin/config';

export interface MfaChallengePayload {
  sub: string;  // DID
  type: 'mfa_challenge';
  methods: string[];  // enabled MFA method types
}

export async function createMfaChallengeToken(did: string, methods: string[]): Promise<string> {
  const { privateKey } = await getKeyPair();
  return new jose.SignJWT({ type: 'mfa_challenge', methods })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setSubject(did)
    .setIssuer(JWT_ISSUER)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

export async function verifyMfaChallengeToken(token: string): Promise<MfaChallengePayload | null> {
  try {
    const { publicKey } = await getKeyPair();
    const { payload } = await jose.jwtVerify(token, publicKey, { issuer: JWT_ISSUER });
    if (payload.type !== 'mfa_challenge') return null;
    return {
      sub: payload.sub as string,
      type: 'mfa_challenge',
      methods: payload.methods as string[],
    };
  } catch {
    return null;
  }
}
