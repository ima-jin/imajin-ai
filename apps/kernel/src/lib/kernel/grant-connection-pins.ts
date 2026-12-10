import { scopeEntry } from '@imajin/auth/scope-vocabulary';
import { connectionSlot } from './connection-slots';

export type ConnectionPins = Record<string, string>;

export class ConnectionPinError extends Error {
  constructor(message: string, readonly status = 403) {
    super(message);
    this.name = 'ConnectionPinError';
  }
}

export function grantScopeProvider(capability: string): string | undefined {
  return scopeEntry(capability)?.connector ?? undefined;
}

/** Pins are identifiers, never labels, and cannot confer a provider capability. */
export async function validateConnectionPins(
  ownerDid: string, capabilities: readonly string[], value: unknown,
  executor?: Pick<typeof import('@/src/db').db, 'select'>,
): Promise<ConnectionPins | null> {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ConnectionPinError('connectionPins must be a provider-to-slot object', 400);
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return null;
  const providers = new Set(capabilities.map(grantScopeProvider));
  const pins = entries.map(([provider, slot]) => {
    if (!providers.has(provider)) {
      throw new ConnectionPinError(`connectionPins: no granted scope for ${provider}`, 400);
    }
    if (typeof slot !== 'string') throw new ConnectionPinError('connectionPins: slot must be a string', 400);
    try { connectionSlot(slot); } catch {
      throw new ConnectionPinError('connectionPins: invalid connection slot', 400);
    }
    return [provider, slot] as const;
  });
  await Promise.all(pins.map(([provider, slot]) => requirePinnedConnection(ownerDid, provider, slot, executor)));
  return Object.fromEntries(pins);
}

/** No legacy-primary exception: an explicit pin always requires a live slot. */
async function requirePinnedConnection(
  ownerDid: string, provider: string, slot: string,
  executor?: Pick<typeof import('@/src/db').db, 'select'>,
) {
  const { readConnectorRegistration } = await import('./connector-registry-store');
  const row = await readConnectorRegistration(ownerDid, provider, slot, 'inference', executor);
  if (row?.ownerDid !== ownerDid || row.provider !== provider || row.slot !== slot
    || row.status !== 'active' || row.revokedAt || row.orgSuspendedAt
    || (row.expiresAt && row.expiresAt.getTime() <= Date.now())) {
    throw new ConnectionPinError(`connection_pin_unavailable: ${provider}/${slot} is missing or inactive; no fallback is permitted`);
  }
}

/**
 * The existing transports have no caller-selected delegation-grant id. Apply
 * every applicable live provider pin, rather than picking an arbitrary grant
 * or allowing an unpinned sibling to widen a pinned grant.
 */
export async function resolveGrantConnectionPin(
  ownerDid: string, agentDid: string | undefined, provider: string, selector?: unknown,
): Promise<string | undefined> {
  if (!agentDid || agentDid === ownerDid) return undefined;
  const { and, eq, gt, inArray, isNull } = await import('drizzle-orm');
  const { db, delegationGrants, delegationGrantCapabilities } = await import('@/src/db');
  const grants = await db.select().from(delegationGrants).where(and(
    eq(delegationGrants.delegatorDid, ownerDid), eq(delegationGrants.agentDid, agentDid),
    eq(delegationGrants.status, 'active'), isNull(delegationGrants.revokedAt),
    gt(delegationGrants.expiresAt, new Date()),
  ));
  const pinned = grants.filter(grant => {
    const pins = grant.connectionPins;
    if (pins === null || pins === undefined) return false;
    if (typeof pins !== 'object' || Array.isArray(pins)) {
      throw new ConnectionPinError('connection_pin_invalid: stored grant pins are invalid');
    }
    return Object.hasOwn(pins, provider);
  });
  if (pinned.length === 0) return undefined;
  const capabilities = await db.select().from(delegationGrantCapabilities).where(and(
    inArray(delegationGrantCapabilities.grantId, pinned.map(grant => grant.id)),
    eq(delegationGrantCapabilities.status, 'active'),
  ));
  const applicable = new Set(capabilities.filter(cap => grantScopeProvider(cap.capability) === provider).map(cap => cap.grantId));
  const slots = new Set(pinned.filter(grant => applicable.has(grant.id)).map(grant => grant.connectionPins![provider]));
  if (slots.size === 0) {
    throw new ConnectionPinError('connection_pin_capability_revoked: no active provider capability on the pinned grant');
  }
  if (slots.size !== 1) throw new ConnectionPinError('connection_pin_conflict: live grants pin different slots for this provider');
  const [pin] = slots;
  if (typeof pin !== 'string') throw new ConnectionPinError('connection_pin_invalid: stored grant pin is invalid');
  try { connectionSlot(pin); } catch {
    throw new ConnectionPinError('connection_pin_invalid: stored grant pin is invalid');
  }
  if (selector !== undefined && selector !== pin) {
    throw new ConnectionPinError(`connection_pin_mismatch: grant permits only ${provider}/${pin}`);
  }
  await requirePinnedConnection(ownerDid, provider, pin);
  return pin;
}
