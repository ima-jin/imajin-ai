import { and, eq, like, sql } from 'drizzle-orm';
import { attestations, db, vaultDelegationGrants } from '@/src/db';
import { loadAndUnseal, sealAndStore } from '@/src/lib/vault';
import { createConnectorStaticSecret } from '@/src/lib/kernel/connector-static-secret';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import type { InventoryState } from './protocol';

export const CONNECTOR_DID = 'did:imajin:tailscale-connector';
const SECRET_PREFIX = 'tailscale-oauth-client';
const CONFIG_PREFIX = 'tailscale-inventory';

export const tailscaleCredential = createConnectorStaticSecret({
  name: 'tailscale', channel: 'tailscale', connectorDid: CONNECTOR_DID, secretPrefix: SECRET_PREFIX,
});

/** Serialize refresh/connect/revoke across processes, not just one JS worker. */
export function withInventoryLock<T>(did: string, operation: () => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tailscale:${did}`}, 0))`);
    return operation();
  });
}

export async function readState(did: string): Promise<InventoryState | undefined> {
  const value = await loadAndUnseal(`${CONFIG_PREFIX}:${did}`);
  return value === undefined ? undefined : JSON.parse(value) as InventoryState;
}

/** Each replacement is signed and chained by the existing vault; history is retained. */
export async function writeState(did: string, state: InventoryState): Promise<void> {
  const field = `${CONFIG_PREFIX}:${did}`;
  // Sealing itself requires the node's signing authority before persistence.
  const entry = await sealAndStore(field, JSON.stringify(state));
  const audit = await prepareMechanicalAttestation({
    subjectDid: did, type: 'connector.inventory.updated', contextId: field, contextType: 'tailscale',
    payload: {
      provider: 'tailscale', entryCid: entry.cid, connected: state.connected, tailnet: state.tailnet,
      tags: state.tags, deviceCount: state.devices.length, lastSuccessAt: state.lastSuccessAt,
    },
  });
  // The vault entry is itself signed, retained transition proof even if this
  // searchable audit projection fails; retry must not claim the projection succeeded.
  await db.insert(attestations).values(audit);
}

/** Custody grants are authoritative, not the best-effort connector registry. */
export async function inventoryPrincipals(): Promise<string[]> {
  const rows = await db.selectDistinct({ did: vaultDelegationGrants.subject }).from(vaultDelegationGrants).where(and(
    eq(vaultDelegationGrants.grantedTo, CONNECTOR_DID),
    eq(vaultDelegationGrants.status, 'active'),
    like(vaultDelegationGrants.field, `${SECRET_PREFIX}:%`),
  ));
  return rows.map(row => row.did);
}
