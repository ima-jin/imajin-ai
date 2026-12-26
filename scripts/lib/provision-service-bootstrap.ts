/**
 * scripts/lib/provision-service-bootstrap.ts (#2442)
 *
 * Core of `scripts/provision-service-bootstrap.mjs`: provisions each userspace
 * service's vault bootstrap identity (`<SVC>_VAULT_BOOTSTRAP_DID` /
 * `_PRIVATE_KEY`) and ensures it holds its vault grant: the
 * `ATTESTATION_INTERNAL_API_KEY` (#2353) for every userspace service, and the
 * `CRON_SECRET` (#2550) for the kernel's `*-kernel-cron` scheduler identity.
 *
 * Contract:
 *  - Services are discovered from `apps/*\/.env.example`, never hardcoded;
 *    a pair annotated `# optional` there (corpus) is not provisioned.
 *  - A standalone app that lives in its own repo (links, #1986) is targeted
 *    explicitly by its checkout directory ({@link discoverExternalService}, #2712):
 *    same `.env.example` contract, same mint/write/grant flow, but its
 *    `.env.local` must already exist (the operator named it, so a missing file is
 *    an error, not a skip) and it is never the kernel's cron identity.
 *  - Both keys present and non-empty in `apps/<svc>/.env.local` → left
 *    untouched (never rotated, never overwritten).
 *  - Exactly one present, or either empty → error, before anything is
 *    minted, written or granted.
 *  - No `.env.local` at all → the service isn't configured on this host:
 *    skipped. Creating a stub would flip scripts/check-env.ts from "warn" to a
 *    hard error for a service that isn't deployed here (e.g. corpus on prod).
 *  - Both absent → mint an Ed25519 keypair + `did:imajin:*` DID with
 *    `@imajin/auth`'s existing primitives, register it as a kernel identity
 *    (the vault fetch authenticates by challenge/response against
 *    `auth.identities`), append the pair to `.env.local` atomically (0600).
 *  - The grant is ensured for EVERY service whose pair now exists, so a crash
 *    between the write and the grant self-heals on the next run. Which grant
 *    depends on the service ({@link grantKindFor}): the kernel's pair belongs to
 *     its host operations, which need the cron secret and watchdog route key.
 *
 * The private key is never returned, logged or placed in an error message.
 * The DB/vault side effects are injected ({@link ProvisionDeps}) so the
 * orchestration can be tested without a database.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export type ProvisionStatus = 'minted' | 'existing';

export interface ProvisionResult {
  service: string;
  did: string;
  status: ProvisionStatus;
  grantId: string;
}

export interface BootstrapService {
  /** Directory name under `apps/` — what the operator passes as `<service>`; the slug for an external app. */
  name: string;
  didKey: string;
  privateKeyKey: string;
  /** Absolute checkout directory of a standalone app outside this repo (#2712); absent for `apps/<name>`. */
  dir?: string;
}

export interface MintedIdentity {
  did: string;
  publicKey: string;
  privateKey: string;
}

export interface ProvisionDeps {
  mintIdentity(): Promise<MintedIdentity>;
  /** The DID + public key `privateKey` derives, or null when it can't be derived. */
  identityFromPrivateKey(privateKey: string): Promise<{ did: string; publicKey: string } | null>;
  /** Idempotent insert into the kernel's `auth.identities`. */
  registerIdentity(identity: { did: string; publicKey: string; name: string }): Promise<void>;
  /** Idempotent grant of the attestation internal API key. */
  ensureGrant(did: string): Promise<{ status: string; grantId?: string }>;
  /** Idempotent grant of the kernel cron secret (#2550). */
  ensureCronSecretGrant(did: string): Promise<{ status: string; grantId?: string }>;
}

/** Which vault secret a service's bootstrap identity is granted. */
export type GrantKind = 'attestation-internal-api-key' | 'cron-secret';

