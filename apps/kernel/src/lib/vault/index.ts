import { randomBytes, randomUUID } from 'node:crypto';
import {
  VaultEntryService,
  InMemoryFieldLock,
  createDefaultAdapters,
  sealSecret,
  unsealSecret,
  computeVaultCid,
  deriveKeyId,
  signVaultPayload,
  assertEntryIntegrity,
  prepareRotationEntry,
  unwrapFieldKey,
  wrapFieldKey,
  verifyEntryIntegrity,
  VAULT_ENTRY_VERSION_V1,
  VAULT_ENTRY_VERSION_V2,
  IntegrityErrorCode,
  VaultIntegrityError,
  type VaultEntry,
  type VaultRepository,
  type DelegationWrappedKey,
} from '@imajin/vault-core';
import { verifySync, crypto as authCrypto } from '@imajin/auth';
import { publish } from '@imajin/bus';
import { and, eq, isNull, like, desc, type SQL } from 'drizzle-orm';
import { createLogger } from '@imajin/logger';
import {
  db,
  attestations,
  vaultDelegationGrants,
  vaultGrantRequests,
  vaultOwnerEnvelopes,
  type VaultDelegationGrant,
  type NewVaultDelegationGrant,
  type VaultOwnerEnvelope,
} from '@/src/db';
import { generateId } from '@/src/lib/kernel/id';
import { getSealKey, getNodeSigningIdentity, getNodeXPrivateKey, getNodeXPublicKey, getOwnerXPrivateKey, getOwnerXPublicKey, isVaultTier1, getExternalOwnerXPublicKey, getExternalOwnerEdPublicKey } from './sealing';
import { getVaultRepository } from './vault-repository';
import { VaultDelegationError } from './errors';
import { isInternalSecretField } from './internal-secret';
import { rotateInternalSecret } from './internal-secret-rotate';
import { reissueFieldGrants } from './shared-internal-secret';
import { isAgentKeyField, isBankDetailsField, isCloudflareImportedKeyField, isConnectorField, isDeploymentReadImportedKeyField, isExternalMcpField, isPrivateCustodyField, isSshCaField, isTailnetKeyField } from './field-grammar';
import { isCloudflarePurpose } from '@/src/lib/cloudflare/contract';
import { forEachSequential, mapWithConcurrency } from '@/src/lib/async/sequential';

const log = createLogger('kernel');

/** Max owner envelopes scanned concurrently when building the grant-renewal worklist. */
const RENEWABLE_SCAN_CONCURRENCY = 5;

/**
 * What the grant/envelope helpers below run their statements on: the shared
 * pool by default, or a caller's open transaction (#2451). Same idiom as
 * `TxExecutor` in `lib/pay/settle-core.ts`.
 */
export type DbExecutor = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete'>;

// Thin, always-lazy indirection so `vaultService` can be constructed eagerly
// (cheap — no I/O, no path resolution) while every actual load()/save() call
// still routes through the lazy getVaultRepository() (./vault-repository.ts).
const lazyRepository: VaultRepository = {
  load: () => getVaultRepository().load(),
  save: (vault) => getVaultRepository().save(vault),
};

const lock = new InMemoryFieldLock();
export const vaultAdapters = createDefaultAdapters();

export const vaultService = new VaultEntryService(lazyRepository, {
  lock,
  adapters: vaultAdapters,
});

/**
 * Resolve the `previousCid` a new entry for `field` must chain from.
 *
 * Reads the RAW latest entry (`peek`), not `get`, for two reasons:
 *   - `get` hides tombstones, so a re-seal after a disconnect would sign a
 *     payload with no `previousCid` while the store still chains from the
 *     tombstone — a signed/persisted mismatch that fails verification forever.
 *   - `get` asserts integrity, so an unverifiable entry would make it
 *     impossible to write a replacement over it.
 *
 * The peeked entry is never unsealed here; only its cid is read.
 */
async function resolvePreviousCid(field: string): Promise<string | undefined> {
  const latest = await vaultService.peek(field);
  return latest?.cid;
}

// ── Owner envelopes (#1521) ────────────────────────────────────────────────

/**
 * Persist the owner's recoverable copy of a field key.
 *
 * Without this the field key exists only inside the delegation grant (wrapped to
 * the node), which means revoking or expiring that grant would destroy the last
 * copy — making expiry a permanent lockout and porting impossible. The envelope
 * is what lets the owner re-issue a grant later, to this node or a different one,
 * with no cooperation from the node holding the current grant.
 *
 * Wrapped `nodeXPriv → ownerXPub`, so only the owner can open it. `senderXPub` is
 * recorded because ECDH needs the counterparty key at unwrap time.
 *
 * Upserted rather than inserted: `keyId` is derived from the node's signing key and
 * so is constant across re-seals. The envelope therefore always tracks the CURRENT
 * field key, and a re-seal deliberately crypto-erases the superseded one.
 *
 * The raw field key is never logged.
 */
async function writeOwnerEnvelope(
  params: {
    field: string;
    keyId: string;
    fieldKey: Buffer;
    ownerXPub: string;
  },
  executor: DbExecutor = db,
): Promise<void> {
  const senderXPub = getNodeXPublicKey();
  const wrapped = wrapFieldKey(params.fieldKey, params.ownerXPub, getNodeXPrivateKey());

  await executor
    .insert(vaultOwnerEnvelopes)
    .values({
      id: generateId('vwe'),
      field: params.field,
      keyId: params.keyId,
      ownerXPub: params.ownerXPub,
      senderXPub,
      wrappedKey: wrapped.encryptedKey,
      wrappedNonce: wrapped.nonce,
    })
    .onConflictDoUpdate({
      target: [vaultOwnerEnvelopes.field, vaultOwnerEnvelopes.keyId],
      set: {
        ownerXPub: params.ownerXPub,
        senderXPub,
        wrappedKey: wrapped.encryptedKey,
        wrappedNonce: wrapped.nonce,
        createdAt: new Date(),
      },
    });
}

/**
 * Return true when the owner holds a recoverable copy of the field key for
 * (field, keyId).
 *
 * This is the precondition for erasing a grant's key material. Erase is
 * irreversible, so it must never run when this returns false.
 */
async function hasOwnerEnvelope(field: string, keyId: string, executor: DbExecutor = db): Promise<boolean> {
  const rows = await executor
    .select({ id: vaultOwnerEnvelopes.id })
    .from(vaultOwnerEnvelopes)
    .where(and(eq(vaultOwnerEnvelopes.field, field), eq(vaultOwnerEnvelopes.keyId, keyId)))
    .limit(1);
  return rows.length > 0;
}

/**
 * Values that blank a grant's wrapped key material.
 *
 * Marking a grant `revoked` only stops `fetchActiveGrant` from returning it — the
 * wrapped key stays in the row, so anyone with `nodeXPriv` and database access can
 * still recover the field key from a revoked grant. Revocation constrained the code
 * path, not an attacker, and expiry inherited the same weakness.
 *
 * Blanking the material is what gives revocation and expiry real effect.
 */
const ERASED_KEY_MATERIAL = { wrappedKey: '', wrappedNonce: '' } as const;

/** The columns erasing a grant's key material needs to identify it. */
type ErasableGrant = Pick<VaultDelegationGrant, 'id' | 'field' | 'keyId'>;

/**
 * Erase key material for grants leaving `active`, but only where an owner envelope
 * exists for that (field, keyId).
 *
 * Grants with no envelope are left intact and logged: for those the wrapped key is
 * still the only copy of the field key, so erasing it would destroy the secret.
 * Those are pre-#1521 grants and stop appearing once every field is re-sealed.
 *
 * What the guard does and does not promise, stated exactly, because `keyId` is
 * derived from the node's signing key and so does not distinguish generations of a
 * field:
 *   - **Revoke / expire** — the erased grant covers the field's current entry, and
 *     the envelope holds that same current field key. The owner can still re-issue,
 *     so nothing is lost. This is the case the guard exists for.
 *   - **Supersede on re-seal** — the envelope has already been upserted to the NEW
 *     field key, so erasing the superseded grant destroys the last copy of the OLD
 *     one, and history reads of superseded generations become permanently
 *     unavailable.
 *
 * That last behaviour is intended, not a limitation to work around. The vault holds
 * rotating credentials: a superseded generation should be unreadable, because the
 * alternative is a decryptable archive of every secret the field has ever held —
 * more to steal, for no operational benefit. History belongs in signed events, not
 * in the secret store.
 */
async function eraseGrantKeyMaterial(
  grants: ErasableGrant[],
  executor: DbExecutor = db,
): Promise<string[]> {
  // Each grant is independent (own row, own envelope check), so they run side by
  // side; the result keeps the input order.
  const outcomes = await Promise.all(grants.map((grant) => eraseOneGrantKeyMaterial(grant, executor)));
  return outcomes.filter((id): id is string => id !== undefined);
}

/** Erase one grant's key material; returns its id, or undefined when the no-envelope guard skipped it. */
async function eraseOneGrantKeyMaterial(
  grant: ErasableGrant,
  executor: DbExecutor,
): Promise<string | undefined> {
  if (!(await hasOwnerEnvelope(grant.field, grant.keyId, executor))) {
    log.warn(
      { grantId: grant.id, field: grant.field },
      'Vault: skipping key-material erase — no owner envelope, wrapped key is the only copy',
    );
    return undefined;
  }

  await executor
    .update(vaultDelegationGrants)
    .set(ERASED_KEY_MATERIAL)
    .where(eq(vaultDelegationGrants.id, grant.id));
  return grant.id;
}

/**
 * Supersede the active grants matched by `where` and erase their key material.
 *
 * Callers run this immediately after writing a new envelope for the field, so the
 * erase deliberately destroys the superseded generation's key while leaving the
 * current one recoverable. See {@link eraseGrantKeyMaterial} for the exact
 * guarantee.
 */
async function supersedeGrants(where: SQL | undefined, executor: DbExecutor = db): Promise<void> {
  const superseded = await executor
    .update(vaultDelegationGrants)
    .set({ status: 'superseded' })
    .where(where)
    .returning({
      id: vaultDelegationGrants.id,
      field: vaultDelegationGrants.field,
      keyId: vaultDelegationGrants.keyId,
    });

  await eraseGrantKeyMaterial(superseded, executor);
}

/**
 * Supersede (and erase the key material of) the active grant for exactly
 * `(subject, grantedTo, field)`. Exported for rotation re-issue of an
 * internal secret's external grantees (#2446); same semantics every re-seal
 * path in this module applies to its own tuple. Pass a transaction as
 * `executor` to make it part of a larger atomic change (#2451).
 */
export async function supersedeActiveGrant(tuple: GrantTuple, executor: DbExecutor = db): Promise<void> {
  await supersedeGrants(activeGrantTuple(tuple), executor);
}

