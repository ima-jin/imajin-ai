/**
 * GitHub org-scoped provisioning (#2375, #2416) — the credential + REST
 * calls `apps.provision` uses to create an extracted app's repo.
 * Deliberately separate from `./connector.ts`: that
 * module is a PER-DID OAuth/PAT connector for issue/PR automation on
 * behalf of a human, gated by `channel_links` + the confirm rail. This
 * module has no per-DID concept at all — it is the KERNEL's own org-wide
 * identity, ruled by Ryan 2026-09-24 (#2375): "the kernel does it with an
 * org-scoped credential; no org-admin grant to `warp-factories[bot]`".
 *
 * ## Credential custody (#2416: a GitHub App installation, not a PAT)
 * Ruled by Ryan 2026-09-28 (#2416): the `ima-jin` org does not issue GitHub
 * PATs. The credential is a GitHub App (`imajin-provisioner`) installed on
 * the org — same identity model as `warp-factories[bot]`. The sealed
 * {@link GITHUB_ORG_CREDENTIAL_FIELD} vault field holds a JSON blob
 * (`{ appId, installationId, privateKeyPem }`, see {@link OrgAppCredential}),
 * sealed ONCE by the operator via the existing generic `POST /api/vault/set`
 * route with `custodyScheme: 'delegation-grant'` (v2 self-granted to the
 * node, #2311's "v2 grant shape") — no new sealing route. See
 * `docs/REGISTRATION.md` for the App's setup (permissions, installation).
 * Nothing long-lived that can act on GitHub directly is stored: every
 * authenticated GitHub call uses a short-lived installation access
 * token minted on demand by {@link getInstallationToken} and cached only
 * in memory (see that function's docblock) — every GitHub action this
 * module takes with that token lands in the org audit log as `imajin-provisioner[bot]`.
 *
 * ## No Actions secrets (#2437)
 * This module never writes GitHub Actions secrets. It used to seal the
 * app's raw signing key as `IMAJIN_APP_PRIVATE_KEY` (libsodium sealed box +
 * `PUT .../actions/secrets/{name}`); no workflow ever read it and apps now
 * refuse to boot with it set, so that helper — and the `PUT` method on
 * {@link callGitHubApi} — were removed. App keys reach an app only via the
 * vault claim path.
 *
 * ## Nav manifest read (#2425)
 * {@link fetchAppManifest} reads `imajin.app.json` from the app's own repo.
 * With a token it uses the Contents API; without one it reads the public
 * raw file at HEAD. Unreadable and invalid manifests are explicit results,
 * never silently replaced with defaults or empty secret declarations.
 *
 * No secret value (the App private key, a minted installation token, or a
 * minted app-auth private key) is ever logged.
 */
import { validateProfileWidget, type ProfileWidgetDeclaration } from '@/src/lib/apps/profile-widget';
import { createPrivateKey } from 'node:crypto';
import { SignJWT } from 'jose';
import { createLogger } from '@imajin/logger';
import { loadAndUnseal } from '@/src/lib/vault';
import { validateSecrets, type AppSecretDeclaration } from '@/src/lib/apps/secret-declarations';
import { isRepositoryName } from '@/src/lib/apps/template-lineage';

const log = createLogger('kernel:github:org-provisioning');

/** GitHub org every first-party app is provisioned under. */
export const PROVISIONING_ORG = 'ima-jin';

/** Default template repo `apps.provision` generates a new app repo from. */
export const DEFAULT_APP_TEMPLATE = 'ima-jin/imajin-app-template';

/**
 * Vault field holding the kernel-wide, org-scoped GitHub App installation
 * credential (#2375, #2416). Sealed once by the operator via
 * `POST /api/vault/set` (`custodyScheme: 'delegation-grant'`) — see this
 * module's docblock.
 */
export const GITHUB_ORG_CREDENTIAL_FIELD = 'github-org-provisioning';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const MAX_MANIFEST_RESPONSE_BYTES = 64 * 1024;