/**
 * The grant a service's bootstrap identity needs. Userspace services fetch the
 * attestation key; the kernel's own pair (`KERNEL_CRON_VAULT_BOOTSTRAP_*`) is
 * the host operations identity, which receives the cron secret and watchdog
 * route key on the approved deploy path.
 */
export function grantKindFor(service: BootstrapService): GrantKind {
  // An external checkout that merely happens to be named `kernel` is not the kernel's scheduler.
  const isKernelScheduler = service.name === 'kernel' && service.dir === undefined;
  return isKernelScheduler ? 'cron-secret' : 'attestation-internal-api-key';
}

const GRANT_LABELS: Record<GrantKind, string> = {
  'attestation-internal-api-key': 'ATTESTATION_INTERNAL_API_KEY',
  'cron-secret': "CRON_SECRET (vault purpose 'kernel.cron-secret')",
};

const DID_SUFFIX = '_VAULT_BOOTSTRAP_DID';
const PRIVATE_KEY_SUFFIX = '_VAULT_BOOTSTRAP_PRIVATE_KEY';
const DID_PREFIX = 'did:imajin:';

const GRANT_FAILURES: Record<string, string> = {
  tier1_unsupported: 'this vault runs in Tier 1 (external owner agent) mode, which the grant path does not support',
  no_reusable_grant: 'no reusable grant material found for the secret',
};

// ── Discovery ────────────────────────────────────────────────────────────────

/**
 * The `<SVC>` prefix of a `<SVC>_VAULT_BOOTSTRAP_DID=` line, or null when the
 * file has none or marks it `# optional` (scripts/check-env.ts's annotation:
 * the pair may legitimately be absent, so it is not ours to mint — e.g.
 * corpus's, which is provisioned by hand).
 */
function requiredBootstrapPrefix(exampleContent: string): string | null {
  const lines = exampleContent.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const prefix = /^([A-Z][A-Z0-9_]*)_VAULT_BOOTSTRAP_DID=/.exec(line)?.[1];
    if (!prefix) continue;
    const annotation = lines[index - 1]?.trim().toLowerCase();
    return annotation === '# optional' ? null : prefix;
  }
  return null;
}

function serviceFromExample(name: string, exampleContent: string): BootstrapService | null {
  const prefix = requiredBootstrapPrefix(exampleContent);
  if (!prefix) return null;
  return { name, didKey: `${prefix}${DID_SUFFIX}`, privateKeyKey: `${prefix}${PRIVATE_KEY_SUFFIX}` };
}

