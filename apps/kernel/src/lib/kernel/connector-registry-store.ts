/**
 * Connector registry store (#1924, Phase 1 of #1922).
 *
 * Read/write surface for `kernel.connectors` — the consolidated per-DID
 * connector registry created by `migrations/0114_connectors_registry.sql`.
 *
 * ## What this is, and is not
 * The three generic connector grant gates read registry scopes (#3653).
 * Legacy link projections remain for other consumers until #1929:
 *   - `kernel.vault_delegation_grants` + the vault stay authoritative for
 *     custody. This module stores the vault FIELD NAME only — a reference, not
 *     a credential. No ciphertext, no wrapped key, no plaintext is written or
 *     returned here, and nothing in this module can unseal anything.
 *
 * ## Fail-open, deliberately
 * Credential-reference writes are wrapped and logged rather than thrown.
 * A failed reference write must never turn a successful key seal into a 500,
 * or a disconnect into a credential the owner believes is revoked but is not.
 * The authoritative rows (`channel_links`, `vault_delegation_grants`) are
 * written by the caller either way, and the next connect/disconnect/publish
 * re-converges this table. Scope writes propagate errors: the grant gates
 * must not be told that a scope withdrawal succeeded when authority is stale.
 *
 * IMPORTANT: this module is server-only (DB access). `connector-registry.ts`
 * — the static catalogue it reads connector identity from — is client-safe and
 * stays that way; the dependency runs in this direction only.
 */
import { and, eq, ne, or } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { createLogger } from '@imajin/logger';
import { db, connectors, type ConnectorRow } from '@/src/db';
import { getConnector } from './connector-registry';
import { connectionSlot } from './connection-slots';
import { currentConnectionSlot } from './connector-connection-context';
import { isHeldBy, type ConnectionPurpose } from './connection-holding';

const log = createLogger('kernel');

/**
 * Deterministic row id, matching the expression the 0114 backfill uses.
 *
 * Deterministic rather than random so the backfill and the application cannot
 * write two rows for the same installation: both land on the same primary key
 * and the unique `(owner_did, provider, purpose, slot)` index, whichever runs first.
 * Inference keeps historical digests; billing purpose and non-primary slots are distinct.
 * Explicit replacement after removal adds a fresh generation; existing IDs never change.
 */
export function connectorRegistryId(ownerDid: string, provider: string, slot?: string, purpose: ConnectionPurpose = 'inference', generation?: string): string {
  const selected = connectionSlot(slot ?? currentConnectionSlot(provider, ownerDid));
  const suffix = selected === 'primary' ? '' : `|${selected}`;
  const purposeSuffix = purpose === 'inference' ? '' : `|${purpose}`;
  const generationSuffix = generation ? `|generation:${generation}` : '';
  const digest = createHash('sha256').update(`${ownerDid}|${provider}${purposeSuffix}${suffix}${generationSuffix}`).digest('hex');
  return `conn_${digest.slice(0, 24)}`;
}

/** What a caller needs to identify one connector installation. */
export interface ConnectorRegistration {
  ownerDid: string;
  /** `CONNECTOR_REGISTRY` id, e.g. `'xai'`. */
  provider: string;
  purpose?: ConnectionPurpose;
  slot?: string;
  label?: string;
  accountEmail?: string | null;
  accountLogin?: string | null;
  installationId?: string | null;
  /**
   * Vault field name of the sealed credential, e.g. `xai-api-key:did:…`.
   * Omitted for connectors that seal nothing (the native MCP connector).
   */
  sealedKeyField?: string;
  /** Verified human loading an org key, supplied only by the authenticated seal route. */
  orgSealProvenance?: { loadedByDid: string; loadedAt: Date };
}

/** Statement billing exists independently of the optional card billing UI. */
function connectorBillingScope(provider: string): string | undefined {
  return getConnector(provider)?.billingCredential?.scope
    ?? (provider === 'warp' || provider === 'moonshot' ? `${provider}:billing` : undefined);
}

/**
 * Connector identity as the static catalogue declares it.
 *
 * Resolved from `CONNECTOR_REGISTRY` rather than passed in, so a registry row
 * can never claim a channel or connector DID that the platform does not
 * actually serve — the drift that #1253 exists to prevent, in a new table.
 */