/**
 * The sealed shape of {@link GITHUB_ORG_CREDENTIAL_FIELD} (#2416): a GitHub
 * App installation identity — never a token that can act on GitHub
 * directly. `privateKeyPem` is the App's own RSA private key, used only to
 * sign short-lived JWTs (see {@link getInstallationToken}), never sent to
 * GitHub itself.
 */
export interface OrgAppCredential {
  appId: string;
  installationId: string;
  privateKeyPem: string;
}
/** Retains classification metadata without retaining the response body. */
class GitHubResponseParseError extends Error {
  constructor(readonly status: number) {
    super('GitHub response is not valid JSON');
  }
}
/** Thrown when the org-scoped credential has never been sealed. */
export class OrgCredentialMissingError extends Error {
  /** `message` defaults to the generic "not sealed" notice; a caller with more specific context (e.g. a missing repo) may override it. */
  constructor(message?: string) {
    super(
      message ??
      `${GITHUB_ORG_CREDENTIAL_FIELD} is not sealed — an operator must seal an org-scoped ` +
      `GitHub App installation credential via POST /api/vault/set before apps.provision can ` +
      `create repos (see docs/REGISTRATION.md)`,
    );
    this.name = 'OrgCredentialMissingError';
  }
}

/**
 * Thrown when {@link GITHUB_ORG_CREDENTIAL_FIELD} IS sealed but does not
 * unmarshal to a well-formed {@link OrgAppCredential} — e.g. a stale
 * pre-#2416 PAT string, truncated JSON, or a blob missing one of the three
 * required fields. Mirrors {@link OrgCredentialMissingError}'s
 * one-error-per-cause shape, but as a `TypeError` (the sealed value's
 * *type/shape* is wrong, not merely absent) so callers can tell "never
 * sealed" apart from "sealed wrong" without string-matching messages.
 */
export class OrgCredentialMalformedError extends TypeError {
  constructor(reason: string) {
    super(
      `${GITHUB_ORG_CREDENTIAL_FIELD} is sealed but malformed (${reason}) — expected JSON ` +
      `{ appId, installationId, privateKeyPem } for a GitHub App installation (see docs/REGISTRATION.md)`,
    );
    this.name = 'OrgCredentialMalformedError';
  }
}

function requireCredentialStringField(parsed: Record<string, unknown>, field: keyof OrgAppCredential): string {
  const value = parsed[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new OrgCredentialMalformedError(`"${field}" must be a non-empty string`);
  }
  return value;
}

/** Parse + validate the raw sealed value as an {@link OrgAppCredential}. */
function parseOrgAppCredential(raw: string): OrgAppCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OrgCredentialMalformedError('not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new OrgCredentialMalformedError('expected a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  return {
    appId: requireCredentialStringField(record, 'appId'),
    installationId: requireCredentialStringField(record, 'installationId'),
    privateKeyPem: requireCredentialStringField(record, 'privateKeyPem'),
  };
}

/**
 * Load + parse the org-scoped GitHub App installation credential. Throws
 * {@link OrgCredentialMissingError} if it has never been sealed, or
 * {@link OrgCredentialMalformedError} if the sealed value doesn't unmarshal
 * to a well-formed {@link OrgAppCredential}. Never logged. Callers that
 * need to actually call the GitHub API should use
 * {@link getInstallationToken} instead — this is exported mainly for that
 * function and for direct testing of the parse/validate contract.
 */
export async function loadOrgCredential(): Promise<OrgAppCredential> {
  const raw = await loadAndUnseal(GITHUB_ORG_CREDENTIAL_FIELD);
  if (raw === undefined) {
    throw new OrgCredentialMissingError();
  }
  return parseOrgAppCredential(raw);
}

// ── Installation token minting (#2416) ─────────────────────────────────

/** GitHub's hard cap on a GitHub App JWT's total (iat -> exp) lifetime. */
const APP_JWT_MAX_LIFETIME_SECONDS = 10 * 60;
/** Backdate `iat` by this much to tolerate clock drift — GitHub's own recommendation. */
const APP_JWT_CLOCK_SKEW_SECONDS = 60;
/** Refresh the cached installation token this far ahead of its real expiry. */
const INSTALLATION_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