/** Every `apps/<dir>/.env.example` that declares a required `<SVC>_VAULT_BOOTSTRAP_DID`, sorted by directory name. */
export function discoverServices(repoRoot: string): BootstrapService[] {
  const appsDir = path.join(repoRoot, 'apps');
  const services: BootstrapService[] = [];
  for (const entry of fs.readdirSync(appsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const examplePath = path.join(appsDir, entry.name, '.env.example');
    if (!fs.existsSync(examplePath)) continue;
    const service = serviceFromExample(entry.name, fs.readFileSync(examplePath, 'utf8'));
    if (service) services.push(service);
  }
  return services.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The bootstrap service a standalone app checkout declares (#2712): its
 * `<dir>/.env.example` must carry a required `<SVC>_VAULT_BOOTSTRAP_DID`, the
 * same contract the kernel's own apps follow. `name` labels it in output and on
 * the registered identity (default: the directory's name).
 */
export function discoverExternalService(dir: string, name?: string): BootstrapService {
  const absolute = path.resolve(dir);
  const label = name ?? path.basename(absolute);
  const examplePath = path.join(absolute, '.env.example');
  if (!fs.existsSync(examplePath)) {
    throw new Error(`${label}: ${absolute} has no .env.example — pass the standalone app's checkout directory`);
  }
  const service = serviceFromExample(label, fs.readFileSync(examplePath, 'utf8'));
  if (!service) {
    throw new Error(
      `${label}: ${examplePath} declares no required <SVC>${DID_SUFFIX} (absent, commented out or marked '# optional')`,
    );
  }
  return { ...service, dir: absolute };
}

// ── .env.local reading / writing ─────────────────────────────────────────────

function parseEnvValue(raw: string): string {
  const value = raw.trim();
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
    return value.slice(1, -1);
  }
  return value;
}

/** Key → value of every assignment line; comments and blank lines are ignored, the last assignment wins. */
export function parseEnvFile(content: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=(.*)$/.exec(line);
    if (match) entries.set(match[1]!, parseEnvValue(match[2]!));
  }
  return entries;
}

function envLocalPath(repoRoot: string, service: BootstrapService): string {
  return path.join(service.dir ?? path.join(repoRoot, 'apps', service.name), '.env.local');
}

/** The `.env.local` as named in messages: repo-relative for a kernel app, absolute for an external checkout. */
export function envLocalLabel(service: BootstrapService): string {
  return service.dir === undefined ? `apps/${service.name}/.env.local` : path.join(service.dir, '.env.local');
}

function readEnvLocal(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/**
 * Append `additions` to `file`, preserving existing content byte-for-byte,
 * via temp file + rename, mode 0600.
 */
export function appendEnvAtomically(file: string, additions: ReadonlyArray<readonly [string, string]>): void {
  const existing = readEnvLocal(file);
  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
  const content = existing + separator + additions.map(([key, value]) => `${key}=${value}\n`).join('');

  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// ── Pair validation ──────────────────────────────────────────────────────────

type KeyState = 'absent' | 'empty' | 'set';

function keyState(env: Map<string, string>, key: string): KeyState {
  if (!env.has(key)) return 'absent';
  return env.get(key)!.trim() === '' ? 'empty' : 'set';
}

type PairState =
  | { kind: 'no-env-local' }
  | { kind: 'missing' }
  | { kind: 'existing'; did: string; privateKey: string }
  | { kind: 'invalid'; error: string };

function inspectPair(repoRoot: string, service: BootstrapService): PairState {
  const file = envLocalPath(repoRoot, service);
  const label = envLocalLabel(service);
  if (!fs.existsSync(file)) {
    if (service.dir === undefined) return { kind: 'no-env-local' };
    return {
      kind: 'invalid',
      error:
        `${service.name}: ${label} does not exist — create it first (e.g. from the app's .env.<env>.example, ` +
        `mode 0600) and re-run. Nothing was changed.`,
    };
  }
  const env = parseEnvFile(readEnvLocal(file));
  const didState = keyState(env, service.didKey);
  const keyStateOfPrivate = keyState(env, service.privateKeyKey);

  if (didState === 'absent' && keyStateOfPrivate === 'absent') return { kind: 'missing' };

  if (didState !== 'set' || keyStateOfPrivate !== 'set') {
    return {
      kind: 'invalid',
      error:
        `${service.name}: ${label} must define both ${service.didKey} and ` +
        `${service.privateKeyKey} (non-empty), or neither — found ${service.didKey} ${didState}, ` +
        `${service.privateKeyKey} ${keyStateOfPrivate}. Nothing was changed; fix the file by hand ` +
        `(a half-written pair is never repaired automatically, to avoid rotating a live identity).`,
    };
  }

  const did = env.get(service.didKey)!.trim();
  if (!did.startsWith(DID_PREFIX)) {
    return {
      kind: 'invalid',
      error: `${service.name}: ${service.didKey} in ${label} must start with '${DID_PREFIX}'.`,
    };
  }
  return { kind: 'existing', did, privateKey: env.get(service.privateKeyKey)!.trim() };
}

// ── Provisioning ─────────────────────────────────────────────────────────────

async function ensureGrantOrThrow(deps: ProvisionDeps, service: BootstrapService, did: string): Promise<string> {
  const kind = grantKindFor(service);
  const outcome = kind === 'cron-secret' ? await deps.ensureCronSecretGrant(did) : await deps.ensureGrant(did);
  if (outcome.status === 'ok' && outcome.grantId) return outcome.grantId;
  throw new Error(
    `${service.name}: could not ensure the ${GRANT_LABELS[kind]} grant for ${did}: ` +
      (GRANT_FAILURES[outcome.status] ?? `unexpected grant outcome '${outcome.status}'`),
  );
}

async function provisionMissing(
  repoRoot: string,
  service: BootstrapService,
  deps: ProvisionDeps,
): Promise<ProvisionResult> {
  const identity = await deps.mintIdentity();
  await deps.registerIdentity({
    did: identity.did,
    publicKey: identity.publicKey,
    name: `${service.name} vault bootstrap`,
  });
  appendEnvAtomically(envLocalPath(repoRoot, service), [
    [service.didKey, identity.did],
    [service.privateKeyKey, identity.privateKey],
  ]);
  const grantId = await ensureGrantOrThrow(deps, service, identity.did);
  return { service: service.name, did: identity.did, status: 'minted', grantId };
}

async function provisionExisting(
  service: BootstrapService,
  pair: { did: string; privateKey: string },
  deps: ProvisionDeps,
): Promise<ProvisionResult> {
  // Self-heal a crash between the write and the registration: re-register the
  // identity (idempotent) when the DID is the one the private key derives.
  // A DID minted some other way is left as it is — only the grant is ensured.
  const derived = await deps.identityFromPrivateKey(pair.privateKey);
  if (derived?.did === pair.did) {
    await deps.registerIdentity({
      did: derived.did,
      publicKey: derived.publicKey,
      name: `${service.name} vault bootstrap`,
    });
  }
  const grantId = await ensureGrantOrThrow(deps, service, pair.did);
  return { service: service.name, did: pair.did, status: 'existing', grantId };
}

/**
 * Validate every service's `.env.local` pair up front. Throws one error naming
 * every bad pair, so a bad `.env.local` fails the run before any identity is
 * minted, written or granted. Read-only; never touches the DB or the vault.
 */
function inspectServices(
  repoRoot: string,
  services: readonly BootstrapService[],
): Array<{ service: BootstrapService; pair: PairState }> {
  const pairs = services.map((service) => ({ service, pair: inspectPair(repoRoot, service) }));
  const errors = pairs.flatMap(({ pair }) => (pair.kind === 'invalid' ? [pair.error] : []));
  if (errors.length > 0) throw new Error(errors.join('\n'));
  return pairs;
}

/**
 * Provision `services` (in order). Every pair is validated first (see
 * {@link inspectServices}). `onResult` fires as each service completes, so a
 * caller can emit progress even when a later service fails; `onSkip` fires for
 * a service with no `.env.local`.
 */
export async function provisionServices(
  repoRoot: string,
  services: readonly BootstrapService[],
  deps: ProvisionDeps,
  onResult: (result: ProvisionResult) => void = () => {},
  onSkip: (service: BootstrapService) => void = () => {},
): Promise<ProvisionResult[]> {
  const pairs = inspectServices(repoRoot, services);

  // Strictly one service at a time: the first grant for a purpose self-provisions
  // the shared secret (getInternalSecret), which must not race itself.
  const results: ProvisionResult[] = [];
  await pairs.reduce<Promise<void>>(async (previous, { service, pair }) => {
    await previous;
    if (pair.kind === 'no-env-local') {
      onSkip(service);
      return;
    }
    const result =
      pair.kind === 'existing'
        ? await provisionExisting(service, pair, deps)
        : await provisionMissing(repoRoot, service, deps);
    results.push(result);
    onResult(result);
  }, Promise.resolve());
  return results;
}

/**
 * `--dry-run` (#2483): everything a real run does that can fail BEFORE it
 * touches state, and nothing that changes any. Validates every `.env.local`
 * pair (read-only), then loads every module the real run would load
 * ({@link loadKernelModules}) so a module-resolution error surfaces here
 * instead of mid-deploy. Never mints, writes, registers or grants; never
 * connects to the database; returns one line per service with no key material.
 */
export async function dryRunServices(repoRoot: string, services: readonly BootstrapService[]): Promise<string[]> {
  const pairs = inspectServices(repoRoot, services);
  await loadKernelModules();
  const outcomes: Record<PairState['kind'], string> = {
    'no-env-local': 'would skip (no .env.local)',
    missing: 'would mint',
    existing: 'would keep existing identity',
    invalid: 'invalid',
  };
  return pairs.map(({ service, pair }) => `${service.name} · dry-run · ${outcomes[pair.kind]}`);
}

/** `service · did · minted|existing · grantId` — never carries key material. */
export function formatResult(result: ProvisionResult): string {
  return `${result.service} · ${result.did} · ${result.status} · ${result.grantId}`;
}

// ── Real dependencies (kernel DB / vault) ────────────────────────────────────

/**
 * Every module {@link createKernelDeps} loads lazily, in one place — the real
 * deps below and the `--dry-run` preload share these loaders so the dry run
 * can never drift from what a real run imports.
 */
const loadAuth = () => import('@imajin/auth');
const loadKernelDb = () => import('../../apps/kernel/src/db/index.js');
const loadGrant = () => import('./attestation-internal-api-key-grant.js');
const loadCronGrant = () => import('./cron-secret-grant.js');
const loadWatchdogGrant = () => import('./watchdog-key-grant.js');

/** Load (without calling anything in) every module a real provisioning run imports. */
export async function loadKernelModules(): Promise<void> {
  await Promise.all([loadAuth(), loadKernelDb(), loadGrant(), loadCronGrant(), loadWatchdogGrant()]);
}

/**
 * The production {@link ProvisionDeps}. Kernel modules are imported lazily so
 * argument/`.env.local` validation errors surface without needing a database.
 * This file is compiled to one native ES module at package build time
 * (packages/provision-bootstrap, #2485), so every
 * import below — including the ESM-only transitive ones (`@imajin/auth`,
 * `@ipld/dag-cbor` via `@imajin/cid`) — resolves with Node's ESM resolver (#2483).
 */
export function createKernelDeps(grantedBy: string): ProvisionDeps {
  return {
    async mintIdentity() {
      const { generateKeypair, createDID } = await loadAuth();
      const keypair = generateKeypair();
      return { did: createDID(keypair.publicKey), publicKey: keypair.publicKey, privateKey: keypair.privateKey };
    },

    async identityFromPrivateKey(privateKey) {
      const { getPublicKey, createDID } = await loadAuth();
      try {
        const publicKey = getPublicKey(privateKey);
        return { did: createDID(publicKey), publicKey };
      } catch {
        return null;
      }
    },

    async registerIdentity({ did, publicKey, name }) {
      const { getClient } = await loadKernelDb();
      // #2960: Drizzle's insert names every schema column, even unused ones.
      // Only name columns we write so an additive migration cannot break this.
      await getClient()`
        INSERT INTO auth.identities (id, scope, subtype, public_key, name, tier)
        VALUES (${did}, 'actor', 'service', ${publicKey}, ${name}, 'preliminary')
        ON CONFLICT DO NOTHING
      `;
    },

    async ensureGrant(did) {
      const { ensureAttestationInternalApiKeyGrant } = await loadGrant();
      return ensureAttestationInternalApiKeyGrant(did, grantedBy);
    },

    async ensureCronSecretGrant(did) {
      const { ensureCronSecretGrant } = await loadCronGrant();
      const result = await ensureCronSecretGrant(did, grantedBy);
      if (result.status === 'ok') {
        const { ensureWatchdogKeyGrant } = await loadWatchdogGrant();
        await ensureWatchdogKeyGrant(did, grantedBy);
      }
      return result;
    },
  };
}
