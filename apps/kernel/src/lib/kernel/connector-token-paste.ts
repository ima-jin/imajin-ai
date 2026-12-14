/**
 * Generic token-paste connector factory (#1621).
 *
 * The third ingestion pattern to get a factory, alongside `createConnectorOAuth`
 * (#1333) and `createConnectorStaticSecret` (#1439). Token-paste connectors —
 * the ones where the owner pastes a provider API key — had been hand-copied per
 * provider. Adding the Anthropic brain made that a third copy, so the shape is
 * now declared once here.
 *
 * Custody model (mirrors the Gemini connector it was extracted from):
 * - Fail-closed on every gate: no active grant OR no sealed key ⇒ throw.
 * - The key is NEVER logged, NEVER returned to callers, NEVER echoed.
 * - Per-DID vault field isolation: `${keyPrefix}:${ownerDid}`. Encoding the DID
 *   in the field name makes cross-DID reads structurally impossible rather than
 *   merely checked.
 *
 * Optional `baseUrl` and `modelId` live in sibling fields so a per-DID endpoint
 * and model override can be sealed alongside the key. A sealed `modelId` is how
 * the owner chooses which model runs — sealing a key IS choosing your brain.
 *
 * ## Two custody classes, not one (#1637)
 * All three fields used to go through `sealAndStoreV2`, i.e.
 * `custodyScheme: 'delegation-grant'`. That is right for the API key and wrong
 * for the other two.
 *
 * - `${id}-api-key:{did}` — **v2, delegation-grant.** Authority-bearing secret
 *   material: revoking the grant crypto-erases the wrapped field key, so access
 *   dies immediately without rotating the key upstream. Worth the machinery.
 * - `${id}-base-url:{did}` and `${id}-model-id:{did}` — **v1, node-sealed.**
 *   An endpoint and a model name are neither secret nor authority-bearing;
 *   nothing is protected by making `gemini-2.0-flash` revocable. Under Tier 1
 *   (#1603) delegation-grant custody costs an out-of-band owner-approval round
 *   trip before the value is readable at all, so a sealed model override would
 *   silently not apply — inference would quietly run the connector default —
 *   for as long as approval took. Same reasoning, same conclusion as
 *   `../warp/environment.ts` (#1632); these fields simply predate it.
 *
 * ## Migration of already-sealed v2 config fields
 * Read-compatible rather than migrated. `loadAndUnseal` dispatches on the stored
 * entry's own `custodyScheme`, so a pre-#1637 v2 `-base-url` / `-model-id` entry
 * keeps resolving wherever its grant is active (every Tier 0 node), and an
 * unreadable one is reported as "no override" instead of taking the connector
 * down (see {@link loadOptionalConfig}). The next write through `sealApiKey`
 * lands as v1 and the anomaly is gone. These are recoverable non-secrets — a
 * value the owner can re-type on the connector card — so spending a
 * `migrate-custody` pass and a Tier 1 grant round trip per field to preserve
 * them was not worth it.
 */
import { and, eq } from 'drizzle-orm';
import { createLogger } from '@imajin/logger';
import { db, channelLinks } from '@/src/db';
import {
  sealAndStore,
  sealAndStoreV2,
  sealAndGrantStaticSecret,
  supersedeActiveGrant,
  loadAndUnseal,
  vaultFieldStatus,
  revokeVaultDelegationGrantsForConnector,
} from '@/src/lib/vault';
import { VaultDelegationError } from '@/src/lib/vault/errors';
import { loadOfferedModelIds } from './connector-offered-models';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import type { ConnectionPurpose } from './connection-holding';
import {
  recordConnectorRegistration,
  revokeConnectorRegistration,
  type ConnectorRegistration,
} from '@/src/lib/kernel/connector-registry-store';
import {
  notifyConnectorCredentialSealed,
  notifyConnectorCredentialUnsealed,
} from '@/src/lib/notify/connector-events';

const log = createLogger('kernel');

/** Options that parameterize the factory for one provider. */
export interface ConnectorTokenPasteOptions {
  /**
   * Lowercase connector id, e.g. `'gemini'`. Used for the vault field prefix and
   * as the machine-readable error prefix (`${id}_no_grant`), so changing it is a
   * breaking change to both stored fields and error contracts.
   */
  id: string;
  /** Vendor and use are independent of the existing vault-field namespace. */
  provider?: string;
  purpose?: ConnectionPurpose;
  /** Display name used in human-facing error prose, e.g. `'Gemini'`. */
  displayName: string;
  /** Connector app DID that appears in `auth.channel_links.appDid`. */
  connectorDid: string;
  /** Channel label in `auth.channel_links.channel`. Conventionally equals `id`. */
  channel: string;
  /** Sibling credential slots share scopes: revoke only this slot's custody. */
  preserveScopesOnRevoke?: boolean;
}