interface CachedInstallationToken {
  token: string;
  expiresAtMs: number;
}

let cachedInstallationToken: CachedInstallationToken | undefined;

/**
 * The in-flight load-credential-then-mint promise (#2431), shared by every
 * concurrent {@link getInstallationToken} caller that finds the cache cold
 * (or just expired). The vault field {@link GITHUB_ORG_CREDENTIAL_FIELD}
 * holds exactly one installation, so one slot is one in-flight mint per
 * installationId. Cleared as soon as the mint settles — success or failure.
 */
let inflightInstallationToken: Promise<string> | undefined;

/**
 * Mint a short-lived RS256 App JWT (`iss: appId`, `iat` backdated 60s,
 * `exp` <= 10 minutes total lifetime — GitHub's own requirements). The key
 * is loaded via `node:crypto`'s `createPrivateKey` (rather than jose's own
 * `importPKCS8`) because GitHub Apps' downloadable private keys are PKCS#1
 * (`-----BEGIN RSA PRIVATE KEY-----`), not PKCS#8, and jose's `importPKCS8`
 * strictly rejects that format; `createPrivateKey` auto-detects either PEM
 * encoding and returns a `KeyObject` jose's `SignJWT.sign` accepts
 * natively. The JWT is used exactly once, to mint an installation token —
 * it is never returned, logged, or cached itself.
 */
export async function mintAppJwt(credential: OrgAppCredential): Promise<string> {
  const privateKey = createPrivateKey(credential.privateKeyPem);
  const issuedAt = Math.floor(Date.now() / 1000) - APP_JWT_CLOCK_SKEW_SECONDS;
  return await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + APP_JWT_MAX_LIFETIME_SECONDS)
    .setIssuer(credential.appId)
    .sign(privateKey);
}

interface InstallationTokenResponse {
  token: string;
  expires_at: string;
}

export async function mintInstallationToken(credential: OrgAppCredential): Promise<CachedInstallationToken> {
  const appJwt = await mintAppJwt(credential);
  const response = await callGitHubApi<InstallationTokenResponse>({
    method: 'POST',
    path: `/app/installations/${credential.installationId}/access_tokens`,
    token: appJwt,
  });
  if (response.status !== 201 || !response.data) {
    throw new Error(
      `apps.provision: failed to mint an installation token for installation '${credential.installationId}' (GitHub status ${response.status})`,
    );
  }
  const expiresAtMs = Date.parse(response.data.expires_at);
  if (Number.isNaN(expiresAtMs)) {
    throw new RangeError(
      `apps.provision: installation token response had an unparsable "expires_at" value ('${response.data.expires_at}')`,
    );
  }
  log.info({ installationId: credential.installationId }, 'apps.provision: minted a fresh GitHub App installation token');
  return { token: response.data.token, expiresAtMs };
}

/**
 * Get a live GitHub App installation access token (#2416), minting a fresh
 * one only when none is cached or the cached one is within
 * {@link INSTALLATION_TOKEN_REFRESH_MARGIN_MS} of its real `expires_at`.
 * Cached ONLY in this module's in-memory state — never persisted, never
 * logged. Every GitHub call made with this token lands in the org audit
 * log as `imajin-provisioner[bot]`, not as any human or the kernel's own
 * identity.
 *
 * Concurrent callers on a cold/expired cache share ONE in-flight mint
 * (#2431): the first caller starts it, the rest await the same promise, and
 * the cache is filled once. A failed mint clears the in-flight slot and is
 * never cached, so the next caller retries from scratch.
 */
export function getInstallationToken(): Promise<string> {
  if (cachedInstallationToken && cachedInstallationToken.expiresAtMs - INSTALLATION_TOKEN_REFRESH_MARGIN_MS > Date.now()) {
    return Promise.resolve(cachedInstallationToken.token);
  }
  if (inflightInstallationToken) {
    return inflightInstallationToken;
  }
  const mint = loadCredentialAndMintToken().finally(() => {
    // Only clear our own slot — never a newer in-flight promise.
    if (inflightInstallationToken === mint) {
      inflightInstallationToken = undefined;
    }
  });
  inflightInstallationToken = mint;
  return mint;
}

