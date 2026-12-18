import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { db, delegationGrants, delegationGrantCapabilities, identities } from '@/src/db';
import type { SlotGrantReference } from './slot-grant-reference';
import { connectionSlot } from './connection-slots';

/** Explicit pins and connection audiences are references, never inferred primary fallback. */
export function referencedSlots(provider: string, pins: Record<string, string> | null,
  audience: SlotGrantReference['audience']): string[] {
  const slots = new Set<string>();
  const add = (value: string) => {
    try { slots.add(connectionSlot(value)); } catch { /* Invalid historical selectors are not slots. */ }
  };
  if (pins?.[provider]) add(pins[provider]);
  if (audience.type === 'dids') {
    const prefixes = [`did:imajin:${provider}-connection:`, `did:imajin:${provider}-installation:`];
    for (const did of audience.values) {
      const prefix = prefixes.find(value => did.startsWith(value));
      if (prefix) add(did.slice(prefix.length));
    }
  }
  return [...slots].sort((a, b) => a.localeCompare(b, 'en'));
}

/** The owner predicate is applied before identity or capability projection. No vault reads. */
export async function listSlotGrants(ownerDid: string, provider: string): Promise<SlotGrantReference[]> {
  const rows = await db.select({
    grant: delegationGrants, name: identities.name, handle: identities.handle,
  }).from(delegationGrants).leftJoin(identities, eq(identities.id, delegationGrants.agentDid)).where(and(
    eq(delegationGrants.delegatorDid, ownerDid), eq(delegationGrants.status, 'active'),
    isNull(delegationGrants.revokedAt), gt(delegationGrants.expiresAt, new Date()),
  ));
  const referenced = rows.map(row => ({
    ...row, slots: referencedSlots(provider, row.grant.connectionPins, row.grant.audience),
  })).filter(row => row.slots.length > 0);
  if (!referenced.length) return [];
  const capabilities = await db.select({
    grantId: delegationGrantCapabilities.grantId, capability: delegationGrantCapabilities.capability,
  }).from(delegationGrantCapabilities).where(and(
    inArray(delegationGrantCapabilities.grantId, referenced.map(row => row.grant.id)),
    eq(delegationGrantCapabilities.status, 'active'), isNull(delegationGrantCapabilities.revokedAt),
  ));
  return referenced.map(({ grant, name, handle, slots }) => ({
    grantId: grant.id, agentDid: grant.agentDid,
    agentName: name || (handle ? `@${handle}` : grant.agentDid),
    capabilities: capabilities.filter(cap => cap.grantId === grant.id).map(cap => cap.capability).sort(),
    expiresAt: grant.expiresAt.toISOString(), audience: grant.audience, slots,
  })).sort((a, b) => a.grantId.localeCompare(b.grantId, 'en'));
}