/** Credentials resolved for one DID. The key must not outlive the calling scope. */
export interface TokenPasteCredentials {
  apiKey: string;
  baseUrl?: string;
  modelId?: string;
  offeredModelIds?: string[];
}

export interface ConnectorTokenPaste {
  /** Vault field holding the per-DID API key. */
  vaultField(ownerDid: string): string;
  /**
   * Seal an API key, and optionally a base URL and model id, for this DID.
   * Re-sealing replaces the previous values (rotate semantics). The plaintext is
   * never logged or returned; a successful vault write is the only output.
   *
   * An omitted `baseUrl` / `modelId` leaves any previously sealed value in
   * place; it is deliberately NOT a clear. The connector card posts only the
   * pasted key, so treating omission as "delete" would silently drop the
   * owner's model choice every time they rotated a key.
   */
  sealApiKey(ownerDid: string, apiKey: string, baseUrl?: string, modelId?: string,
    orgSealProvenance?: ConnectorRegistration['orgSealProvenance']): Promise<void>;
  /**
   * True only when an ACTIVE `channel_links` row for this connector + DID carries
   * the requested scope. Fail-closed: DB errors propagate.
   */
  resolveActiveGrant(ownerDid: string, requiredScope: string): Promise<boolean>;
  /**
   * Resolve sealed credentials, or `undefined` when this DID has no usable
   * connection — including one whose key is sealed but still awaiting the owner
   * agent's grant (#1603).
   *
   * Returning `undefined` rather than throwing is what lets a resolver try the
   * next provider; use `requireGrantAndKey` where the grant is mandatory and the
   * pending state must be named.
   */
  loadCredentials(ownerDid: string, scope: string): Promise<TokenPasteCredentials | undefined>;
  /**
   * Resolve the sealed key (+ optional baseUrl/modelId) for this DID WITHOUT
   * requiring an active `channel_links` grant for any scope (#1773).
   *
   * `loadCredentials`'s active-grant gate answers "has the owner consented to
   * spend this key on inference?" — the right question when the credential is
   * about to be used to call the provider on someone's behalf. A model picker
   * asks a different question: "what can the owner's own key do?", asked by
   * the owner themself while still configuring the card, before that consent
   * step even exists yet. Gating it behind the same grant created a
   * chicken-and-egg lock: the picker rendered immediately after the key was
   * sealed, before the owner had reached the "grant scopes" step, so every
   * model-list call failed as `${id}_no_key` even though the key WAS sealed.
   *
   * Still fails closed on vault custody: a v2 key still pending the owner
   * agent's Tier 1 grant (`VaultDelegationError`) is reported as `undefined`,
   * same as `loadCredentials` — this only skips the channel_links scope check,
   * never the vault's own delegation-grant custody.
   */
  loadSealedCredentials(ownerDid: string): Promise<TokenPasteCredentials | undefined>;
  /**
   * Fail-closed gate returning the key.
   *
   * Throws `${id}_no_grant`, `${id}_no_key`, or `${id}_credential_pending`
   * (sealed but awaiting the owner agent's grant, #1603).
   */
  requireGrantAndKey(ownerDid: string, scope: string): Promise<string>;
  /**
   * Whether a key is sealed AND readable for this DID — an active delegation
   * grant covers it, not merely a vault entry existing (#1724).
   *
   * `revokeApiKey` (disconnect) deliberately leaves the sealed vault entry in
   * place and only revokes the grant, so checking entry existence alone would
   * report a disconnected key as still sealed forever — the exact bug this
   * fixes. No crypto, no value returned.
   */
  keySealed(ownerDid: string): Promise<boolean>;
  /**
   * Whether a key is sealed but still awaiting owner grant approval.
   *
   * Distinct from `keySealed`, which reports `false` in this state because the
   * value cannot yet be read — a surface needs both to tell "not connected" from
   * "waiting for owner approval".
   */
  keyPending(ownerDid: string): Promise<boolean>;
  /**
   * Revoke the sealed API key's delegation grant for this DID, cutting off
   * access immediately (#1720), AND revoke every active `channel_links` row
   * for this connector + DID (#1733). Mirrors the static-secret connector's
   * revoke semantics (`connector-static-secret.ts`) for the vault grant: the
   * underlying vault entry is NOT deleted, only the grant that makes it
   * readable — the owner can still re-paste the same key to restore access
   * without losing the sealed copy.
   *
   * The `channel_links` sweep exists because scope grants and the sealed key
   * are tracked in two separate tables (`kernel.vault_delegation_grants` and
   * `auth.channel_links`); revoking only the grant left every previously
   * granted scope reporting as still active forever — the same class of bug
   * #1724 fixed for the vault side, but in the channel_links layer. Mirrors
   * the residual sweep in `connector-native-disconnect.ts`.
   *
   * Returns true when at least one active grant or channel_links row was
   * revoked.
   */
  revokeApiKey(ownerDid: string): Promise<boolean>;
  /**
   * Update just the sealed model id for this DID, leaving the API key and
   * base URL untouched (#1769).
   *
   * The model-picker route needs this: re-sealing through `sealApiKey` would
   * require re-pasting the key just to change which model runs, which is
   * exactly the friction a dynamic model picker exists to remove. `modelId`
   * is a v1 node-sealed field — see the class-note above — so this is a plain
   * write, no delegation-grant custody involved.
   */
  setModelId(ownerDid: string, modelId: string): Promise<void>;
  /**
   * List every owner DID with an ACTIVE `channel_links` row for this
   * connector that includes `requiredScope` (#1076 Stage 1 daily ingestion
   * sweep). The reverse of `resolveActiveGrant`: that checks one DID, this
   * enumerates all of them so a cron sweep has something to iterate — same
   * shape as `listActiveGrantOwners` in `quickbooks/connector.ts`, promoted
   * onto the shared factory since a second token-paste connector now needs it.
   */
  listActiveGrantOwners(requiredScope: string): Promise<string[]>;
}