async function loadCredentialAndMintToken(): Promise<string> {
  const credential = await loadOrgCredential();
  const minted = await mintInstallationToken(credential);
  cachedInstallationToken = minted;
  return minted.token;
}

/** Test-only: reset the cached installation token and in-flight mint between test cases. */
export function __resetInstallationTokenCacheForTests(): void {
  cachedInstallationToken = undefined;
  inflightInstallationToken = undefined;
}

/**
 * Best-effort variant of {@link getInstallationToken} — `null` (never
 * throws) when the org credential has never been sealed, so callers that
 * need to branch on "is it sealed at all" (#2415: the repo existence check
 * / authenticated retry, and the manifest read) don't need exception-driven
 * control flow. Returns a real,
 * ready-to-use installation access token (not the raw sealed credential)
 * so callers can hand it straight to {@link callGitHubApi}. Any OTHER
 * error — a malformed blob ({@link OrgCredentialMalformedError}), or a
 * genuine vault/GitHub failure — still propagates; only "never sealed" is
 * treated as the soft, expected case.
 */
export async function tryGetInstallationToken(): Promise<string | null> {
  try {
    return await getInstallationToken();
  } catch (err) {
    if (err instanceof OrgCredentialMissingError) return null;
    throw err;
  }
}

interface GitHubApiOptions {
  method: 'GET' | 'POST';
  path: string;
  /** Omit for an unauthenticated call — e.g. #2415's repo existence check, which must not require the org credential. */
  token?: string;
  body?: Record<string, unknown>;
  /** Only manifest reads are bounded; credential and repo operations are unchanged. */
  maxResponseBytes?: number;
}

/**
 * Call the GitHub REST API, optionally with the org-scoped credential.
 * Returns `{ status, data }` rather than throwing on non-2xx, so callers can
 * branch on 404 (e.g. "repo does not exist yet") without exception-driven
 * control flow. The token (when supplied) is only ever used in the
 * Authorization header — never logged.
 */
async function callGitHubApi<T = unknown>(opts: Readonly<GitHubApiOptions>): Promise<{ status: number; data: T | null }> {
  const url = opts.path.startsWith('http') ? opts.path : `${GITHUB_API_BASE}${opts.path}`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'User-Agent': 'imajin-kernel-apps-provision/1.0',
  };
  if (opts.token !== undefined) {
    headers.Authorization = `Bearer ${opts.token}`;
  }

  const init: RequestInit = { method: opts.method, headers };
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }

  const res = await fetch(url, init);
  if (res.status === 204) {
    return { status: res.status, data: null };
  }
  const text = opts.maxResponseBytes === undefined
    ? await res.text()
    : await readLimitedResponseText(res, opts.maxResponseBytes);
  if (text === null) throw new GitHubResponseParseError(res.status);
  try {
    const data = text.length > 0 ? (JSON.parse(text) as T) : null;
    return { status: res.status, data };
  } catch {
    throw new GitHubResponseParseError(res.status);
  }
}

export interface EnsureRepoResult {
  repoUrl: string;
  /** true when THIS call created the repo; false when an existing repo was found and reused. */
  created: boolean;
}

/** Safe operator-facing failure; never retain provider bodies or credentials. */
export class SourceRepoAccessError extends Error {
  constructor(sourceRepo: string) {
    super(`apps.provision: sourceRepo '${sourceRepo}' does not exist or is not accessible to this node — make it public or install the node's GitHub App on that repository with Contents read access`);
    this.name = 'SourceRepoAccessError';
  }
}

export interface ExistingSourceRepo extends EnsureRepoResult {
  /** Ephemeral read credential, never persisted in the ledger or registry. */
  token: string | null;
}