function connectorIdentity(provider: string, purpose: ConnectionPurpose = 'inference'): { channel: string; connectorDid: string } | undefined {
  const entry = getConnector(provider);
  if (purpose === 'billing' && !connectorBillingScope(provider)) return undefined;
  if (!entry) return undefined;
  return { channel: entry.channel, connectorDid: entry.connectorDid };
}

/**
 * Record (or refresh) a connector installation for this owner.
 *
 * Called after a credential is sealed. Deliberately does NOT touch `scopes`:
 * at seal time the owner has usually not reached the "grant scopes" step yet,
 * and overwriting a live snapshot with `[]` would make the registry look like
 * a revocation. {@link syncConnectorRegistrationScopes} owns that column.
 *
 * Re-sealing an already-registered connector re-activates it, which is the
 * right reading of "the owner just pasted a key again".
 */
export async function recordConnectorRegistration(reg: ConnectorRegistration, slot?: string): Promise<void> {
  const selected = connectionSlot(slot ?? reg.slot ?? currentConnectionSlot(reg.provider, reg.ownerDid));
  const purpose = reg.purpose ?? 'inference';
  const identity = connectorIdentity(reg.provider, purpose);
  if (!identity) {
    log.warn({ provider: reg.provider }, 'connector registry: unknown provider — skipping registration');
    return;
  }

  const now = new Date();
  try {
    const existing = await readConnectorRegistration(reg.ownerDid, reg.provider, selected, purpose);
    await db
      .insert(connectors)
      .values({
        id: existing?.id ?? connectorRegistryId(reg.ownerDid, reg.provider, selected, purpose),
        ownerDid: reg.ownerDid,
        provider: reg.provider,
        purpose,
        slot: selected,
        label: reg.label ?? selected,
        accountEmail: reg.accountEmail,
        accountLogin: reg.accountLogin,
        installationId: reg.installationId,
        channel: identity.channel,
        connectorDid: identity.connectorDid,
        sealedKeyField: reg.sealedKeyField ?? null,
        status: 'active',
        createdAt: now,
        updatedAt: now,
        revokedAt: null,
        ...reg.orgSealProvenance,
      })
      .onConflictDoUpdate({
        target: connectors.id,
        set: {
          channel: identity.channel,
          connectorDid: identity.connectorDid,
          ...(reg.sealedKeyField === undefined ? {} : { sealedKeyField: reg.sealedKeyField }),
          ...(reg.label === undefined ? {} : { label: reg.label }),
          ...(reg.accountEmail === undefined ? {} : { accountEmail: reg.accountEmail }),
          ...(reg.accountLogin === undefined ? {} : { accountLogin: reg.accountLogin }),
          ...(reg.installationId === undefined ? {} : { installationId: reg.installationId }),
          status: 'active',
          updatedAt: now,
          revokedAt: null,
          ...reg.orgSealProvenance,
        },
        setWhere: and(ne(connectors.status, 'removed'), eq(connectors.slot, selected)),
      });
  } catch (err) {
    log.warn(
      { err: String(err), ownerDid: reg.ownerDid, provider: reg.provider },
      'connector registry: failed to record registration — channel_links and vault grants are unaffected',
    );
  }
}

/**
 * Mark a connector installation revoked.
 *
 * Called after the sealed key's delegation grant and the connector's
 * `channel_links` rows have been revoked, so the registry agrees with the two
 * authoritative surfaces. The row is kept (not deleted) — a revoked connector
 * is still the place a spend cap and a lease live, and re-pasting the key
 * re-activates the same row.
 */
export async function revokeConnectorRegistration(
  ownerDid: string, provider: string, slot?: string, purpose: ConnectionPurpose = 'inference',
): Promise<void> {
  const selected = connectionSlot(slot ?? currentConnectionSlot(provider, ownerDid));
  const now = new Date();
  try {
    const existing = await readConnectorRegistration(ownerDid, provider, selected, purpose);
    await db
      .update(connectors)
      .set({ status: 'revoked', scopes: [], revokedAt: now, updatedAt: now })
      .where(and(eq(connectors.ownerDid, ownerDid), eq(connectors.provider, provider),
        eq(connectors.id, existing?.id ?? connectorRegistryId(ownerDid, provider, selected, purpose)),
        eq(connectors.purpose, purpose), eq(connectors.slot, selected), ne(connectors.status, 'removed')));
  } catch (err) {
    log.warn(
      { err: String(err), ownerDid, provider },
      'connector registry: failed to record revocation — the credential grant IS revoked',
    );
  }
}

