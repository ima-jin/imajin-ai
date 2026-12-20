/**
 * Generic connector scope-manifest core (#1355 / Sonar dedup fix).
 *
 * All connectors (GitHub, Discord, QuickBooks, …) share identical logic for:
 *   - Building YAML frontmatter from scope descriptors
 *   - Finding/querying the manifest asset in the DB
 *   - Reading active scopes from channel_links
 *   - Syncing consent_grants rows (grant + revoke)
 *   - The publish/update orchestration
 *
 * Each connector's `scope-manifest.ts` is a thin wrapper that passes its
 * own DID, channel label, scope descriptors, and filenames. This module owns
 * the implementation; the wrappers own the connector identity.
 *
 * Since #1253 the wrappers no longer hand-write their descriptor maps either —
 * those are projected from the declarative vocabulary by ./scope-projections.
 */
import { and, eq, like, ne, sql } from 'drizzle-orm';
import { db, assets, channelLinks, consentGrants, type Asset } from '@/src/db';

// Re-exported so connector wrappers (github/discord/quickbooks) can type their
// manifest-asset return values against the same source without importing @/src/db.
export type { Asset };
import { createAsset } from '@/src/lib/media/create-asset';
import { updateAssetContent } from '@/src/lib/media/update-asset';
import { generateId } from '@/src/lib/kernel/id';
import { addAssetToGrantsFolder } from '@/src/lib/media/folders';
import { syncConnectorRegistrationScopes } from '@/src/lib/kernel/connector-registry-store';
import { forEachSequential } from '@/src/lib/async/sequential';
import { connectionSlot } from './connection-slots';
import { currentConnectionSlot } from './connector-connection-context';
import { CONNECTOR_REGISTRY } from './connector-registry';

function manifestSlot(ownerDid: string, connectorDid: string, slot?: string): string {
  const provider = CONNECTOR_REGISTRY.find((entry) => entry.connectorDid === connectorDid)?.id;
  return connectionSlot(slot ?? (provider ? currentConnectionSlot(provider, ownerDid) : undefined));
}

// ── Shared types ──────────────────────────────────────────────────────────────

// The descriptor shape now lives in ./scope-projections (client-safe, so the
// connector card can share it). Re-exported here to keep every existing
// `import { type ConnectorScopeDescriptor } from '.../scope-manifest-core'`
// working unchanged.
export type { ConnectorScopeDescriptor } from './scope-projections';
import type { ConnectorScopeDescriptor } from './scope-projections';

// ── YAML builder ──────────────────────────────────────────────────────────────

/**
 * Build the YAML-frontmatter markdown content for any connector scope-manifest.
 * Quoted keys (`"scope:name":`) are required because colons are YAML specials.
 */
export function buildConnectorManifestContent(
  connectorDid: string,
  channel: string,
  scopeDescriptors: Readonly<Record<string, ConnectorScopeDescriptor>>,
  selectedScopes: readonly string[],
  slot?: string,
): string {
  const scopes = selectedScopes.filter((s) => s in scopeDescriptors);

  const lines: string[] = [
    '---',
    'kind: scope-manifest',
    `connector: "${connectorDid}"`,
    `channel: ${channel}`,
    ...(connectionSlot(slot) === 'primary' ? [] : [`slot: ${connectionSlot(slot)}`]),
  ];

  for (const scope of scopes) {
    const d = scopeDescriptors[scope];
    lines.push(`"${scope}":`, `  verb: ${d.verb}`, `  surface: ${d.surface}`, `  label: "${d.label}"`);
  }

  lines.push('release:');
  for (const scope of scopes) {
    const r = scopeDescriptors[scope].release;
    lines.push(`  "${scope}":`, `    discloses_others: ${r.discloses_others}`, `    sensitive: ${r.sensitive}`);
    if (r.release !== undefined) lines.push(`    release: ${r.release}`);
    if (r.viewer !== undefined) lines.push(`    viewer: "${r.viewer}"`);
  }

  lines.push('---', `# ${connectorDid.split(':').at(-1) ?? channel} connector \u2014 scope manifest`, '');

  return lines.join('\n') + '\n';
}