/** Discover the repository's installation, not the default ima-jin installation. */
async function repositoryInstallationToken(sourceRepo: string): Promise<string> {
  const credential = await loadOrgCredential();
  const jwt = await mintAppJwt(credential);
  const installation = await callGitHubApi<{ id: number }>({
    method: 'GET', path: `/repos/${sourceRepo}/installation`, token: jwt,
  });
  const id = installation.data?.id;
  if (installation.status !== 200 || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new SourceRepoAccessError(sourceRepo);
  }
  const minted = await mintInstallationToken({ ...credential, installationId: String(id) });
  return minted.token;
}

/** Explicit sources are read-only: never create a missing repository or use a template. */
export async function resolveSourceRepo(sourceRepo: string): Promise<ExistingSourceRepo> {
  if (!isRepositoryName(sourceRepo)) throw new TypeError('sourceRepo must be an owner/name repository identifier');
  try {
    const path = `/repos/${sourceRepo}`;
    const anonymous = await callGitHubApi({ method: 'GET', path });
    if (anonymous.status === 200) {
      return { repoUrl: `https://github.com/${sourceRepo}`, created: false, token: null };
    }
    const token = await repositoryInstallationToken(sourceRepo);
    const authenticated = await callGitHubApi({ method: 'GET', path, token });
    if (authenticated.status !== 200) throw new SourceRepoAccessError(sourceRepo);
    return { repoUrl: `https://github.com/${sourceRepo}`, created: false, token };
  } catch {
    throw new SourceRepoAccessError(sourceRepo);
  }
}

interface GitHubRepoResponse {
  html_url: string;
  full_name: string;
}

function repoExistenceCheckPath(slug: string): string {
  return `/repos/${PROVISIONING_ORG}/${slug}`;
}

/** #2415: the repo can always be created out of band while the org credential is unsealed — this is the message that unblocks an operator/agent stuck on this step. */
function missingRepoWithUnsealedCredentialError(slug: string, template: string): OrgCredentialMissingError {
  return new OrgCredentialMissingError(
    `ima-jin/${slug} does not exist and ${GITHUB_ORG_CREDENTIAL_FIELD} is not sealed — create it out of band with ` +
    `'gh repo create ima-jin/${slug} --template ${template}' and re-run apps.provision, or seal an org-scoped ` +
    `GitHub credential via POST /api/vault/set first (see docs/REGISTRATION.md)`,
  );
}

async function createRepoFromTemplate(slug: string, template: string, token: string): Promise<EnsureRepoResult> {
  const created = await callGitHubApi<GitHubRepoResponse>({
    method: 'POST',
    path: `/repos/${template}/generate`,
    token,
    body: { owner: PROVISIONING_ORG, name: slug, private: true, include_all_branches: false },
  });
  if (created.status !== 201 || !created.data) {
    throw new Error(`apps.provision: failed to create repo '${slug}' from template '${template}' (GitHub status ${created.status})`);
  }

  log.info({ slug, repo: created.data.full_name }, 'apps.provision: repo created from template');
  return { repoUrl: created.data.html_url, created: true };
}

/**
 * The anonymous check came back with neither a confirmed-exists (200) nor a
 * confirmed-missing (404) status — could be rate limiting, or a private repo
 * an anonymous call can't see. Retry once, authenticated, only if a
 * credential exists; there is nothing further to try when it doesn't.
 */
async function resolveAmbiguousRepoStatus(
  slug: string,
  template: string,
  anonymousStatus: number,
  token: string | null,
): Promise<EnsureRepoResult> {
  if (token === null) {
    throw new Error(`apps.provision: failed to check for existing repo '${slug}' (GitHub status ${anonymousStatus})`);
  }

  const retried = await callGitHubApi<GitHubRepoResponse>({ method: 'GET', path: repoExistenceCheckPath(slug), token });
  if (retried.status === 200 && retried.data) {
    log.info({ slug, repo: retried.data.full_name }, 'apps.provision: repo already exists — skipping creation');
    return { repoUrl: retried.data.html_url, created: false };
  }
  if (retried.status === 404) {
    return createRepoFromTemplate(slug, template, token);
  }
  throw new Error(`apps.provision: failed to check for existing repo '${slug}' (GitHub status ${retried.status})`);
}