/** A grant's identity: who granted `field` to whom. */
interface GrantTuple {
  subject: string;
  grantedTo: string;
  field: string;
}

/** WHERE clause for the single active grant of a {@link GrantTuple} (`uniq_vault_delegation_active`). */
export function activeGrantTuple(tuple: GrantTuple): SQL | undefined {
  return and(
    eq(vaultDelegationGrants.subject, tuple.subject),
    eq(vaultDelegationGrants.grantedTo, tuple.grantedTo),
    eq(vaultDelegationGrants.field, tuple.field),
    eq(vaultDelegationGrants.status, 'active'),
  );
}

/**
 * Erase key material for a set of grants that have already been moved out of
 * `active` by the caller. Exported for the revoke route and the expiry sweep.
 * Pass a transaction as `executor` to make the erase part of a larger atomic
 * change (delete-secret, #2698); the default is the shared pool.
 */
export async function eraseInactiveGrantKeyMaterial(
  grants: ErasableGrant[],
  executor: DbExecutor = db,
): Promise<string[]> {
  return eraseGrantKeyMaterial(grants, executor);
}

// ── Self-healing active-grant insert (#1756) ────────────────────────────────

/** Postgres SQLSTATE for a unique-constraint violation. */
const UNIQUE_VIOLATION = '23505';

/**
 * True when `err` is a Postgres unique-violation raised by `constraintName`.
 *
 * An absent `constraint_name` (some drivers/mocks surface only the SQLSTATE)
 * is treated as a match rather than letting a genuine conflict on this insert
 * escape as an unhandled 500 — the caller only ever inserts into one table
 * here, so there is nothing else a 23505 on this statement could be.
 */
function isUniqueViolationOn(err: unknown, constraintName: string): boolean {
  const pgErr = err as { code?: unknown; constraint_name?: unknown; constraint?: unknown } | null;
  if (pgErr?.code !== UNIQUE_VIOLATION) {
    return false;
  }
  const name = pgErr.constraint_name ?? pgErr.constraint;
  return name === undefined || name === constraintName;
}

/**
 * Insert a new active delegation grant row, self-healing when one already
 * occupies the same (subject, grantedTo, field, keyId) tuple that
 * `uniq_vault_delegation_active` enforces uniqueness over (#1756).
 *
 * Callers already supersede that tuple's current active row before calling
 * this (see `sealAndStoreV2` / `sealAndGrantStaticSecret`), so the common case
 * is a plain INSERT. This is the safety net for when that proactive supersede
 * and the table's actual state have diverged — a grant written through a
 * different code path, a partial failure between two writes, or a second seal
 * for the same tuple racing this one. Rather than letting
 * `uniq_vault_delegation_active` reject the insert outright (the QuickBooks
 * `connect_error` crash), supersede whatever currently occupies the tuple and
 * retry once.
 *
 * Inside a caller's transaction (`executor`) the retry is skipped: Postgres
 * aborts the whole transaction on the violation, so the error propagates and
 * the caller's rollback leaves nothing behind (#2451).
 */
async function insertActiveGrant(row: NewVaultDelegationGrant, executor: DbExecutor = db): Promise<void> {
  try {
    await executor.insert(vaultDelegationGrants).values(row);
  } catch (err) {
    if (executor !== db || !isUniqueViolationOn(err, 'uniq_vault_delegation_active')) {
      throw err;
    }
    log.warn(
      { field: row.field, subject: row.subject, grantedTo: row.grantedTo },
      'Vault: active grant insert collided with an existing row — superseding and retrying',
    );
    await supersedeGrants(
      and(
        eq(vaultDelegationGrants.subject, row.subject),
        eq(vaultDelegationGrants.grantedTo, row.grantedTo),
        eq(vaultDelegationGrants.field, row.field),
        eq(vaultDelegationGrants.keyId, row.keyId),
        eq(vaultDelegationGrants.status, 'active'),
      ),
    );
    await db.insert(vaultDelegationGrants).values(row);
  }
}

/**
 * Seal a plaintext secret and store it as a signed vault entry.
 *
 * Encrypts with the node's AES-256-GCM seal key, signs with AUTH_PRIVATE_KEY,
 * asserts full entry integrity, and persists. Callable in-process from any
 * tool handler — no HTTP self-call required.
 *
 * No plaintext is logged at any point.
 */
export async function sealAndStore(field: string, plaintext: string): Promise<VaultEntry> {
  const sealKey = getSealKey();
  const identity = getNodeSigningIdentity();

  const blob = sealSecret(plaintext, sealKey);
  const cid = await computeVaultCid(blob);
  const keyId = deriveKeyId(identity.senderPubkey);
  const timestamp = new Date().toISOString();

  const previousCid = await resolvePreviousCid(field);

  const payload = {
    version: VAULT_ENTRY_VERSION_V1 as typeof VAULT_ENTRY_VERSION_V1,
    field,
    cid,
    encrypted: blob.encrypted,
    nonce: blob.nonce,
    senderDid: identity.senderDid,
    senderPubkey: identity.senderPubkey,
    keyId,
    timestamp,
    ...(previousCid === undefined ? {} : { previousCid }),
  };

  const signature = signVaultPayload(payload, identity.privateKeyHex);
  const entry: VaultEntry = { ...payload, signature };

  await assertEntryIntegrity(entry, vaultAdapters);
  return vaultService.set(entry);
}

/**
 * Seal a plaintext secret as a v2 delegation-grant entry and store it.
 *
 * Unlike sealAndStore (v1), the plaintext is encrypted with a random per-field
 * AES-256-GCM key (not the node-derived seal key). That field key is then
 * ECDH-wrapped by the owner agent and stored as a vault_delegation_grants row.
 *
 * ## Tier 0 (default): the node acts as its own owner agent.
 * The field key is wrapped to the node's X25519 pubkey using the owner's X25519
 * private key (both derived from AUTH_PRIVATE_KEY). Returns `{ entry, grantId }`.
 *
 * ## Tier 1 (VAULT_OWNER_X_PUB + VAULT_OWNER_ED_PUB set): external owner agent.
 * The field key is wrapped from nodeXPriv → ownerXPub (for secure delivery) and
 * stored in vault_grant_requests. A vault.grant.requested event is emitted so
 * the external owner agent (imajin-cli vault serve) can recover the key, create
 * the canonical delegation grant, and POST it to /api/vault/delegation/grant.
 * Returns `{ entry, grantId: null, requestId }`.
 *
 * No plaintext is logged at any point.
 */
export async function sealAndStoreV2(
  field: string,
  plaintext: string,
  options: { expiresAt?: Date | null } = {},
): Promise<{ entry: VaultEntry; grantId: string | null; requestId: string | null }> {
  const identity = getNodeSigningIdentity();
  const fieldKey = randomBytes(32);

  const blob = sealSecret(plaintext, fieldKey);
  const cid = await computeVaultCid(blob);
  const keyId = deriveKeyId(identity.senderPubkey);
  const timestamp = new Date().toISOString();

  // Raw latest entry (tombstones included) — both for chaining previousCid and
  // for deciding whether a prior delegation grant needs superseding.
  const existingEntry = await vaultService.peek(field);
  const previousCid = existingEntry?.cid;

  const payload = {
    version: VAULT_ENTRY_VERSION_V2 as typeof VAULT_ENTRY_VERSION_V2,
    field,
    cid,
    encrypted: blob.encrypted,
    nonce: blob.nonce,
    senderDid: identity.senderDid,
    senderPubkey: identity.senderPubkey,
    keyId,
    timestamp,
    custodyScheme: 'delegation-grant' as const,
    ...(previousCid === undefined ? {} : { previousCid }),
  };

  const signature = signVaultPayload(payload, identity.privateKeyHex);
  const entry: VaultEntry = { ...payload, signature };

  await assertEntryIntegrity(entry, vaultAdapters);
  await vaultService.set(entry);

  // `undefined` means "use the configured default"; an explicit `null` means the
  // caller genuinely wants a non-expiring grant and must not be overridden.
  const expiresAt = options.expiresAt === undefined
    ? defaultGrantExpiry()
    : options.expiresAt;

  // ── Tier 1: external owner agent ────────────────────────────────────────────────
  if (isVaultTier1()) {
    const ownerXPub = getExternalOwnerXPublicKey();
    const nodeXPub = getNodeXPublicKey();

    // Durable owner copy, written before the request. The request row carries the
    // same wrap, but it is a queue entry with its own lifecycle — the envelope is
    // what survives fulfilment, expiry, and any pruning of that queue.
    await writeOwnerEnvelope({ field, keyId, fieldKey, ownerXPub });

    // Wrap the field key from nodeXPriv → ownerXPub so only the owner agent can
    // recover it (unwrapFieldKey(wrapped, nodeXPub, ownerXPriv)).
    const wrappedForOwner = wrapFieldKey(fieldKey, ownerXPub, getNodeXPrivateKey());
    const requestId = randomUUID();
    const requestRowId = generateId('vgr');

    await db.insert(vaultGrantRequests).values({
      id: requestRowId,
      field,
      keyId,
      requestId,
      nodeXPub,
      ownerXPub,
      wrappedFieldKey: wrappedForOwner.encryptedKey,
      wrappedFieldKeyNonce: wrappedForOwner.nonce,
      status: 'pending',
      expiresAt,
      // A self-grant: this node is both the granting and receiving party. Written
      // explicitly (#1603) rather than left NULL so the owner agent never has to
      // infer the custody shape.
      subject: identity.senderDid,
      grantedTo: identity.senderDid,
    });

    // Fire-and-forget: emit the request event so the owner agent is notified.
    publish('vault.grant.requested', {
      issuer: identity.senderDid,
      subject: identity.senderDid,
      scope: 'vault',
      payload: {
        field,
        nodeXPub,
        nodeDid: identity.senderDid,
        keyId,
        requestId,
        wrappedFieldKey: wrappedForOwner.encryptedKey,
        wrappedFieldKeyNonce: wrappedForOwner.nonce,
        ownerXPub,
        expiresAt: expiresAt?.toISOString() ?? null,
        grantSubject: identity.senderDid,
        grantedTo: identity.senderDid,
        context_id: requestId,
        context_type: 'vault',
      },
    }).catch((err: unknown) => {
      log.error({ err: String(err), field, requestId }, 'Bus publish error for vault.grant.requested');
    });

    log.info({ field, requestId }, 'Vault Tier 1: grant request created, waiting for owner agent');
    return { entry, grantId: null, requestId };
  }

  // ── Tier 0: node acts as its own owner agent ───────────────────────────────

  const nodeXPub = getNodeXPublicKey();

  // Durable owner copy. In Tier 0 the owner is this node, so the envelope adds no
  // custody separation — but it keeps the invariant uniform, which is what lets
  // erase-on-revoke apply to every v2 entry regardless of tier, and what makes a
  // later promotion to Tier 1 a re-grant rather than a re-seal.
  await writeOwnerEnvelope({ field, keyId, fieldKey, ownerXPub: getOwnerXPublicKey() });

  // Wrap the field key: owner (this node in Tier 0) wraps to the node's X25519 pubkey.
  const wrapped = wrapFieldKey(fieldKey, nodeXPub, getOwnerXPrivateKey());

  const grantRaw = {
    subject: identity.senderDid,
    grantedTo: identity.senderDid,  // self-grant in Tier 0
    field,
    ownerXPub: getOwnerXPublicKey(),
    wrappedKey: wrapped.encryptedKey,
    wrappedNonce: wrapped.nonce,
    keyId,
    expiresAt,
  };

  const ownerSignature = authCrypto.signSync(
    canonicalizeGrantPayload(grantRaw),
    identity.privateKeyHex,
  );

  // Read the grant we are about to supersede BEFORE superseding it (#2446):
  // a re-seal/rotation replaces the key material, never what the grant is
  // FOR. Without this the new row landed with `purpose = NULL`, and every
  // purpose-keyed lookup (`getInternalSecret`, `listGrantsForGrantee`, an
  // agent discovering its grant by purpose) lost the field on its next read.
  const inherited = await inheritableGrantMetadata(identity.senderDid, identity.senderDid, field);

  // Supersede any existing active delegation grant for this (field, node) pair.
  // This handles re-sealing: the old ciphertext+grant become orphaned together.
  //
  // Unconditional — NOT gated on `existingEntry?.custodyScheme` (#1756). The
  // vault entry just peeked and `vault_delegation_grants` can diverge: a grant
  // written by a different call path, a partial failure between the two
  // writes, or an app-context seal that landed on a different DID's field than
  // a previous per-user seal. Gating this on the vault entry's own custody
  // flag skipped the supersede exactly when that divergence existed, and the
  // INSERT below then collided with `uniq_vault_delegation_active` instead of
  // rotating. Superseding unconditionally is a correct no-op (0 rows touched)
  // when nothing is active yet.
  await supersedeGrants(
    and(
      eq(vaultDelegationGrants.subject, identity.senderDid),
      eq(vaultDelegationGrants.grantedTo, identity.senderDid),
      eq(vaultDelegationGrants.field, field),
      eq(vaultDelegationGrants.status, 'active'),
    ),
  );

  const grantId = generateId('vdg');
  await insertActiveGrant({
    id: grantId,
    ...grantRaw,
    ownerSignature,
    status: 'active',
    // Self-describing: the recipient pubkey ECDH needs, and the verifier this
    // grant's signature must check against (the node itself, for a self-grant).
    recipientXPub: nodeXPub,
    ownerEdPub: identity.senderPubkey,
    // #2446 — carried forward from the superseded grant (bookkeeping only,
    // not part of the signed payload, same as sealAndGrantStaticSecret).
    purpose: inherited.purpose,
    oneTime: inherited.oneTime,
  });

  return { entry, grantId, requestId: null };
}