// ── DB helpers ────────────────────────────────────────────────────────────────

/**
 * Find the active scope-manifest asset for the given owner + connector DID.
 * Uses JSONB operators on `metadata` to distinguish connectors.
 */
export async function findConnectorManifestAsset(
  ownerDid: string,
  connectorDid: string,
  slot?: string,
): Promise<Asset | null> {
  const selected = manifestSlot(ownerDid, connectorDid, slot);
  const [row] = await db
    .select()
    .from(assets)
    .where(
      and(
        eq(assets.ownerDid, ownerDid),
        eq(assets.status, 'active'),
        sql`${assets.metadata}->>'kind' = ${'scope-manifest'}`,
        sql`${assets.metadata}->>'connector' = ${connectorDid}`,
        sql`COALESCE(${assets.metadata}->>'slot', 'primary') = ${selected}`,
      ),
    )
    .limit(1);

  return row ?? null;
}

/** Read active scopes from `auth.channel_links` for the given connector. */
export async function readActiveConnectorScopes(
  ownerDid: string,
  channel: string,
  connectorDid: string,
  slot?: string,
): Promise<string[]> {
  const selected = manifestSlot(ownerDid, connectorDid, slot);
  const rows = await db
    .select({ scopes: channelLinks.scopes })
    .from(channelLinks)
    .where(
      and(
        eq(channelLinks.channel, channel),
        eq(channelLinks.did, ownerDid),
        eq(channelLinks.appDid, connectorDid),
        eq(channelLinks.slot, selected),
        eq(channelLinks.status, 'active'),
      ),
    );

  return rows.flatMap((row) =>
    Array.isArray(row.scopes) ? (row.scopes as string[]) : [],
  );
}

// ── External (non-connector) scope grants ───────────────────────────────────

/** One external client's active grant of one or more of a connector's scopes. */
export interface ExternalScopeGrantee {
  /** The grantee's own app DID — never the connector's own DID. */
  appDid: string;
  scopes: string[];
}

/**
 * Every ACTIVE `auth.channel_links` row for this connector's channel that is
 * NOT the connector's own scope-manifest grant (#2308).
 *
 * An MCP/OAuth client (Claude, MCP Inspector, ...) that requests one of this
 * connector's scopes (e.g. `github:read`) at `/oauth/authorize` gets its own
 * per-client row auto-published by `projectConsentedScopes` (#1804),
 * attributed to that CLIENT's own `appDid` — never `connectorDid` (#1695
 * per-client attribution). Those rows are a fundamentally different
 * direction of grant (client → Imajin) from the connector's own
 * (Imajin → external service) grant `readActiveConnectorScopes` reads, and
 * must never be presented to the owner as if they were the connector's own.
 *
 * This reads the OTHER side of that same boundary explicitly, so a connector
 * card can surface how many external clients hold a grant of its scopes
 * without ever rendering the grants themselves — that per-client listing
 * belongs on #2288's Grants lane, not here.
 */
export async function listExternalScopeGrantees(
  ownerDid: string,
  channel: string,
  connectorDid: string,
  slot?: string,
): Promise<ExternalScopeGrantee[]> {
  const selected = manifestSlot(ownerDid, connectorDid, slot);
  const rows = await db
    .select({ appDid: channelLinks.appDid, scopes: channelLinks.scopes })
    .from(channelLinks)
    .where(
      and(
        eq(channelLinks.channel, channel),
        eq(channelLinks.did, ownerDid),
        eq(channelLinks.status, 'active'),
        ne(channelLinks.appDid, connectorDid),
        eq(channelLinks.slot, selected),
      ),
    );

  return rows.map((row) => ({
    appDid: row.appDid,
    scopes: Array.isArray(row.scopes) ? (row.scopes as string[]) : [],
  }));
}

/**
 * Count of DISTINCT external clients holding an active grant of one or more
 * of this connector's scopes — powers a connector card's one-line pointer
 * toward #2288's Grants lane (#2308) without listing the grants themselves.
 */