/**
 * Refresh the scope snapshot for one connector installation.
 *
 * Called after a scope-manifest publish, with the scopes that were actually
 * requested. Creates the row when the owner granted scopes before sealing a
 * credential (OAuth and native connectors have no seal step at all), which is
 * why this upserts rather than updates.
 */
export async function syncConnectorRegistrationScopes(
  ownerDid: string,
  provider: string,
  scopes: readonly string[],
  slot?: string,
  purpose: ConnectionPurpose = 'inference',
): Promise<void> {
  const selected = connectionSlot(slot ?? currentConnectionSlot(provider, ownerDid));
  const billingScope = connectorBillingScope(provider);
  if (purpose === 'inference' && billingScope) {
    // Both credentials share one scope manifest. Publishing it must update
    // the billing row too, including an empty snapshot on scope withdrawal.
    await syncConnectorRegistrationScopes(ownerDid, provider, scopes, selected, 'billing');
  }
  const identity = connectorIdentity(provider, purpose);
  if (!identity) {
    log.warn({ provider }, 'connector registry: unknown provider — skipping scope sync');
    return;
  }

  const now = new Date();
  const snapshot = purpose === 'billing'
    ? scopes.filter(scope => scope === billingScope)
    : [...scopes];
  try {
    const existing = await readConnectorRegistration(ownerDid, provider, selected, purpose);
    await db
      .insert(connectors)
      .values({
        id: existing?.id ?? connectorRegistryId(ownerDid, provider, selected, purpose),
        ownerDid,
        provider,
        purpose,
        slot: selected,
        label: selected,
        channel: identity.channel,
        connectorDid: identity.connectorDid,
        scopes: snapshot,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: connectors.id,
        set: { scopes: snapshot, updatedAt: now },
        setWhere: and(ne(connectors.status, 'removed'), eq(connectors.slot, selected)),
      });
  } catch (err) {
    log.warn(
      { err: String(err), ownerDid, provider },
      'connector registry: failed to sync authoritative scope snapshot',
    );
    throw err;
  }
}

/**
 * Every registered connector for this owner, active and revoked alike.
 *
 * A read of the registry only. Grant gates use connector-grant-store to select
 * an active installation and scope. Fail-closed on error: a read that silently
 * answers "no connectors" would be indistinguishable from the truth.
 */
export function listConnectorRegistrations(ownerDid: string): Promise<ConnectorRow[]> {
  return db.select().from(connectors).where(eq(connectors.ownerDid, ownerDid));
}

/**
 * Resolve the current name first. Without one, the retained original row
 * fences late legacy writes until the owner explicitly creates a replacement.
 */
export async function readConnectorRegistration(
  ownerDid: string,
  provider: string,
  slot?: string,
  purpose: ConnectionPurpose = 'inference',
  executor: Pick<typeof db, 'select'> = db,
): Promise<ConnectorRow | undefined> {
  const selected = connectionSlot(slot ?? currentConnectionSlot(provider, ownerDid));
  const rows = await executor
    .select()
    .from(connectors)
    .where(and(eq(connectors.ownerDid, ownerDid),
      eq(connectors.provider, provider), eq(connectors.purpose, purpose),
      or(eq(connectors.slot, selected), and(
        eq(connectors.id, connectorRegistryId(ownerDid, provider, selected, purpose)),
        eq(connectors.status, 'removed'),
      ))));
  const held = rows.filter(row => isHeldBy(row, ownerDid) && row.provider === provider);
  return held.find(row => row.slot === selected) ?? held.find(row => row.status === 'removed');
}