/**
 * The unsigned, agent-facing bookkeeping a replacement grant must carry
 * forward from the ACTIVE grant it supersedes for `(subject, grantedTo,
 * field)` (#2446). Everything else on a grant row is either signed key
 * material (re-derived from the fresh seal) or lifecycle state (status,
 * acks, fetch timestamps) that belongs to the old generation only.
 *
 * `expiresAt` is deliberately NOT inherited here: the TTL a re-seal gets is
 * a rotation-policy question (#2354), and the existing default-TTL
 * behaviour of each caller is left exactly as it was.
 *
 * No active grant (first seal, or a field whose grant was revoked) yields
 * the column defaults — identical to what every caller wrote before.
 */
export async function inheritableGrantMetadata(
  subject: string,
  grantedTo: string,
  field: string,
): Promise<{ purpose: string | null; oneTime: boolean }> {
  const [row] = await db
    .select({ purpose: vaultDelegationGrants.purpose, oneTime: vaultDelegationGrants.oneTime })
    .from(vaultDelegationGrants)
    .where(activeGrantTuple({ subject, grantedTo, field }))
    .limit(1);
  return { purpose: row?.purpose ?? null, oneTime: row?.oneTime ?? false };
}

/** Why {@link clearSelfGrantExpiry} could not clear an expiry — each needs an operator, not a boot. */
export type SelfGrantExpiryBlocker = 'tier1' | 'not-self-grant' | 'foreign-signer' | 'key-material-erased';

export type ClearSelfGrantExpiryResult =
  | { status: 'none' }
  | { status: 'cleared'; previousExpiresAt: Date }
  | { status: 'blocked'; expiresAt: Date; reason: SelfGrantExpiryBlocker };

/** The node can only re-sign a grant it issued to itself with its own key, and only while the key material exists. */
function selfGrantExpiryBlocker(
  grant: VaultDelegationGrant,
  identity: { senderDid: string; senderPubkey: string },
): SelfGrantExpiryBlocker | undefined {
  if (isVaultTier1()) return 'tier1';
  if (grant.subject !== identity.senderDid || grant.grantedTo !== identity.senderDid) return 'not-self-grant';
  if (grant.ownerEdPub && grant.ownerEdPub !== identity.senderPubkey) return 'foreign-signer';
  if (!grant.wrappedKey || !grant.wrappedNonce) return 'key-material-erased';
  return undefined;
}

/**
 * Make the node's own active self-grant non-expiring (#2451).
 *
 * An internal secret has one in-process consumer: its self-grant is how the
 * node reads its own secret, so a TTL on it only ever produces a lockout (every
 * lookup throws `not fetchable (status: expired)` and the kernel falls back to
 * env). A pre-#2446 rotate stamped one via `defaultGrantExpiry()` whenever
 * `VAULT_GRANT_TTL_DAYS` was set, and re-tagging that grant kept it.
 *
 * `expiresAt` is part of the SIGNED grant payload, so clearing it re-signs the
 * grant with the node key. No re-seal, no new key: the wrapped key, grantees and
 * every other column are untouched. Still-active-but-lapsed grants are renewed
 * too, as long as their key material has not been erased yet.
 *
 * `blocked` means the node cannot do this itself (Tier 1 owner-agent grant, a
 * grant signed by another owner, or erased key material); the caller reports
 * the date so an operator can rotate. Idempotent under a race.
 */
export async function clearSelfGrantExpiry(grantId: string): Promise<ClearSelfGrantExpiryResult> {
  const [grant] = await db
    .select()
    .from(vaultDelegationGrants)
    .where(and(eq(vaultDelegationGrants.id, grantId), eq(vaultDelegationGrants.status, 'active')))
    .limit(1);
  if (!(grant?.expiresAt instanceof Date)) {
    return { status: 'none' };
  }

  const identity = getNodeSigningIdentity();
  const reason = selfGrantExpiryBlocker(grant, identity);
  if (reason) {
    return { status: 'blocked', expiresAt: grant.expiresAt, reason };
  }

  const ownerSignature = authCrypto.signSync(
    canonicalizeGrantPayload({ ...grant, expiresAt: null }),
    identity.privateKeyHex,
  );
  await db
    .update(vaultDelegationGrants)
    .set({ expiresAt: null, ownerSignature })
    .where(and(eq(vaultDelegationGrants.id, grantId), eq(vaultDelegationGrants.status, 'active')));
  return { status: 'cleared', previousExpiresAt: grant.expiresAt };
}

/**
 * Write a signed tombstone (deleted: true) for a vault field, removing it
 * from all future reads while preserving the audit chain.
 *
 * Safe to call on a field that does not exist — returns undefined without error.
 * Also safe to call on an already-tombstoned or UNVERIFIABLE field: this is the
 * recovery path connector disconnect relies on, so it must never depend on the
 * existing entry being readable. It peeks the raw latest entry and only reads
 * its cid — the corrupt entry is never unsealed, and the fresh tombstone is
 * signed by the current node identity.
 *
 * No plaintext is logged at any point.
 */
export async function deleteFromVault(field: string): Promise<VaultEntry | undefined> {
  const existingEntry = await vaultService.peek(field);
  if (!existingEntry) {
    return undefined;
  }

  const sealKey = getSealKey();
  const identity = getNodeSigningIdentity();

  // Seal a fresh tombstone payload so the CID is unique (not a re-hash of the
  // existing blob). The plaintext 'DELETED' is semantically meaningless but
  // gives each tombstone a distinct CID for the chain.
  const blob = sealSecret('DELETED', sealKey);
  const cid = await computeVaultCid(blob);
  const keyId = deriveKeyId(identity.senderPubkey);
  const timestamp = new Date().toISOString();

  const payload = {
    version: VAULT_ENTRY_VERSION_V1 as typeof VAULT_ENTRY_VERSION_V1,
    field,
    cid,
    encrypted: blob.encrypted,
    nonce: blob.nonce,
    senderDid: identity.senderDid,
    senderPubkey: identity.senderPubkey,
    keyId,
    timestamp,
    previousCid: existingEntry.cid,
    deleted: true as const,
  };

  const signature = signVaultPayload(payload, identity.privateKeyHex);
  const entry: VaultEntry = { ...payload, signature };
  return vaultService.set(entry);
}

/**
 * Re-seal a new plaintext value for an existing vault field, chaining the
 * previousCid for a tamper-evident history.
 *
 * Dispatches on the EXISTING entry's custodyScheme (#1546):
 *   'delegation-grant' (v2) — delegates entirely to sealAndStoreV2, which
 *     already generates a fresh per-field AES key, chains previousCid, writes
 *     the owner envelope, and supersedes + crypto-erases the prior active
 *     grant. Rotation is "re-seal, keep the chain" for v2 fields; it must run
 *     through the exact same custody machinery a fresh v2 seal does, or the
 *     two paths silently drift apart.
 *   'node-sealed' / absent (v1) — unchanged: re-seals with the node's static
 *     derived key via prepareRotationEntry.
 *
 * Before this dispatch existed, EVERY rotation — regardless of the existing
 * entry's version — hardcoded v1 via prepareRotationEntry. That silently
 * downgraded a v2 field's custody on its very next rotation: the v1 read path
 * kept working (via the node's static seal key), so nothing broke visibly,
 * but the field silently exited delegation-grant custody and the old
 * vault_delegation_grants row was left dangling, active, and unusable.
 *
 * Throws if the field does not exist yet — use sealAndStore for initial writes.
 * No plaintext is logged at any point.
 */
