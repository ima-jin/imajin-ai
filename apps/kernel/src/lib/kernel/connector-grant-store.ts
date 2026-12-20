import { and, eq } from 'drizzle-orm';
import { db, connectors } from '@/src/db';
import { connectionSlot } from './connection-slots';
import { currentConnectionSlot } from './connector-connection-context';
import type { ConnectionPurpose } from './connection-holding';

export interface ConnectorGrantIdentity {
  provider: string;
  channel: string;
  connectorDid: string;
  purpose?: ConnectionPurpose;
}

/** Registry authority only; never fall back to legacy links on absence or error. */
export async function resolveConnectorRegistryGrant(
  identity: ConnectorGrantIdentity,
  ownerDid: string,
  requiredScope: string,
  slot?: string,
): Promise<boolean> {
  const selected = connectionSlot(slot ?? currentConnectionSlot(identity.provider, ownerDid));
  const rows = await db.select({ scopes: connectors.scopes }).from(connectors).where(and(
    eq(connectors.ownerDid, ownerDid),
    eq(connectors.provider, identity.provider),
    eq(connectors.purpose, identity.purpose ?? 'inference'),
    eq(connectors.channel, identity.channel),
    eq(connectors.connectorDid, identity.connectorDid),
    eq(connectors.slot, selected),
    eq(connectors.status, 'active'),
  ));
  return rows.some(row => Array.isArray(row.scopes) && row.scopes.includes(requiredScope));
}