/**
 * Idempotent repo provisioning (#2375 acceptance: "repo creation must be
 * idempotent/skippable when the repo exists"; #2415: idempotent/skippable
 * WITHOUT requiring the org credential at all).
 *
 * The existence check runs UNAUTHENTICATED first — a public-org repo's
 * existence is visible with no token, and the org credential must never be
 * a precondition for recognizing "the repo is already there" (#2415's bug:
 * an unsealed credential used to fail the whole chain before GitHub was
 * even asked). The credential is only loaded once the anonymous check comes
 * back inconclusive:
 *   - confirmed missing (404) — needed to actually create the repo, or (if
 *     unsealed) to explain that it can be created out of band instead;
 *   - anything else (e.g. rate limiting, or a private repo an anonymous
 *     call can't see) — used for one authenticated retry before failing.
 */
export async function ensureRepoFromTemplate(
  slug: string,
  template: string = DEFAULT_APP_TEMPLATE,
): Promise<EnsureRepoResult> {
  const anonymous = await callGitHubApi<GitHubRepoResponse>({ method: 'GET', path: repoExistenceCheckPath(slug) });
  if (anonymous.status === 200 && anonymous.data) {
    log.info({ slug, repo: anonymous.data.full_name }, 'apps.provision: repo already exists — skipping creation');
    return { repoUrl: anonymous.data.html_url, created: false };
  }

  const token = await tryGetInstallationToken();

  if (anonymous.status === 404) {
    if (token === null) {
      throw missingRepoWithUnsealedCredentialError(slug, template);
    }
    return createRepoFromTemplate(slug, template, token);
  }

  return resolveAmbiguousRepoStatus(slug, template, anonymous.status, token);
}

/** Nav metadata (#2425) an app can publish about itself via `imajin.app.json` at its repo root. */
export interface AppManifest {
  /** Recipes only; validated before approval and issuance. */
  secrets?: AppSecretDeclaration[];
  name?: string;
  icon?: string;
  entryUrl?: string;
  placements?: string[];
  profileWidget?: ProfileWidgetDeclaration | null;
  requiredScope?: string | null;
  /** Scopes the app defines and enforces itself (#2663), e.g. `dykil:read`. Validated at register time. */
  providesScopes?: string[];
  /** Other registered audiences a token for this app must also carry (#2663). Validated at register time. */
  dependsOn?: Array<{ aud: string; scopes: string[] }>;
  /** Event types the app asks to emit via `POST /api/events` (#2638 / #2641). A request only — the operator approves the list on the apps.provision card. */
  emittableEvents?: string[];
}

export type AppManifestResult = { ok: AppManifest } | { error: 'unreadable' | 'invalid'; status?: number };

/** Names and classification only: never include values, provider bodies or raw errors. */
export function appManifestError(slug: string, result: { error: 'unreadable' | 'invalid'; status?: number }): string {
  const message = `App '${slug}' manifest ${result.error}`;
  if (result.status !== undefined) return `${message} (HTTP ${result.status})`;
  return message;
}

/** Mirrors `src/lib/kernel/app-nav.ts`'s `AppPlacement` — duplicated here (rather than imported) to keep this GitHub-specific module independent of kernel nav internals. */
const VALID_MANIFEST_PLACEMENTS = new Set(['launcher', 'home', 'auth-submenu']);

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isValidManifestPlacements(placements: unknown): boolean {
  if (placements === undefined) return true;
  return Array.isArray(placements) && placements.every((p) => typeof p === 'string' && VALID_MANIFEST_PLACEMENTS.has(p));
}