export async function rotateAndStore(field: string, plaintext: string): Promise<VaultEntry> {
  const existingEntry = await vaultService.get(field);
  if (!existingEntry) {
    throw new Error(`vault rotateAndStore: field '${field}' not found — use sealAndStore for initial writes`);
  }

  if (existingEntry.custodyScheme === 'delegation-grant') {
    // #2446: an internal-secret field is found by PURPOSE and tracked by its
    // provisions row — rotate it through the same custody path that
    // provisioned it, never the generic node re-seal.
    if (isInternalSecretField(field)) {
      return rotateInternalSecret(field, plaintext);
    }
    return rotateDelegationGrantField(field, plaintext);
  }

  const sealKey = getSealKey();
  const identity = getNodeSigningIdentity();

  const blob = sealSecret(plaintext, sealKey);
  const entry = await prepareRotationEntry(
    existingEntry,
    blob,
    identity.senderPubkey,
    identity.privateKeyHex
  );

  await assertEntryIntegrity(entry, vaultAdapters);
  return vaultService.set(entry);
}

/** Attribution for grants re-issued by an operator rotation (the operator is on the rotate event itself). */
const ROTATION_GRANTED_BY = 'vault.rotate';

/**
 * Rotate a v2 (`delegation-grant`) field that is NOT an internal secret, and
 * re-issue every external grantee on the new key (#2450).
 *
 * `sealAndStoreV2` re-seals under a fresh field key and supersedes only the
 * node's own self-grant; every OTHER active grant (connector
 * `<purpose>:<did>`, Warp/plugin sealed key, …) would keep the OLD wrapped
 * key and silently stop decrypting. So the external grantee set is read
 * BEFORE the re-seal and each one is re-issued from the new self-grant with
 * its own subject/purpose/expiry/one-time carried forward (expired or
 * consumed grants are dropped, never widened) — see {@link reissueFieldGrants}.
 *
 * Tier 1 (external owner agent) cannot re-issue — the node cannot sign a new
 * grant row — so a field with external grantees is refused BEFORE anything is
 * written rather than stranding them. Operator-initiated only: no boot path
 * reaches this function (#2245 countersign ruling).
 */
async function rotateDelegationGrantField(field: string, plaintext: string): Promise<VaultEntry> {
  const ownerDid = getNodeSigningIdentity().senderDid;
  const previousGrants = await listActiveGrantsForField(field);
  const externalCount = previousGrants.filter((g) => g.grantedTo !== ownerDid).length;
  if (externalCount > 0 && isVaultTier1()) {
    throw new Error(
      `vault rotate: '${field}' has ${externalCount} external grantee(s) and Tier 1 vault custody cannot re-issue ` +
        'their grants — revoke them first; nothing was changed',
    );
  }

  const { entry, grantId } = await sealAndStoreV2(field, plaintext);
  if (externalCount === 0 || grantId === null) {
    return entry;
  }

  const { reissued, dropped, announce } = await reissueFieldGrants({
    field,
    sourceGrantId: grantId,
    previousGrants,
    grantedBy: ROTATION_GRANTED_BY,
  });
  announce();
  log.info(
    { field, grantId, reissuedGrantIds: reissued, droppedExpiredGrantees: dropped },
    'Vault: rotated a delegation-grant field — external grantees moved to the new key',
  );
  return entry;
}

/**
 * Return true when the vault field holds a usable, verifiable secret.
 *
 * Never unseals — safe for status checks where the plaintext is not needed.
 * Returns false when the field is absent, tombstoned via
 * {@link deleteFromVault}, or fails integrity verification.
 *
 * Treating an unverifiable entry as `false` is the fail-closed reading of
 * "is a usable credential sealed here?". Throwing instead would take down the
 * connector status endpoint that renders the Disconnect button, making a single
 * bad entry unrecoverable through the UI. The integrity failure is logged so
 * the underlying problem stays visible rather than being silently swallowed.
 */
export async function vaultFieldExists(field: string): Promise<boolean> {
  const entry = await vaultService.peek(field);
  if (!entry || entry.deleted === true) {
    return false;
  }

  const verified = await verifyEntryIntegrity(entry, vaultAdapters);
  if (!verified.ok) {
    log.warn(
      { field, code: verified.error.code },
      'Vault field failed integrity verification — reporting as not sealed',
    );
    return false;
  }
  return true;
}

/**
 * Load a vault field and unseal it to plaintext.
 *
 * Dispatches on custodyScheme:
 *   'delegation-grant' (v2) — looks up an active vault_delegation_grants row,
 *     verifies the owner's signature, unwraps the per-field AES key using this
 *     node's X25519 private key, and decrypts.
 *   'node-sealed' / absent (v1) — uses the node's derived AES seal key directly
 *     (existing behaviour, unchanged).
 *
 * Returns undefined if the field does not exist or has been deleted.
 * Throws VaultDelegationError when a delegation grant is required but absent/expired.
 * Throws VaultIntegrityError on any integrity or isolation violation.
 * No plaintext is logged at any point.
 */
export async function loadAndUnseal(field: string): Promise<string | undefined> {
  if (isPrivateCustodyField(field)) throw new Error('Group keys require an in-process purpose grant');
  const entry = await vaultService.get(field);
  if (!entry) {
    return undefined;
  }

  if (entry.custodyScheme === 'delegation-grant') {
    const identity = getNodeSigningIdentity();
    const grant = await fetchActiveGrant(field, identity.senderDid);
    if (!grant) {
      throw new VaultDelegationError(
        `vault loadAndUnseal: no active delegation grant for field '${field}' — node ${identity.senderDid}`,
        { field, nodeDid: identity.senderDid },
      );
    }
    return _applyDelegationGrant(entry, grant, getNodeXPrivateKey(), resolveGrantVerifier(entry, grant));
  }

  // v1 node-sealed path — unchanged.
  const identity = getNodeSigningIdentity();
  if (entry.senderDid !== identity.senderDid) {
    throw new VaultIntegrityError(
      IntegrityErrorCode.DID_KEY_BINDING_INVALID,
      `vault loadAndUnseal: entry for '${field}' belongs to a different node identity — cross-node read rejected`,
      { entryField: field, details: { entrySenderDid: entry.senderDid, nodeDid: identity.senderDid } }
    );
  }

  await assertEntryIntegrity(entry, vaultAdapters);
  const sealKey = getSealKey();
  return unsealSecret(entry, sealKey);
}

// ── Static-secret vault primitives (#1439) ───────────────────────────────────

/**
 * Seal a plaintext secret as a v2 delegation-grant entry and store it,
 * minting a grant where `subject = principalDid` and `grantedTo = granteeDid`
 * (Option-B custody — principal owns the key, app DID is the grantee).
 *
 * This is the generic lower-level primitive behind the static-secret connector
 * factory. Callers are responsible for choosing the vault field name (typically
 * `${secretPrefix}:${principalDid}`).
 *
 * ## Tier 0 (default): the node acts as its own owner agent.
 * A random per-field AES-256-GCM key is generated, the plaintext is encrypted,
 * and the field key is ECDH-wrapped to the node's X25519 pubkey using the owner's
 * X25519 private key. The grant is signed by the node's Ed25519 signing identity
 * and is active immediately. Returns `{ entry, grantId, requestId: null }`.
 *
 * ## Tier 1 (VAULT_OWNER_X_PUB + VAULT_OWNER_ED_PUB set): external owner agent.
 * The node cannot mint the grant — `ownerXPriv` is not on this machine. It seals
 * the entry, writes the owner envelope, and queues a `vault_grant_requests` row
 * carrying the custody pair, then emits `vault.grant.requested`. The field is
 * readable only once the owner agent answers, so callers must treat
 * `grantId: null` as "sealed, awaiting owner approval" rather than as failure —
 * see {@link vaultFieldStatusForGrantee}. Returns `{ entry, grantId: null, requestId }`.
 *
 * In BOTH tiers the field key is wrapped to the **node's** X25519 key, never to
 * anything derived from `granteeDid`. `grantedTo` authorizes; the node decrypts on
 * the grantee's behalf at call time (see {@link loadAndUnsealByGrantee}).
 *
 * Supersedes any existing active grant for the (principalDid, granteeDid, field)
 * tuple before inserting the new row (rotation semantics).
 *
 * ## `tx`: atomic re-seal (#2451)
 * With a caller-supplied transaction every DB write (owner envelope, supersede,
 * the new grant) runs on it, and the vault ENTRY is NOT persisted here. The entry
 * is a file write that no rollback can undo, so the caller must persist it with
 * `vaultService.set(entry)` as the LAST step inside the same transaction: any
 * earlier failure then rolls the database back and leaves the old entry
 * untouched, instead of a new entry that no active grant can open. Tier 0 only.
 *
 * No plaintext is logged at any point.
 */