export function createConnectorTokenPaste(
  opts: ConnectorTokenPasteOptions,
): ConnectorTokenPaste {
  const keyField = (ownerDid: string) => `${opts.id}-api-key:${ownerDid}`;
  const baseUrlField = (ownerDid: string) => `${opts.id}-base-url:${ownerDid}`;
  const modelIdField = (ownerDid: string) => `${opts.id}-model-id:${ownerDid}`;

  /**
   * Read a non-secret config field, treating any failure as "not set".
   *
   * Never throws. A model name or endpoint override must not be able to take
   * down a connector whose key is perfectly good: the two cases that get here
   * are a pre-#1637 v2 entry with no active grant (Tier 1 pending, or a lapsed
   * grant) and a corrupt entry, and for both the honest answer is "there is no
   * usable override", which degrades to the connector default. The failure is
   * logged so it stays visible rather than silently swallowed.
   *
   * Same shape, and the same reasoning, as `readEnvironmentId` in
   * `../warp/environment.ts` (#1632).
   */
  async function loadOptionalConfig(field: string): Promise<string | undefined> {
    try {
      return await loadAndUnseal(field);
    } catch (err) {
      log.warn(
        { err: String(err), field, connector: opts.id },
        `${opts.displayName} connector config field unreadable — treating as unset`,
      );
      return undefined;
    }
  }

  async function sealApiKey(
    ownerDid: string,
    apiKey: string,
    baseUrl?: string,
    modelId?: string,
    orgSealProvenance?: ConnectorRegistration['orgSealProvenance'],
  ): Promise<void> {
    // The key is the only secret here, so it is the only field that earns
    // delegation-grant custody (#1637).
    if (orgSealProvenance) {
      const node = getNodeSigningIdentity();
      await sealAndGrantStaticSecret(keyField(ownerDid), apiKey, {
        principalDid: ownerDid, granteeDid: node.senderDid, purpose: `connectors:org-held:${opts.id}`,
      });
      // A normal re-seal retires any pre-provenance node self-grant, retaining its history.
      await supersedeActiveGrant({ subject: node.senderDid, grantedTo: node.senderDid, field: keyField(ownerDid) });
    } else {
      await sealAndStoreV2(keyField(ownerDid), apiKey);
    }
    if (baseUrl) {
      await sealAndStore(baseUrlField(ownerDid), baseUrl);
    }
    if (modelId) {
      await sealAndStore(modelIdField(ownerDid), modelId);
    }

    // Mirror the installation into the consolidated registry (#1924). The
    // FIELD NAME only — the sealed key stays in the vault and the wrapped key
    // in `vault_delegation_grants`. `recordConnectorRegistration` never throws:
    // a projection failure must not fail a seal that already succeeded.
    await recordConnectorRegistration({
      ownerDid,
      provider: opts.provider ?? opts.id,
      purpose: opts.purpose ?? 'inference',
      sealedKeyField: keyField(ownerDid),
      ...(orgSealProvenance ? { orgSealProvenance } : {}),
    });

    // #2205 — best-effort; never fails a seal that already succeeded (see
    // connector-events.ts's own fail-open guarantee).
    await notifyConnectorCredentialSealed(ownerDid, opts.id);
  }

  async function resolveActiveGrant(ownerDid: string, requiredScope: string): Promise<boolean> {
    const rows = await db
      .select({ scopes: channelLinks.scopes })
      .from(channelLinks)
      .where(
        and(
          eq(channelLinks.channel, opts.channel),
          eq(channelLinks.did, ownerDid),
          eq(channelLinks.appDid, opts.connectorDid),
          eq(channelLinks.status, 'active'),
        ),
      );

    return rows.some((row: { scopes: unknown }) => {
      const scopes = Array.isArray(row.scopes) ? (row.scopes as string[]) : [];
      return scopes.includes(requiredScope);
    });
  }

  /**
   * Read the sealed key + optional baseUrl/modelId for this DID, with no
   * `channel_links` grant check at all — only the vault-level custody gate
   * (a v2 key pending Tier 1 approval reads as `undefined`, never throws).
   *
   * Shared by `loadCredentials` (which checks the grant itself, first) and
   * `loadSealedCredentials` (which deliberately skips it, #1773) so the two
   * do not carry two copies of the same key/baseUrl/modelId assembly.
   */
  async function readSealedKeyAndConfig(ownerDid: string): Promise<TokenPasteCredentials | undefined> {
    // A v2 key with no active grant throws VaultDelegationError. That is a
    // legitimate, expected state under Tier 1 — sealed, awaiting owner approval
    // — and this function is documented to answer `undefined` for "no usable
    // connection" so a resolver can try the next provider. Letting the throw
    // escape meant one pending key took every later connector down with it
    // (#1637). `requireGrantAndKey` is where the state gets a name.
    let apiKey: string | undefined;
    try {
      apiKey = await loadAndUnseal(keyField(ownerDid));
    } catch (err) {
      if (err instanceof VaultDelegationError) {
        log.warn(
          { connector: opts.id, ownerDid },
          `${opts.displayName} API key is sealed but awaiting owner grant approval — treating this DID as unconnected`,
        );
        return undefined;
      }
      throw err;
    }
    if (apiKey === undefined) {
      return undefined;
    }

    const [baseUrl, modelId] = await Promise.all([
      loadOptionalConfig(baseUrlField(ownerDid)),
      loadOptionalConfig(modelIdField(ownerDid)),
    ]);
    const offeredModelIds = await loadOfferedModelIds(opts.id, ownerDid);

    return {
      apiKey,
      ...(baseUrl !== undefined && { baseUrl }),
      ...(modelId !== undefined && { modelId }),
      ...(offeredModelIds !== undefined && { offeredModelIds }),
    };
  }

  async function loadCredentials(
    ownerDid: string,
    scope: string,
  ): Promise<TokenPasteCredentials | undefined> {
    const hasGrant = await resolveActiveGrant(ownerDid, scope);
    if (!hasGrant) {
      return undefined;
    }

    return readSealedKeyAndConfig(ownerDid);
  }

  async function loadSealedCredentials(ownerDid: string): Promise<TokenPasteCredentials | undefined> {
    return readSealedKeyAndConfig(ownerDid);
  }

  async function requireGrantAndKey(ownerDid: string, scope: string): Promise<string> {
    const hasGrant = await resolveActiveGrant(ownerDid, scope);
    if (!hasGrant) {
      throw new Error(
        `${opts.id}_no_grant: DID ${ownerDid} has no active '${scope}' grant — ` +
        `use the ${opts.displayName} connector to seal your API key and enable this scope`,
      );
    }

    let key: string | undefined;
    try {
      key = await loadAndUnseal(keyField(ownerDid));
    } catch (err) {
      if (err instanceof VaultDelegationError) {
        throw new Error(
          `${opts.id}_credential_pending: ${opts.displayName} API key for DID ${ownerDid} is sealed but awaiting owner grant approval`,
        );
      }
      throw err;
    }
    if (key === undefined) {
      throw new Error(
        `${opts.id}_no_key: no ${opts.displayName} API key sealed for DID ${ownerDid} — ` +
        `use the ${opts.displayName} connector token route to store a key first`,
      );
    }

    return key;
  }

  /**
   * Revoke every ACTIVE `channel_links` row for this connector + owner DID
   * (#1733). Mirrors the residual sweep in `connector-native-disconnect.ts` —
   * the projection reactor normally revokes these rows when the owner
   * republishes an empty scope-manifest, but a token-paste disconnect never
   * publishes one, so without this sweep every previously granted scope keeps
   * reporting active forever after "Disconnect".
   */
  async function revokeActiveChannelLinks(ownerDid: string): Promise<number> {
    const revoked = await db
      .update(channelLinks)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(
        and(
          eq(channelLinks.channel, opts.channel),
          eq(channelLinks.did, ownerDid),
          eq(channelLinks.appDid, opts.connectorDid),
          eq(channelLinks.status, 'active'),
        ),
      )
      .returning({ id: channelLinks.id });
    return revoked.length;
  }

  async function revokeApiKey(ownerDid: string): Promise<boolean> {
    const revokedGrants = opts.preserveScopesOnRevoke
      ? await revokeVaultDelegationGrantsForConnector(opts.id, ownerDid, { attest: true })
      : await revokeVaultDelegationGrantsForConnector(opts.id, ownerDid);
    const revokedLinks = opts.preserveScopesOnRevoke ? 0 : await revokeActiveChannelLinks(ownerDid);
    // Both authoritative surfaces are already revoked at this point; the
    // registry is brought into agreement afterwards and never throws (#1924).
    await revokeConnectorRegistration(ownerDid, opts.provider ?? opts.id, undefined, opts.purpose ?? 'inference');

    const revoked = revokedGrants > 0 || revokedLinks > 0;
    // #2205 — only on an actual transition, so a no-op disconnect stays
    // silent; best-effort, never fails this call (see connector-events.ts).
    if (revoked) {
      await notifyConnectorCredentialUnsealed(ownerDid, opts.id);
    }
    return revoked;
  }

  /**
   * `keySealed` used to be `vaultFieldExists(keyField(ownerDid))`, which only
   * checks that a vault entry exists and verifies — it says nothing about
   * whether a grant currently covers it. `revokeApiKey` revokes the grant but
   * intentionally does NOT delete the entry, so a disconnected key kept
   * reporting `keySealed: true` forever (#1724): the UI showed "API Key
   * sealed" with no way to disconnect again (nothing left to revoke) or
   * re-paste (the form was hidden behind the stale sealed state).
   *
   * `vaultFieldStatus` already answers the right question — 'ready' means a
   * v1 entry, or a v2 entry with an ACTIVE, non-expired grant (it filters
   * `WHERE status = 'active'`, see `field-status.ts`). Reusing it here keeps
   * `keySealed` and `keyPending` mutually exclusive and consistent, and needs
   * no vault-layer change.
   */
  async function keySealed(ownerDid: string): Promise<boolean> {
    return (await vaultFieldStatus(keyField(ownerDid))) === 'ready';
  }

  async function setModelId(ownerDid: string, modelId: string): Promise<void> {
    await sealAndStore(modelIdField(ownerDid), modelId);
  }

  async function listActiveGrantOwners(requiredScope: string): Promise<string[]> {
    const rows = await db
      .select({ did: channelLinks.did, scopes: channelLinks.scopes })
      .from(channelLinks)
      .where(
        and(
          eq(channelLinks.channel, opts.channel),
          eq(channelLinks.appDid, opts.connectorDid),
          eq(channelLinks.status, 'active'),
        ),
      );
    const owners = new Set<string>();
    for (const row of rows) {
      const scopes = Array.isArray(row.scopes) ? (row.scopes as string[]) : [];
      if (scopes.includes(requiredScope)) owners.add(row.did);
    }
    return [...owners];
  }

  return {
    vaultField: keyField,
    sealApiKey,
    resolveActiveGrant,
    loadCredentials,
    loadSealedCredentials,
    requireGrantAndKey,
    keySealed,
    keyPending: async (ownerDid: string) =>
      (await vaultFieldStatus(keyField(ownerDid))) === 'pending-grant',
    revokeApiKey,
    setModelId,
    listActiveGrantOwners,
  };
}