/**
 * Set (or clear, with `cap: null`) the declared spend ceiling on one
 * connector installation (#1923, Phase 3 of #1922) — the field
 * `migrations/0114_connectors_registry.sql` reserved for exactly this.
 *
 * Unlike the shadow-registry writes above, this is FAIL-CLOSED: `spend_cap`
 * has no other authoritative home, so a swallowed write failure would leave
 * the owner believing a cap is in effect when it is not. Upserts (rather
 * than requiring a pre-existing row) so an owner can declare a cap before or
 * after sealing the credential, matching {@link syncConnectorRegistrationScopes}'s
 * reasoning for the same choice.
 */
export async function setConnectorSpendCap(
  ownerDid: string,
  provider: string,
  cap: Record<string, unknown> | null,
  slot?: string,
): Promise<void> {
  const selected = connectionSlot(slot ?? currentConnectionSlot(provider, ownerDid));
  const identity = connectorIdentity(provider);
  if (!identity) {
    throw new Error(`connector registry: unknown provider '${provider}'`);
  }

  const now = new Date();
  const existing = await readConnectorRegistration(ownerDid, provider, selected);
  await db
    .insert(connectors)
    .values({
      id: existing?.id ?? connectorRegistryId(ownerDid, provider, selected),
      ownerDid,
      provider,
      purpose: 'inference',
      slot: selected,
      label: selected,
      channel: identity.channel,
      connectorDid: identity.connectorDid,
      spendCap: cap,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: connectors.id,
      set: { spendCap: cap, updatedAt: now },
      setWhere: and(ne(connectors.status, 'removed'), eq(connectors.slot, selected)),
    });
}

/** Metadata creation must fail closed, but creates no credential or scope grant. */
export async function createConnectorConnection(
  ownerDid: string,
  provider: string,
  slot?: string,
  label?: string,
): Promise<ConnectorRow> {
  const selected = connectionSlot(slot);
  const identity = connectorIdentity(provider);
  if (!identity) throw new Error(`Unknown connector: ${provider}`);
  const existing = await readConnectorRegistration(ownerDid, provider, selected);
  // Old removals are deliberately not backfilled. Their names remain spent.
  if (existing?.slot === selected) throw new Error('connection_exists');
  const generation = existing?.status === 'removed' ? randomUUID() : undefined;
  const [row] = await db.insert(connectors).values({
    id: connectorRegistryId(ownerDid, provider, selected, 'inference', generation),
    ownerDid, provider, purpose: 'inference', slot: selected, label: label ?? selected,
    channel: identity.channel, connectorDid: identity.connectorDid,
    status: 'active',
  }).onConflictDoNothing({
    target: [connectors.ownerDid, connectors.provider, connectors.purpose, connectors.slot],
  }).returning();
  if (row) return row;
  throw new Error('connection_exists');
}

export async function renameConnectorConnection(
  ownerDid: string,
  provider: string,
  slot: string,
  label: string,
): Promise<ConnectorRow | undefined> {
  const selected = connectionSlot(slot);
  const existing = await readConnectorRegistration(ownerDid, provider, selected);
  const [row] = await db.update(connectors).set({ label, updatedAt: new Date() })
    .where(and(
      eq(connectors.ownerDid, ownerDid), eq(connectors.provider, provider),
      eq(connectors.id, existing?.id ?? connectorRegistryId(ownerDid, provider, selected)),
      eq(connectors.purpose, 'inference'),
      eq(connectors.slot, selected),
      ne(connectors.status, 'removed'),
    )).returning();
  if (row || selected !== 'primary') return row;

  // Listing always exposes primary, including legacy installations which
  // predate the registry. Materialize its label, not a credential or grant.
  // The conflict update also handles a concurrent connect safely: only the
  // label changes, preserving the newly recorded field and scope snapshot.
  const identity = connectorIdentity(provider);
  if (!identity) throw new Error(`Unknown connector: ${provider}`);
  const [primary] = await db.insert(connectors).values({
    id: connectorRegistryId(ownerDid, provider, selected),
    ownerDid, provider, purpose: 'inference', slot: selected, label,
    channel: identity.channel, connectorDid: identity.connectorDid,
    status: 'active',
  }).onConflictDoUpdate({
    target: [connectors.ownerDid, connectors.provider, connectors.purpose, connectors.slot],
    set: { label, updatedAt: new Date() },
  }).returning();
  return primary;
}