/** Shape only (#2663, #2638): the scope/audience/event-type rules live in `validateAppDeclarations` / `validateEmittableEvents`. */
function isValidManifestDeclarations(v: Record<string, unknown>): boolean {
  const { providesScopes, dependsOn, emittableEvents } = v;
  if (emittableEvents !== undefined && !(Array.isArray(emittableEvents) && emittableEvents.every((e) => typeof e === 'string'))) return false;
  if (providesScopes !== undefined && !(Array.isArray(providesScopes) && providesScopes.every((s) => typeof s === 'string'))) return false;
  return dependsOn === undefined || (Array.isArray(dependsOn) && dependsOn.every((d) => typeof d === 'object' && d !== null));
}

function isValidManifest(value: unknown): value is AppManifest {
  if (typeof value === 'object' && value !== null && Array.isArray(value) === false) {
    const v = value as Record<string, unknown>;
    return (
      isOptionalString(v.name) &&
      isOptionalString(v.icon) &&
      isOptionalString(v.entryUrl) &&
      (v.requiredScope === null || isOptionalString(v.requiredScope)) &&
      isValidManifestPlacements(v.placements) &&
      'ok' in validateProfileWidget(v.profileWidget) &&
      isValidManifestDeclarations(v) &&
      'ok' in validateSecrets(v.secrets)
    );
  }
  return false;
}

interface GitHubContentsResponse {
  content: string;
  encoding: string;
}

/**
 * Read and validate `imajin.app.json` (#2813). A supplied installation
 * token uses the Contents API's default branch (no explicit ref). A null
 * token reads the public raw file at HEAD without loading credentials.
 * Public reads bypass caching, refuse redirects and have a 10-second timeout.
 * Manifest response bodies (including the Contents API envelope) are capped at 64 KiB.
 * Transport/HTTP failures are unreadable; malformed JSON,
 * manifest shape or secret declarations are invalid. Missing secrets and
 * an explicit empty list are valid, but an unreadable manifest is not.
 */
export async function fetchAppManifest(slug: string, token: string | null, org = PROVISIONING_ORG): Promise<AppManifestResult> {
  let result: AppManifestResult;
  try {
    if (token === null) {
      result = await readPublicAppManifest(slug, org);
    } else {
      result = await readAuthenticatedAppManifest(slug, org, token);
    }
  } catch (error) {
    if (error instanceof GitHubResponseParseError) {
      const classification = error.status === 200 ? 'invalid' : 'unreadable';
      result = { error: classification, status: error.status };
    } else {
      result = { error: 'unreadable' };
    }
  }
  if ('error' in result) log.warn({ slug, ...result }, appManifestError(slug, result));
  return result;
}

/** Cancel on overflow without retaining or logging response content or cancellation errors. */
async function readLimitedResponseText(response: Response, maxBytes: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function parseAppManifest(text: string, status: number): AppManifestResult {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isValidManifest(parsed)) return { ok: parsed };
  } catch {
    // JSON parsing can expose input values in errors; retain classification only.
  }
  return { error: 'invalid', status };
}

async function readPublicAppManifest(slug: string, org: string): Promise<AppManifestResult> {
  const response = await fetch(`https://raw.githubusercontent.com/${org}/${slug}/HEAD/imajin.app.json`, {
    method: 'GET',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 200) {
    const text = await readLimitedResponseText(response, MAX_MANIFEST_RESPONSE_BYTES);
    if (text === null) return { error: 'invalid', status: response.status };
    return parseAppManifest(text, response.status);
  }
  return { error: 'unreadable', status: response.status };
}

async function readAuthenticatedAppManifest(slug: string, org: string, token: string): Promise<AppManifestResult> {
  const response = await callGitHubApi<GitHubContentsResponse>({
    method: 'GET',
    path: `/repos/${org}/${slug}/contents/imajin.app.json`,
    token,
    maxResponseBytes: MAX_MANIFEST_RESPONSE_BYTES,
  });
  if (response.status === 200) {
    if (response.data?.encoding === 'base64' && typeof response.data.content === 'string') {
      return parseAppManifest(Buffer.from(response.data.content, 'base64').toString('utf-8'), response.status);
    }
    return { error: 'invalid', status: response.status };
  }
  return { error: 'unreadable', status: response.status };
}