export async function sealAndGrantStaticSecret(
  field: string,
  plaintext: string,
  options: {
    principalDid: string;
    granteeDid: string;
    expiresAt?: Date | null;
    /**
     * Free-form label naming what the grantee intends to use the secret
     * for (#2231/#2242) — carried onto the Tier 0 self-granted row only;
     * unused for pre-existing callers that don't pass it.
     */
    purpose?: string | null;
    /**
     * Single-use grant (#2231/#2242): the agent-fetch route consumes it on
     * first successful read. Defaults to false, matching every pre-existing
     * caller of this function exactly.
     */
    oneTime?: boolean;
    /** Run on this transaction and leave persisting the entry to the caller — see `tx` above (#2451). */
    tx?: DbExecutor;
  },
): Promise<{ entry: VaultEntry; grantId: string | null; requestId: string | null }> {
  const { principalDid, granteeDid, expiresAt = null, purpose = null, oneTime = false, tx } = options;
  if (tx && isVaultTier1()) {
    throw new Error('sealAndGrantStaticSecret: a transactional seal is Tier 0 only — Tier 1 grants are issued by the owner agent');
  }
  const executor = tx ?? db;
  const identity = getNodeSigningIdentity();
  const fieldKey = randomBytes(32);

  const blob = sealSecret(plaintext, fieldKey);
  const cid = await computeVaultCid(blob);
  const keyId = deriveKeyId(identity.senderPubkey);
  const timestamp = new Date().toISOString();

  const previousCid = await resolvePreviousCid(field);

  const payload = {
    version: VAULT_ENTRY_VERSION_V2 as typeof VAULT_ENTRY_VERSION_V2,
    field,
    cid,
    encrypted: blob.encrypted,
    nonce: blob.nonce,
    senderDid: identity.senderDid,
    senderPubkey: identity.senderPubkey,
    keyId,
    timestamp,
    custodyScheme: 'delegation-grant' as const,
    ...(previousCid === undefined ? {} : { previousCid }),
  };

  const signature = signVaultPayload(payload, identity.privateKeyHex);
  const entry: VaultEntry = { ...payload, signature };

  await assertEntryIntegrity(entry, vaultAdapters);
  if (!tx) {
    await vaultService.set(entry);
  }

  const nodeXPub = getNodeXPublicKey();

  // ── Tier 1: hand the field key to the external owner agent ─────────────────
  if (isVaultTier1()) {
    const ownerXPub = getExternalOwnerXPublicKey();

    // Durable owner copy first: it is what a later renewal or port is issued
    // from, and it must exist before anything can be superseded and erased.
    await writeOwnerEnvelope({ field, keyId, fieldKey, ownerXPub });

    // Deliberately NOT superseding the prior grant here. In Tier 1 the
    // replacement does not exist yet, so revoking the working grant now would
    // black out the field for the entire round-trip to the owner agent. The
    // grant endpoint supersedes at the moment it installs the new one.
    const wrappedForOwner = wrapFieldKey(fieldKey, ownerXPub, getNodeXPrivateKey());
    const requestId = randomUUID();

    await db.insert(vaultGrantRequests).values({
      id: generateId('vgr'),
      field,
      keyId,
      requestId,
      nodeXPub,
      ownerXPub,
      wrappedFieldKey: wrappedForOwner.encryptedKey,
      wrappedFieldKeyNonce: wrappedForOwner.nonce,
      status: 'pending',
      expiresAt,
      // The custody pair the owner must sign (#1603). Without these the owner
      // agent would default to a node self-grant, which the grantee could never
      // use.
      subject: principalDid,
      grantedTo: granteeDid,
    });

    publish('vault.grant.requested', {
      issuer: identity.senderDid,
      subject: principalDid,
      scope: 'vault',
      payload: {
        field,
        nodeXPub,
        nodeDid: identity.senderDid,
        keyId,
        requestId,
        wrappedFieldKey: wrappedForOwner.encryptedKey,
        wrappedFieldKeyNonce: wrappedForOwner.nonce,
        ownerXPub,
        expiresAt: expiresAt?.toISOString() ?? null,
        grantSubject: principalDid,
        grantedTo: granteeDid,
        context_id: requestId,
        context_type: 'vault',
      },
    }).catch((err: unknown) => {
      log.error(
        { err: String(err), field, requestId },
        'Bus publish error for vault.grant.requested',
      );
    });

    log.info(
      { field, requestId, granteeDid },
      'Vault Tier 1: static-secret grant request created, waiting for owner agent',
    );
    return { entry, grantId: null, requestId };
  }

  // ── Tier 0: the node is its own owner agent ────────────────────────────────

  // Durable owner copy before anything is superseded, so the erase below can never
  // remove the last recoverable copy of the current field key.
  await writeOwnerEnvelope({ field, keyId, fieldKey, ownerXPub: getOwnerXPublicKey() }, executor);

  // Supersede any existing active grant for this (principalDid, granteeDid, field) tuple.
  await supersedeActiveGrant({ subject: principalDid, grantedTo: granteeDid, field }, executor);

  // Wrap the field key to the node's X25519 pubkey using the owner X25519 private key.
  const wrapped = wrapFieldKey(fieldKey, nodeXPub, getOwnerXPrivateKey());

  const grantRaw = {
    subject: principalDid,
    grantedTo: granteeDid,
    field,
    ownerXPub: getOwnerXPublicKey(),
    wrappedKey: wrapped.encryptedKey,
    wrappedNonce: wrapped.nonce,
    keyId,
    expiresAt,
  };

  const ownerSignature = authCrypto.signSync(
    canonicalizeGrantPayload(grantRaw),
    identity.privateKeyHex,
  );

  const grantId = generateId('vdg');
  await insertActiveGrant({
    id: grantId,
    ...grantRaw,
    ownerSignature,
    status: 'active',
    // The key material is wrapped to the node, which unseals on the grantee's
    // behalf, so the ECDH counterparty is the node pubkey. The signature is the
    // node's own (Tier 0 only — this path throws under Tier 1).
    recipientXPub: nodeXPub,
    ownerEdPub: identity.senderPubkey,
    // #2231/#2242 — agent-facing bookkeeping, not cryptographically signed scope.
    purpose,
    oneTime,
  }, executor);

  return { entry, grantId, requestId: null };
}

/**
 * Load a delegation-grant sealed vault entry and unseal it, resolving the
 * active grant by granteeDid rather than nodeDid.
 *
 * Used by the static-secret framework (#1439): the app DID (granteeDid) acts
 * as the grantee and the engine unseals on its behalf.
 *
 * Returns undefined when:
 *   - The vault field does not exist or has been deleted.
 *   - No active, non-expired delegation grant exists for (field, granteeDid).
 *
 * Throws VaultDelegationError when the grant's owner signature is invalid.
 * Throws VaultIntegrityError on any integrity or isolation violation.
 * No plaintext is logged at any point.
 */
export async function loadAndUnsealByGrantee(
  field: string,
  granteeDid: string,
): Promise<string | undefined> {
  if (isPrivateCustodyField(field)) throw new Error('Group keys require an in-process purpose grant');
  const entry = await vaultService.get(field);
  if (!entry || entry.deleted) {
    return undefined;
  }

  const grant = await fetchActiveGrant(field, granteeDid);
  if (!grant) {
    return undefined;
  }

  return _applyDelegationGrant(entry, grant, getNodeXPrivateKey(), resolveGrantVerifier(entry, grant));
}

/**
 * Revoke the active delegation grant for (field, granteeDid).
 *
 * Sets status = 'revoked' and revokedAt = now on the active row.
 * Returns true when a grant was deactivated; false when no active grant existed.
 *
 * Does NOT delete the vault entry — the sealed ciphertext remains, but future
 * calls to loadAndUnsealByGrantee will return undefined (fail-closed).
 *
 * Pass a transaction as `executor` to make the revoke part of a larger atomic
 * change (`revokeInternalSecret`, #2582); the default is the shared pool, so
 * every existing caller behaves exactly as before.
 */
export async function revokeStaticSecretGrant(
  field: string,
  granteeDid: string,
  executor: DbExecutor = db,
): Promise<boolean> {
  const updated = await executor
    .update(vaultDelegationGrants)
    .set({ status: 'revoked', revokedAt: new Date() })
    .where(
      and(
        eq(vaultDelegationGrants.grantedTo, granteeDid),
        eq(vaultDelegationGrants.field, field),
        eq(vaultDelegationGrants.status, 'active'),
      ),
    )
    .returning({
      id: vaultDelegationGrants.id,
      field: vaultDelegationGrants.field,
      keyId: vaultDelegationGrants.keyId,
    });

  // Status alone would leave the wrapped key readable to anyone with nodeXPriv and
  // database access, so revocation would not actually withdraw anything.
  await eraseGrantKeyMaterial(updated, executor);

  return updated.length > 0;
}

/**
 * Revoke every ACTIVE `vault_delegation_grants` row for one connector's sealed
 * API-key field, for one owner DID, and erase their wrapped key material (#1720).
 *
 * Token-paste connectors (Gemini, Anthropic, GCP — see
 * `createConnectorTokenPaste`) seal their credential as a v2 delegation-grant
 * entry (`sealAndStoreV2`) under `${connectorId}-api-key:${ownerDid}`, self-granted
 * to the node rather than to a connector app DID. `revokeStaticSecretGrant` cannot
 * reach these: it matches on `(field, grantedTo)` and the connector app DID is
 * never the grantee here. This instead matches purely on `field`, which is
 * sufficient because the field name alone already encodes both the connector and
 * the owner DID.
 *
 * The field is matched with a LIKE pattern — `${connectorId}-%-key:${ownerDid}` —
 * rather than an exact name so a disconnect also catches sibling key-shaped
 * fields for the same connector + owner (e.g. a future secondary key) without
 * the caller having to enumerate every one.
 *
 * Does NOT tombstone the underlying vault entry — mirrors the static-secret
 * revoke's semantics of killing access without deleting the recoverable secret.
 *
 * Returns the number of grants revoked.
 */
export function revokeVaultDelegationGrantsForConnector(
  connectorId: string,
  ownerDid: string,
  options?: { attest: boolean },
): Promise<number> {
  const fieldPattern = `${connectorId}-%-key:${ownerDid}`;
  async function revoke(executor: DbExecutor): Promise<number> {
    const updated = await executor
      .update(vaultDelegationGrants)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(
        and(
          like(vaultDelegationGrants.field, fieldPattern),
          eq(vaultDelegationGrants.status, 'active'),
        ),
      )
      .returning({
        id: vaultDelegationGrants.id,
        field: vaultDelegationGrants.field,
        keyId: vaultDelegationGrants.keyId,
      });

    if (options?.attest && updated.length > 0) {
      const { prepareMechanicalAttestation } = await import('@/src/lib/auth/emit-mechanical-attestation');
      await executor.insert(attestations).values(await prepareMechanicalAttestation({
        subjectDid: ownerDid,
        type: 'delegation.grant.revoked',
        contextId: `${connectorId}:${ownerDid}`,
        contextType: 'vault.delegation',
        payload: { connectorId, ownerDid, grants: updated.map(({ id, field, keyId }) => ({ id, field, keyId })) },
      }));
    }
    await eraseGrantKeyMaterial(updated, executor);

    return updated.length;
  }
  return options?.attest ? db.transaction(revoke) : revoke(db);
}

// ── Renewal (#1535) ──────────────────────────────────────────────────────

/**
 * The node's configured grant lifetime in days, or null when grants do not expire.
 *
 * The single parse of `VAULT_GRANT_TTL_DAYS`. {@link defaultGrantExpiry} turns it
 * into a concrete date at seal time; `GET /api/vault/grants/renewable` advertises
 * the raw number to the owner agent (#1558) so a renewed grant carries the same
 * lifetime the node would have applied itself. Policy the owner agent has to
 * configure separately drifts from the node's — one parse behind both readers is
 * what keeps them honest.
 *
 * An unusable value is ignored rather than fatal, for the same reason it is at
 * seal time: failing open (no expiry) beats turning a typo into a lockout.
 */
export function defaultGrantTtlDays(): number | null {
  const raw = process.env.VAULT_GRANT_TTL_DAYS;
  if (!raw) {
    return null;
  }

  const days = Number(raw);
  if (!Number.isFinite(days) || days <= 0) {
    log.warn(
      { value: raw },
      'Vault: ignoring invalid VAULT_GRANT_TTL_DAYS — grants will not expire',
    );
    return null;
  }

  return days;
}