export async function countExternalScopeGrantees(
  ownerDid: string,
  channel: string,
  connectorDid: string,
  slot?: string,
): Promise<number> {
  const grantees = await listExternalScopeGrantees(ownerDid, channel, connectorDid, slot);
  const distinctAppDids = new Set<string>();
  for (const grantee of grantees) distinctAppDids.add(grantee.appDid);
  return distinctAppDids.size;
}

// ── Consent grants ────────────────────────────────────────────────────────────

const PROJECTION_PURPOSE = 'document.projection' as const;
const CONSENT_REF_SEP = ':' as const;
const CONSENT_REF_APPDID_SEP = '#' as const;

/**
 * Prefix shared by every consentRef for one manifest asset (+ optional
 * per-client `appDid`, #1695). Kept as a helper so the grant/revoke paths
 * below always slice/match with the exact same prefix they wrote.
 *
 * Omitting `appDid` reproduces the pre-#1695 prefix byte-for-byte, so
 * existing connector-wide refs (GitHub, Discord, …, and MCP grants written
 * before this fix) are untouched.
 */
function consentRefPrefix(manifestAssetId: string, appDid?: string): string {
  const base = appDid ? `${manifestAssetId}${CONSENT_REF_APPDID_SEP}${appDid}` : manifestAssetId;
  return `${base}${CONSENT_REF_SEP}`;
}

/**
 * Build a stable consentRef for one scope of a manifest asset.
 *
 * `appDid`, when given, scopes the ref to one MCP client (#1695) instead of
 * the connector as a whole — additive: omitting it reproduces the original
 * `${manifestAssetId}:${scopeName}` shape exactly.
 */
export function connectorConsentRef(manifestAssetId: string, scopeName: string, appDid?: string): string {
  return `${consentRefPrefix(manifestAssetId, appDid)}${scopeName}`;
}

/**
 * Sync `kernel.consent_grants` for a connector scope-manifest publish.
 *
 * Grant path: for each on-consent scope (as determined by `isOnConsent`),
 * upsert an active row. Re-activates revoked rows idempotently.
 *
 * Revoke path: flip active rows whose scope is no longer in `requestedScopes`
 * to `revoked`. Must be called BEFORE `updateAssetContent` fires
 * `document.changed` so the broker consent reactor finds the rows.
 *
 * `appDid` (#1695): when given, grants are written with `grantedTo = appDid`
 * (per-client) instead of `grantedTo = connectorDid` (connector-wide), and
 * the revoke sweep only touches rows granted to that same identity. Omitting
 * it preserves the original connector-wide behavior exactly — no existing
 * caller passes it, so nothing changes for GitHub/Discord/QuickBooks/etc.
 */
export async function syncConnectorConsentGrants(
  ownerDid: string,
  connectorDid: string,
  manifestAssetId: string,
  requestedScopes: readonly string[],
  isOnConsent: (scopeName: string) => boolean,
  appDid?: string,
): Promise<void> {
  const requestedSet = new Set(requestedScopes);
  const grantedTo = appDid ?? connectorDid;
  const refPrefix = consentRefPrefix(manifestAssetId, appDid);

  // Sequential on purpose: each scope is a read-then-write upsert on consent_grants, applied in request order.
  await forEachSequential(requestedScopes, async (scopeName) => {
    if (!isOnConsent(scopeName)) return;

    const ref = connectorConsentRef(manifestAssetId, scopeName, appDid);
    const [existing] = await db
      .select({ id: consentGrants.id })
      .from(consentGrants)
      .where(eq(consentGrants.consentRef, ref))
      .limit(1);

    if (existing) {
      await db
        .update(consentGrants)
        .set({ status: 'active', updatedAt: new Date() })
        .where(eq(consentGrants.id, existing.id));
    } else {
      await db.insert(consentGrants).values({
        id: generateId('cgrant'),
        subject: ownerDid,
        grantedTo,
        purpose: PROJECTION_PURPOSE,
        allowedFields: [scopeName],
        mode: 'attestation',
        status: 'active',
        consentRef: ref,
      });
    }
  });

  const existingRows = await db
    .select({ id: consentGrants.id, consentRef: consentGrants.consentRef })
    .from(consentGrants)
    .where(
      and(
        eq(consentGrants.subject, ownerDid),
        eq(consentGrants.grantedTo, grantedTo),
        eq(consentGrants.purpose, PROJECTION_PURPOSE),
        eq(consentGrants.status, 'active'),
        like(consentGrants.consentRef, `${refPrefix}%`),
      ),
    );

  // Sequential on purpose: revocations are applied one row at a time, in query order.
  await forEachSequential(existingRows, async (row) => {
    const scopeName = row.consentRef.slice(refPrefix.length);
    if (!requestedSet.has(scopeName)) {
      await db
        .update(consentGrants)
        .set({ status: 'revoked', updatedAt: new Date() })
        .where(eq(consentGrants.id, row.id));
    }
  });
}