/**
 * Default lifetime applied to a grant when the caller does not specify one.
 *
 * Read from `VAULT_GRANT_TTL_DAYS`; **unset means grants do not expire**, which is
 * the current default on purpose.
 *
 * Expiry now destroys key material, so an expired grant locks the node out of the
 * field until someone re-issues. Until the owner agent renews automatically
 * (#1536), switching this on would mean every v2 secret becomes unreadable one TTL
 * after it is written, with nothing to recover it. Turn it on once renewal runs.
 */
export function defaultGrantExpiry(now: Date = new Date()): Date | null {
  const days = defaultGrantTtlDays();
  if (days === null) {
    return null;
  }

  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * The Ed25519 key that a NEWLY issued grant's `ownerSignature` must verify
 * against — the external owner in Tier 1, this node in Tier 0.
 *
 * {@link resolveGrantVerifier} answers the same question for a grant that already
 * exists (and may carry a pin). This answers it for one being created, which is
 * what the grant endpoint needs before it has a row to consult.
 */
export function expectedGrantVerifier(entry: VaultEntry): string {
  return isVaultTier1() ? getExternalOwnerEdPublicKey() : entry.senderPubkey;
}

/** The owner envelope for (field, keyId), or undefined when none exists. */
export async function getOwnerEnvelope(
  field: string,
  keyId: string,
): Promise<VaultOwnerEnvelope | undefined> {
  const rows = await db
    .select()
    .from(vaultOwnerEnvelopes)
    .where(and(eq(vaultOwnerEnvelopes.field, field), eq(vaultOwnerEnvelopes.keyId, keyId)))
    .limit(1);
  return rows[0];
}

export interface RenewableGrant {
  field: string;
  keyId: string;
  /** 'missing' when no active grant exists at all; 'expiring' when one lapses soon. */
  reason: 'missing' | 'expiring';
  expiresAt: string | null;
  /** Envelope material — the owner opens this with ownerXPriv to recover the field key. */
  ownerXPub: string;
  senderXPub: string;
  wrappedKey: string;
  wrappedNonce: string;
  /**
   * Who the renewed grant must be issued to (#1603).
   *
   * The node's own DID for a self-grant, or a connector app DID for a
   * static-secret credential. Before this field existed the owner agent assumed
   * the node, so a static-secret grant would silently be renewed to the wrong
   * grantee — installing a grant nothing reads while the real one stays lapsed.
   */
  grantedTo: string;
}

/**
 * List the fields whose delegation grant needs issuing or re-issuing, together
 * with the envelope the owner needs to mint a replacement.
 *
 * Envelopes are the enumeration source rather than the vault file: one exists for
 * every v2 entry, and reading them avoids asserting integrity over every entry
 * just to build a worklist.
 *
 * Returning the envelope is safe. It is the field key wrapped to `ownerXPub`, so
 * only the holder of `ownerXPriv` can open it — the same reasoning that lets
 * `GET /api/vault/grants/pending` return `wrappedFieldKey`.
 *
 * ## Grantees (#1603)
 * A field is no longer necessarily granted to the node. The worklist is therefore
 * built per (field, grantee): the node itself, plus any other grantee that has
 * ever held a grant on that field — which is how a static-secret credential
 * (#1439) granted to a connector app DID becomes renewable at all. Scanning only
 * for `grantedTo = nodeDid` reported those fields as permanently fine while their
 * real grant lapsed, turning expiry into a silent lockout.
 */
export async function listRenewableGrants(options: {
  nodeDid: string;
  /** Treat a grant as needing renewal this far ahead of its expiry. */
  withinMs?: number;
  now?: Date;
}): Promise<RenewableGrant[]> {
  const now = options.now ?? new Date();
  const horizon = new Date(now.getTime() + (options.withinMs ?? 0));

  const envelopes = (await db.select().from(vaultOwnerEnvelopes))
    .filter(envelope => !isSshCaField(envelope.field) && !isBankDetailsField(envelope.field)
      && !isExternalMcpField(envelope.field) && !isConnectorField(envelope.field));

  // Each envelope's grant lookups are independent reads: scan a few envelopes at a
  // time, then flatten in envelope order so the worklist order is unchanged.
  const perEnvelope = await mapWithConcurrency(envelopes, RENEWABLE_SCAN_CONCURRENCY, async (envelope) => {
    const renewable: RenewableGrant[] = [];

    // Every grantee this field has been granted to, in any state. A revoked or
    // superseded row still names a grantee whose access is meant to be renewable;
    // the node is always included so a never-granted field is still reported.
    const granteeRows = await db
      .selectDistinct({ grantedTo: vaultDelegationGrants.grantedTo })
      .from(vaultDelegationGrants)
      .where(eq(vaultDelegationGrants.field, envelope.field));

    const grantees = new Set<string>([options.nodeDid]);
    for (const row of granteeRows) {
      grantees.add(row.grantedTo);
    }

    // Sequential within one envelope: a handful of grantees, reported in grantee order.
    await forEachSequential(grantees, async (grantedTo) => {
      const rows = await db
        .select({
          expiresAt: vaultDelegationGrants.expiresAt,
        })
        .from(vaultDelegationGrants)
        .where(
          and(
            eq(vaultDelegationGrants.grantedTo, grantedTo),
            eq(vaultDelegationGrants.field, envelope.field),
            eq(vaultDelegationGrants.keyId, envelope.keyId),
            eq(vaultDelegationGrants.status, 'active'),
          ),
        )
        .limit(1);

      const active = rows[0];
      const common = {
        field: envelope.field,
        keyId: envelope.keyId,
        ownerXPub: envelope.ownerXPub,
        senderXPub: envelope.senderXPub,
        wrappedKey: envelope.wrappedKey,
        wrappedNonce: envelope.wrappedNonce,
        grantedTo,
      };

      if (!active) {
        // Revoked, expired-and-swept, or never granted. Either way the grantee
        // cannot read this field until the owner issues a grant.
        renewable.push({ ...common, reason: 'missing', expiresAt: null });
        return;
      }

      if (active.expiresAt !== null && active.expiresAt <= horizon) {
        renewable.push({
          ...common,
          reason: 'expiring',
          expiresAt: active.expiresAt.toISOString(),
        });
      }
    });

    return renewable;
  });

  return perEnvelope.flat();
}

// ── Delegation helpers ───────────────────────────────────────────────────

/**
 * Decide which Ed25519 public key a grant's `ownerSignature` must verify against.
 *
 * Grants written from #1521 onward pin their expected verifier in `ownerEdPub`.
 * That pin is what stops Tier 1 being a one-way door: the verifier previously came
 * from a process-wide flag, so unsetting the Tier 1 env made every Tier-1-sealed
 * entry fail verification, and Tier-0 and Tier-1 grants could not coexist.
 *
 * A pin is only honoured when it matches a key we already trust — the node's own
 * key (self-grant) or the configured external owner key. Otherwise a tampered row
 * could nominate an attacker-controlled verifier and self-authorise.
 *
 * Rows predating the column fall back to the original process-wide rule.
 */
function resolveGrantVerifier(
  entry: VaultEntry,
  grant: Pick<VaultDelegationGrant, 'ownerEdPub' | 'field'>,
): string {
  const legacyVerifier = isVaultTier1() ? getExternalOwnerEdPublicKey() : entry.senderPubkey;

  const pinned = grant.ownerEdPub;
  if (!pinned) {
    return legacyVerifier;
  }

  const trusted = new Set<string>([entry.senderPubkey]);
  if (isVaultTier1()) {
    trusted.add(getExternalOwnerEdPublicKey());
  }

  if (!trusted.has(pinned)) {
    throw new VaultDelegationError(
      `vault: grant for field '${grant.field}' pins an untrusted owner key — refusing to verify against it`,
      { field: grant.field, nodeDid: entry.senderDid },
    );
  }

  return pinned;
}

/**
 * Fetch the most-recently-created active delegation grant for (field, nodeDid).
 * Returns null if no active, non-expired grant exists.
 */
async function fetchActiveGrant(
  field: string,
  nodeDid: string,
): Promise<VaultDelegationGrant | null> {
  const { activeVaultGrantWhere } = await import('./active-grant-policy');
  const rows = await db
    .select()
    .from(vaultDelegationGrants)
    .where(
      activeVaultGrantWhere(field, nodeDid),
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * List every ACTIVE `vault_delegation_grants` row for `field`, newest first.
 *
 * A field's mint-time grant (`vault_minted_keys.grantId`) is no longer
 * necessarily its only current consumer: `grantExistingMintedKey` (#2247)
 * can issue an ADDITIONAL active grant to a second (or third, ...) consumer
 * for the SAME field, without ever touching that `grantId` column — it only
 * ever points at the ORIGINAL grant. Any "who currently holds this field"
 * read surface needs this subject-scoped (well, field-scoped) query instead
 * of following a single `grantId`, or it silently drops every consumer
 * after the first (#2298). `listVaultKeyCards()` (the vault key cards read
 * model) and `listGrantsForOperator` (the Grants lane, via that same read
 * model) both reuse this.
 *
 * Deliberately filters to `status = 'active'` only: a revoked or superseded
 * row is not a current consumer. Callers that also want the historical
 * mint-time grant regardless of its status already have their own
 * `grantId`-keyed lookup for that (see `listVaultKeyCards`'s `grantById`).
 */
export function listActiveGrantsForField(
  field: string,
  executor: DbExecutor = db,
): Promise<VaultDelegationGrant[]> {
  return Promise.resolve(
    executor
      .select()
      .from(vaultDelegationGrants)
      .where(and(eq(vaultDelegationGrants.field, field), eq(vaultDelegationGrants.status, 'active')))
      .orderBy(desc(vaultDelegationGrants.createdAt)),
  );
}

/**
 * Canonical form of a delegation grant's signable fields.
 *
 * Keys are sorted alphabetically and serialised as JSON so the canonical string
 * is deterministic regardless of insertion order. The grant-creation path must
 * use the same function when producing ownerSignature.
 */
export function canonicalizeGrantPayload(grant: {
  subject: string;
  grantedTo: string;
  field: string;
  ownerXPub: string;
  wrappedKey: string;
  wrappedNonce: string;
  keyId: string;
  expiresAt: Date | null;
  sshScope?: VaultDelegationGrant['sshScope'];
}): string {
  return JSON.stringify({
    expiresAt: grant.expiresAt?.toISOString() ?? null,
    field: grant.field,
    grantedTo: grant.grantedTo,
    keyId: grant.keyId,
    ownerXPub: grant.ownerXPub,
    subject: grant.subject,
    ...(grant.sshScope ? { sshScope: {
      caId: grant.sshScope.caId, principals: grant.sshScope.principals,
      forceCommand: grant.sshScope.forceCommand, allowedHosts: grant.sshScope.allowedHosts,
      ...(grant.sshScope.github ? { github: {
        repository: grant.sshScope.github.repository, repositoryId: grant.sshScope.github.repositoryId,
        repositoryOwnerId: grant.sshScope.github.repositoryOwnerId, environment: grant.sshScope.github.environment,
        ...(grant.sshScope.github.allowedRefs === undefined ? {} : { allowedRefs: grant.sshScope.github.allowedRefs }),
      } } : {}),
    } } : {}),
    wrappedKey: grant.wrappedKey,
    wrappedNonce: grant.wrappedNonce,
  });
}

/**
 * Apply a delegation grant to a vault entry and return plaintext.
 *
 * Exported as a named internal function (_prefix) so tests can exercise the
 * full crypto path without requiring a live database.
 *
 * Steps:
 *   1. Verify the owner's Ed25519 signature over the canonical grant payload,
 *      using the explicitly-supplied ownerEdPub:
 *        Tier 0 — entry.senderPubkey (node is the owner; both keys are the same)
 *        Tier 1 — VAULT_OWNER_ED_PUB (external owner's key ≠ entry.senderPubkey)
 *      canonicalizeGrantPayload covers wrappedKey, wrappedNonce, and keyId, so a
 *      valid signature cryptographically binds the wrapped key to the intended grant.
 *   1b. Verify grant.keyId matches entry.keyId (defense-in-depth: prevents a valid
 *      grant for one key rotation being misapplied to a different entry).
 *   2. Assert full vault entry integrity (CID, keyId, DID-binding, signature).
 *   3. Unwrap the per-field AES key from the grant using nodeXPriv.
 *   4. AES-256-GCM decrypt the entry ciphertext with the recovered field key.
 *
 * Throws VaultDelegationError if the grant signature is invalid or keyId mismatch.
 * Throws VaultIntegrityError if the vault entry fails integrity checks.
 */
export async function _applyDelegationGrant(
  entry: VaultEntry,
  grant: Pick<VaultDelegationGrant,
    'subject' | 'grantedTo' | 'field' | 'ownerXPub' |
    'wrappedKey' | 'wrappedNonce' | 'keyId' | 'ownerSignature' | 'expiresAt'
  > & { sshScope?: VaultDelegationGrant['sshScope'] },
  nodeXPriv: string,
  ownerEdPub: string,
): Promise<string> {
  // 1. Verify owner signature over the canonical grant payload.
  //    ownerEdPub is provided by the caller — in Tier 0 it equals entry.senderPubkey
  //    (owner == node), in Tier 1 it is VAULT_OWNER_ED_PUB (external owner's key).
  const canonical = canonicalizeGrantPayload(grant);
  const sigValid = verifySync(grant.ownerSignature, canonical, ownerEdPub);
  if (!sigValid) {
    throw new VaultDelegationError(
      `vault _applyDelegationGrant: owner signature on grant for field '${grant.field}' is invalid`,
      { field: grant.field, nodeDid: grant.grantedTo },
    );
  }

  // 1b. Guard against a valid-signed grant being applied to the wrong vault entry.
  //     The grant's keyId is covered by the owner signature above, so this check
  //     ensures the grant was specifically issued for this entry's key rotation.
  if (grant.keyId !== entry.keyId) {
    throw new VaultDelegationError(
      `vault _applyDelegationGrant: grant keyId '${grant.keyId}' does not match entry keyId '${entry.keyId}' for field '${grant.field}'`,
      { field: grant.field, nodeDid: grant.grantedTo },
    );
  }

  // 2. Assert vault entry integrity (CID, keyId, DID-binding, entry signature).
  await assertEntryIntegrity(entry, vaultAdapters);

  // 3. Unwrap the per-field AES key.
  const wrapped: DelegationWrappedKey = {
    encryptedKey: grant.wrappedKey,
    nonce: grant.wrappedNonce,
  };
  const fieldKey = unwrapFieldKey(wrapped, grant.ownerXPub, nodeXPriv);

  // 4. Decrypt the ciphertext.
  return unsealSecret(entry, fieldKey);
}

// ── Agent-facing grant fetch (#2231) ────────────────────────────────────────
//
// Remote human -> agent credential handoff: an owner seals a secret and
// issues a delegation grant naming an arbitrary agent DID as `grantedTo`
// (POST /api/vault/delegation/grant, Tier 1 external-owner flow). The
// functions below are what let that agent — authenticated as itself, never
// as this node's admin — fetch the sealed value for a grant it holds, and
// enumerate its own grants by `purpose` without ever seeing wrapped key
// material.

export type GrantFetchOutcome =
  | { status: 'ok'; value: string; grant: VaultDelegationGrant }
  | { status: 'not_found' | 'not_grantee' | 'inactive' | 'expired' | 'consumed' };
/** Metadata-only lookup: never unwraps, decrypts, or consumes a grant. */
export async function getGrantById(grantId: string): Promise<VaultDelegationGrant | undefined> {
  const rows = await db.select().from(vaultDelegationGrants)
    .where(eq(vaultDelegationGrants.id, grantId)).limit(1);
  return rows[0];
}

/**
 * Resolve, validate, and (on success) decrypt the sealed value behind one
 * specific `vault_delegation_grants` row, for the agent DID it was granted
 * to.
 *
 * Unlike {@link loadAndUnsealByGrantee} (which resolves whatever grant is
 * CURRENTLY active for a field), this looks up one grant BY ID — the route's
 * caller presents a specific grantId, and the outcome must reflect that
 * exact row's state (e.g. "this one was already consumed"), not whatever
 * else might currently be active for the same field.
 *
 * `oneTime` grants are claimed atomically (`consumedAt` set with a
 * `WHERE consumed_at IS NULL` guard) BEFORE decryption, so two concurrent
 * fetches of the same one-time grant can never both succeed.
 *
 * Never throws for an ordinary authorization/lifecycle refusal — those are
 * `status` values on the returned outcome, precisely so the route layer can
 * audit every outcome uniformly. VaultDelegationError / VaultIntegrityError
 * can still propagate from decrypt-time integrity failures (tampered entry,
 * invalid owner signature); the caller should route those through
 * `toVaultErrorResponse`.
 */

function isDeploymentReadGrant(grant: Pick<VaultDelegationGrant, 'field' | 'purpose'>): boolean {
  return grant.purpose === 'infer-passthrough/github-deploy-read' || isDeploymentReadImportedKeyField(grant.field);
}

function fetchTimestamp(grant: VaultDelegationGrant, deploymentReadDelivery = false): Date {
  if (!deploymentReadDelivery) return new Date();
  return new Date(Math.max(Date.now(), (grant.lastFetchedAt?.getTime() ?? 0) + 1));
}

export async function fetchGrantSecret(params: {
  grantId: string;
  granteeDid: string;
  /** Trusted in-process credential use only; never forwarded from an HTTP body. */
  kernelCredentialUse?: boolean;
  /** Reserved host delivery path; never taken from a generic HTTP request. */
  deploymentReadDelivery?: boolean;
}): Promise<GrantFetchOutcome> {
  const rows = await db
    .select()
    .from(vaultDelegationGrants)
    .where(eq(vaultDelegationGrants.id, params.grantId))
    .limit(1);
  const grant = rows[0];
  if (!grant) {
    return { status: 'not_found' };
  }
  if (grant.grantedTo !== params.granteeDid) {
    // Deliberately distinct from 'not_found' only in the caller's log, never in
    // the HTTP response shape: confirming a grantId exists but belongs to
    // someone else would let a caller enumerate grantIds it cannot use.
    return { status: 'not_grantee' };
  }
  if (isDeploymentReadGrant(grant) && !params.deploymentReadDelivery) {
    return { status: 'not_grantee' };
  }
  if (isSshCaField(grant.field) || isAgentKeyField(grant.field) || isTailnetKeyField(grant.field) || (!params.kernelCredentialUse && (isExternalMcpField(grant.field) || isConnectorField(grant.field) || isBankDetailsField(grant.field) || isCloudflarePurpose(grant.purpose) || isCloudflareImportedKeyField(grant.field)))) {
    return { status: 'not_grantee' };
  }
  if (grant.status !== 'active') {
    return { status: 'inactive' };
  }
  if (grant.expiresAt !== null && grant.expiresAt.getTime() <= Date.now()) {
    return { status: 'expired' };
  }

  if (grant.oneTime) {
    if (grant.consumedAt !== null) {
      return { status: 'consumed' };
    }
    const claimed = await db
      .update(vaultDelegationGrants)
      .set({ consumedAt: new Date() })
      .where(and(eq(vaultDelegationGrants.id, grant.id), isNull(vaultDelegationGrants.consumedAt)))
      .returning({ id: vaultDelegationGrants.id });
    if (claimed.length === 0) {
      // Lost the race to a concurrent fetch of the same one-time grant.
      return { status: 'consumed' };
    }
  }

  const entry = await vaultService.get(grant.field);
  if (!entry || entry.deleted) {
    return { status: 'not_found' };
  }

  const value = await _applyDelegationGrant(
    entry,
    grant,
    getNodeXPrivateKey(),
    resolveGrantVerifier(entry, grant),
  );

  // #2235: record that this grant was actually fetched, synchronously and
  // only after decrypt has genuinely succeeded — see the migration 0149
  // docblock for why this is a column rather than an audit_log query. This
  // is the precondition ackGrant checks; it never gates the fetch outcome
  // itself, so a write failure here would only be visible as a later
  // 'not_fetched' ack refusal, not as a fetch error.
  const lastFetchedAt = fetchTimestamp(grant, params.deploymentReadDelivery);
  await db
    .update(vaultDelegationGrants)
    .set({ lastFetchedAt })
    .where(eq(vaultDelegationGrants.id, grant.id));

  return { status: 'ok', value, grant: { ...grant, lastFetchedAt } };
}

export interface GranteeGrantSummary {
  grantId: string;
  subject: string;
  field: string;
  purpose: string | null;
  oneTime: boolean;
  status: string;
  expiresAt: string | null;
  consumedAt: string | null;
  createdAt: string;
  ackOutcome: AckOutcome | null;
  ackedAt: string | null;
  ackEvidence: AckEvidence | null;
}

/**
 * List the grants issued to `granteeDid`, optionally narrowed to a single
 * `purpose`, WITHOUT any wrapped key material — the read surface for an
 * agent enumerating its own grants (#2231, #2235).
 */
export async function listGrantsForGrantee(params: {
  granteeDid: string;
  purpose?: string;
}): Promise<GranteeGrantSummary[]> {
  const rows = await db
    .select({
      id: vaultDelegationGrants.id,
      subject: vaultDelegationGrants.subject,
      field: vaultDelegationGrants.field,
      purpose: vaultDelegationGrants.purpose,
      oneTime: vaultDelegationGrants.oneTime,
      status: vaultDelegationGrants.status,
      expiresAt: vaultDelegationGrants.expiresAt,
      consumedAt: vaultDelegationGrants.consumedAt,
      createdAt: vaultDelegationGrants.createdAt,
      ackOutcome: vaultDelegationGrants.ackOutcome,
      ackedAt: vaultDelegationGrants.ackedAt,
      ackEvidence: vaultDelegationGrants.ackEvidence,
    })
    .from(vaultDelegationGrants)
    .where(
      params.purpose === undefined
        ? eq(vaultDelegationGrants.grantedTo, params.granteeDid)
        : and(
            eq(vaultDelegationGrants.grantedTo, params.granteeDid),
            eq(vaultDelegationGrants.purpose, params.purpose),
          ),
    )
    .orderBy(desc(vaultDelegationGrants.createdAt));

  return rows.map((row) => ({
    grantId: row.id,
    subject: row.subject,
    field: row.field,
    purpose: row.purpose,
    oneTime: row.oneTime,
    status: row.status,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    consumedAt: row.consumedAt ? row.consumedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    ackOutcome: (row.ackOutcome as AckOutcome | null) ?? null,
    ackedAt: row.ackedAt ? row.ackedAt.toISOString() : null,
    ackEvidence: row.ackEvidence ?? null,
  }));
}

// ── Agent ack (#2235) ───────────────────────────────────────────────────────
//
// Companion to fetchGrantSecret above: once an agent has fetched a grant's
// secret and acted on it (or tried to and failed), it signs what happened —
// never the secret itself — via POST /api/vault/delegation/grants/{id}/ack.

export type AckOutcome = 'used' | 'failed' | 'discarded';

/** Evidence + free-text note the grantee attaches to an ack. Never the secret value. */
export interface AckEvidence {
  kind?: string;
  ref?: string;
  note?: string;
}

export type GrantAckOutcome =
  | { status: 'ok'; ackedAt: Date; ackOutcome: AckOutcome; ownerDid: string; purpose: string | null }
  | { status: 'not_found' | 'not_grantee' | 'not_fetched' }
  | { status: 'conflict'; ackedAt: Date; ackOutcome: AckOutcome };

/**
 * Idempotent-ok vs conflict for a grant row that already carries an ack.
 * Returns null when the row has not been acked yet. `ownerDid`/`purpose` are
 * threaded through so the route layer can build the `vault.delegation.acked`
 * audit payload without a second query — they never change once a grant is
 * issued, so re-reading them here would just be the same values again.
 */
function resolveExistingAck(
  grant: Pick<VaultDelegationGrant, 'ackedAt' | 'ackOutcome' | 'subject' | 'purpose'>,
  outcome: AckOutcome,
): GrantAckOutcome | null {
  if (grant.ackedAt === null || grant.ackOutcome === null) {
    return null;
  }
  const existingOutcome = grant.ackOutcome as AckOutcome;
  return existingOutcome === outcome
    ? { status: 'ok', ackedAt: grant.ackedAt, ackOutcome: existingOutcome, ownerDid: grant.subject, purpose: grant.purpose }
    : { status: 'conflict', ackedAt: grant.ackedAt, ackOutcome: existingOutcome };
}

/**
 * Record that `granteeDid` acted on the secret behind a grant it already
 * fetched (#2235).
 *
 * Preconditions, checked in order:
 *   - the grant must exist and be granted to this caller — `not_found` /
 *     `not_grantee` are deliberately indistinguishable in the route's HTTP
 *     response, same anti-enumeration posture as `fetchGrantSecret`.
 *   - the grant must actually have been fetched at least once
 *     (`lastFetchedAt !== null` — see the migration 0149 docblock for why
 *     this is a column rather than a `kernel.audit_log` query). Otherwise
 *     `not_fetched`.
 *
 * Idempotent per grant+outcome: acking again with the SAME outcome returns
 * the original `ackedAt` unchanged (`status: 'ok'`). Acking with a
 * DIFFERENT outcome than already recorded is a `conflict` — an ack is a
 * durable signed statement of what happened, not a mutable status field.
 *
 * The first ack is claimed atomically (`WHERE acked_at IS NULL` guard),
 * mirroring `fetchGrantSecret`'s one-time claim, so two concurrent first
 * acks for the same grant can never both "win" the write; the loser re-reads
 * the row and reports idempotent-ok or conflict against whichever won.
 */
function deploymentAckRefusal(grant: VaultDelegationGrant, params: {
  deploymentReadDelivery?: boolean; deploymentFetchedAt?: string;
}): GrantAckOutcome | null {
  if (!isDeploymentReadGrant(grant)) return null;
  if (!params.deploymentReadDelivery) return { status: 'not_grantee' };
  if (params.deploymentFetchedAt !== grant.lastFetchedAt?.toISOString()) return { status: 'not_fetched' };
  return null;
}

export async function ackGrant(params: {
  grantId: string;
  granteeDid: string;
  outcome: AckOutcome;
  evidence?: AckEvidence | null;
  deploymentReadDelivery?: boolean;
  deploymentFetchedAt?: string;
}): Promise<GrantAckOutcome> {
  const rows = await db
    .select()
    .from(vaultDelegationGrants)
    .where(eq(vaultDelegationGrants.id, params.grantId))
    .limit(1);
  const grant = rows[0];
  if (!grant) {
    return { status: 'not_found' };
  }
  if (grant.grantedTo !== params.granteeDid) {
    return { status: 'not_grantee' };
  }
  const deploymentRead = isDeploymentReadGrant(grant);
  const deploymentRefusal = deploymentAckRefusal(grant, params);
  if (deploymentRefusal) return deploymentRefusal;
  if (grant.lastFetchedAt === null) {
    return { status: 'not_fetched' };
  }

  const refreshedDelivery = deploymentRead && grant.ackedAt !== null && grant.ackedAt < grant.lastFetchedAt;
  const existing = refreshedDelivery ? null : resolveExistingAck(grant, params.outcome);
  if (existing) {
    return existing;
  }

  const claimed = await db
    .update(vaultDelegationGrants)
    .set({
      ackedAt: new Date(),
      ackOutcome: params.outcome,
      ackEvidence: params.evidence ?? null,
    })
    .where(and(
      eq(vaultDelegationGrants.id, grant.id),
      refreshedDelivery ? eq(vaultDelegationGrants.ackedAt, grant.ackedAt!) : isNull(vaultDelegationGrants.ackedAt),
      deploymentRead ? eq(vaultDelegationGrants.lastFetchedAt, grant.lastFetchedAt) : undefined,
    ))
    .returning({
      ackedAt: vaultDelegationGrants.ackedAt,
      ackOutcome: vaultDelegationGrants.ackOutcome,
    });

  if (claimed.length === 0) {
    // Lost the race to a concurrent first ack of the same grant — re-read to
    // report idempotent-ok or conflict against whatever won. subject/purpose
    // are immutable post-issuance, so the values already in `grant` still
    // apply to whichever ack won.
    const [after] = await db
      .select({ ackedAt: vaultDelegationGrants.ackedAt, ackOutcome: vaultDelegationGrants.ackOutcome, lastFetchedAt: vaultDelegationGrants.lastFetchedAt })
      .from(vaultDelegationGrants)
      .where(eq(vaultDelegationGrants.id, grant.id))
      .limit(1);
    if (!after) {
      return { status: 'not_found' };
    }
    if (deploymentRead && after.lastFetchedAt?.toISOString() !== params.deploymentFetchedAt) return { status: 'not_fetched' };
    return resolveExistingAck(
      { ...after, subject: grant.subject, purpose: grant.purpose },
      params.outcome,
    ) ?? { status: 'not_found' };
  }

  const [row] = claimed;
  return {
    status: 'ok',
    ackedAt: row.ackedAt as Date,
    ackOutcome: row.ackOutcome as AckOutcome,
    ownerDid: grant.subject,
    purpose: grant.purpose,
  };
}

// ── Batch v1→v2 custody migration (#1537) ───────────────────────────
// Trailing, deliberately isolated: migrate-custody.ts owns this export. Do not
// add other logic below this line — see the #1537 child-agent boundary notes.
export * from './migrate-custody';

// ── #1521 — field status (connector v2 custody adoption) ──────────────────────
// Trailing re-export only; see ./field-status.ts for the implementation.
export {
  vaultFieldStatus,
  vaultFieldStatusForGrantee,
  type VaultFieldStatus,
} from './field-status';

// ── #2242 — vault.mint (Ed25519 keypair born in-vault) ──────────────────────────────
export {
  mintedKeyField,
  mintKeypair,
  revokeMintedKey,
  emitMintedEvents,
  emitRevokedEvents,
  emitWithdrawnEvents,
  type MintKeypairParams,
  type MintKeypairResult,
  type RevokeMintedKeyOutcome,
} from './mint';

// ── #2245 — self-provisioned internal secrets ──────────────────────────
// Trailing re-export only; see ./internal-secret.ts for the implementation.
export {
  getInternalSecret,
  getOrGenerateInternalSecret,
  internalSecretField,
  _resetInternalSecretCacheForTests,
  type SecretGenerator,
} from './internal-secret';

// ── #2245 — shared (cross-service) internal secrets ─────────────────────
// Trailing re-export only; see ./shared-internal-secret.ts for the
// implementation (ATTESTATION_INTERNAL_API_KEY, the epic's second target).
export {
  grantInternalSecretTo,
  type GrantInternalSecretResult,
} from './shared-internal-secret';

// ── #2247 — vault key cards on /jin (grant to a NEW consumer for an
// already-minted key's field, without a re-seal) ───────────────────────────
// Trailing re-export only; see ./grant.ts for the implementation.
export {
  grantExistingMintedKey,
  emitGrantEvents,
  type GrantExistingMintedKeyParams,
  type GrantExistingMintedKeyResult,
} from './grant';

// ── #2247 — vault key cards read model (timeline + hand-provisioned filter) ──
// Trailing re-export only; see ./key-cards.ts for the implementation.
export {
  listVaultKeyCards,
  listHandProvisionedFields,
  getMintedKeyByDid,
  type VaultKeyCard,
  type VaultKeyGrantSummary,
  type VaultKeyTimelineEvent,
  type VaultKeyTimelineEventType,
  type HandProvisionedField,
} from './key-cards';

// ── #2247 — shared vault revoke-tier label (canvas + route summary copy) ─────
// Trailing re-export only; see ./revoke-tier.ts for the implementation.
export { revokeTierLabel, type VaultRevokeTier } from './revoke-tier';

// ── #2247 — vault proposal authorization reference (the signing-roles ruling:
// agent wish, operator countersign, node witness+executor) ───────────────────
// Trailing re-export only; see ./authorization.ts for the implementation.
export { resolveVaultAuthorization, type VaultAuthorization } from './authorization';