// ── Publish orchestration ─────────────────────────────────────────────────────

/**
 * Collapse a DID (or any string) into a safe suffix for a `text` primary key.
 * Used only to disambiguate a per-client `channel_links.id` from the
 * connector-wide id when `appDid` is given (#1695) — not parsed back, so any
 * deterministic collapse is fine as long as it can't collide across distinct
 * inputs in practice.
 */
function sanitizeIdSuffix(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Create or update a connector scope-manifest asset and fire `document.changed`
 * to project scopes into `auth.channel_links`.
 *
 * Sequence (order matters):
 *   1. Find or create the manifest asset (stamps metadata.kind on create).
 *   2. `syncConnectorConsentGrants` — writes consent_grants rows.
 *   3. `updateAssetContent` — fires document.changed → projection reactor.
 *
 * `appDid` (#1695): when given, the `channel_links` row(s) written for this
 * publish are attributed to that specific client (`appDid`) instead of the
 * connector as a whole (`connectorDid`), so a grant made for one MCP client
 * no longer silently covers every other client of the same connector.
 * Omitting it reproduces the original connector-wide write exactly — additive
 * only, no backfill: pre-existing connector-wide rows are left alone and stay
 * valid until explicitly republished.
 */
export async function publishConnectorScopeManifest(opts: {
  ownerDid: string;
  connectorDid: string;
  channel: string;
  filename: string;
  scopeDescriptors: Readonly<Record<string, ConnectorScopeDescriptor>>;
  scopes: readonly string[];
  isOnConsent: (scopeName: string) => boolean;
  appDid?: string;
  slot?: string;
}): Promise<string> {
  const { ownerDid, connectorDid, channel, filename, scopeDescriptors, scopes, isOnConsent, appDid } = opts;
  const grantee = appDid ?? connectorDid;
  const slot = manifestSlot(ownerDid, connectorDid, opts.slot);

  const content = buildConnectorManifestContent(connectorDid, channel, scopeDescriptors, scopes, slot);
  let assetId: string;

  const existing = await findConnectorManifestAsset(ownerDid, connectorDid, slot);
  if (existing) {
    assetId = existing.id;
  } else {
    const { asset } = await createAsset({
      ownerDid,
      buffer: Buffer.from(content, 'utf-8'),
      filename: slot === 'primary' ? filename : filename.replace(/\.md$/, `-${slot}.md`),
      mimeType: 'text/markdown',
      access: 'private',
      dedup: false,
      classify: false,
    });

    await db
      .update(assets)
      .set({
        metadata: { kind: 'scope-manifest', connector: connectorDid, channel, slot },
        updatedAt: new Date(),
      })
      .where(eq(assets.id, asset.id));

    assetId = asset.id;

    // Route this manifest asset into the .grants system folder (#1394 child 4).
    await addAssetToGrantsFolder(ownerDid, assetId);
  }

  await syncConnectorConsentGrants(ownerDid, connectorDid, assetId, scopes, isOnConsent, appDid);

  // `appDid` rides the write so the `document.changed` it fires records WHO
  // drove this publish (#2366). The projection reactor's consent gate can then
  // name that client on the owner-facing alert instead of rendering the owner
  // as their own requester. Attribution only — the write stays owner-pinned.
  const result = await updateAssetContent({ assetId, requesterDid: ownerDid, content, appDid });
  if (!result.ok) {
    throw new Error(`${connectorDid} scope-manifest update failed (${result.code}): ${result.message}`);
  }

  // Belt-and-suspenders: directly upsert channel_links rows for every scope in
  // this manifest. The projection reactor (document.changed) should handle this
  // automatically, but if it fails silently (its errors are non-fatal inside
  // updateAssetContent) the scope would never materialise. This direct write is
  // idempotent — if the reactor already ran it is a no-op via onConflictDoUpdate.
  //
  // Silent scopes: always upserted (no consent barrier).
  // On-consent scopes: upserted here too — syncConnectorConsentGrants above
  // already wrote the consent_grants row, so the broker would release them;
  // writing the channel_links row directly skips the broker indirection while
  // still being correct (consent was explicitly granted by the owner's POST).
  const SCOPE_UID_SEP = '#' as const;
  const requestedSet = new Set(scopes);
  const now = new Date();

  // Upsert an active row for each scope in this manifest. `linkId` embeds the
  // grantee only when `appDid` is given, so a per-client row's primary key
  // never collides with the connector-wide row's — both can share the same
  // manifest asset + channelUid, distinguished by the (channel, channelUid,
  // appDid) unique index the upsert targets below.
  // Sequential on purpose: channel_links upserts are applied in manifest order, one row at a time.
  await forEachSequential(scopes, async (scopeName) => {
    const channelUid = `${assetId}${SCOPE_UID_SEP}${scopeName}`;
    const linkId = appDid
      ? `clink_${assetId}_${scopeName.replaceAll(':', '_')}_${sanitizeIdSuffix(appDid)}`
      : `clink_${assetId}_${scopeName.replaceAll(':', '_')}`;
    await db
      .insert(channelLinks)
      .values({
        id: linkId,
        channel,
        channelUid,
        did: ownerDid,
        appDid: grantee,
        slot,
        scopes: [scopeName],
        status: 'active',
        createdAt: now,
        revokedAt: null,
      })
      .onConflictDoUpdate({
        target: [channelLinks.channel, channelLinks.channelUid, channelLinks.appDid],
        set: { scopes: [scopeName], status: 'active', revokedAt: null, slot },
      });
  });

  // Revoke active rows for scopes tied to this manifest that are no longer
  // requested — scoped to this same grantee, so publishing for one client
  // never revokes another client's (or the connector-wide) rows.
  const existingLinks = await db
    .select({ id: channelLinks.id, channelUid: channelLinks.channelUid })
    .from(channelLinks)
    .where(
      and(
        eq(channelLinks.did, ownerDid),
        eq(channelLinks.appDid, grantee),
        eq(channelLinks.slot, slot),
        eq(channelLinks.status, 'active'),
        like(channelLinks.channelUid, `${assetId}${SCOPE_UID_SEP}%`),
      ),
    );
  // Sequential on purpose: revocations are applied one row at a time, in query order.
  await forEachSequential(existingLinks, async (row) => {
    const scopeName = row.channelUid.slice(assetId.length + SCOPE_UID_SEP.length);
    if (!requestedSet.has(scopeName)) {
      await db
        .update(channelLinks)
        .set({ status: 'revoked', revokedAt: now })
        .where(eq(channelLinks.id, row.id));
    }
  });

  // Refresh the consolidated registry's scope snapshot (#1924). `channel` is
  // the connector's registry id by convention (pinned by the #1253 projection
  // test), so it is the provider key. A failed authority write must propagate.
  // External-client consent is not authority to use the connector itself.
  if (!appDid || appDid === connectorDid) {
    await syncConnectorRegistrationScopes(ownerDid, channel, scopes, slot);
  }

  return assetId;
}
