import { and, eq, sql } from 'drizzle-orm';
import { db, attestations, connectors, vaultDelegationGrants, type ConnectorRow } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { _applyDelegationGrant, deleteFromVault, revokeStaticSecretGrant, sealAndGrantStaticSecret, vaultService } from '@/src/lib/vault';
import { EXTERNAL_MCP_NAMESPACE } from '@/src/lib/vault/field-grammar';
import { getNodeSigningIdentity, getNodeXPrivateKey, isVaultTier1 } from '@/src/lib/vault/sealing';
import { vaultFieldStatusForGrantee } from '@/src/lib/vault/field-status';
import { connectorRegistryId } from './connector-registry-store';
import { generateId } from './id';
import { connectInput, ExternalMcpError, parseExternalMcpCall, POSTMAN_PROVIDER, type ExternalMcpCall } from './external-mcp-policy';
import { forwardPostmanCall } from './external-mcp-transport';
import { reserveExternalMcpCall } from './external-mcp-limits';
import {
  checkMemberStanding as checkStanding, findMemberConnection,
  connectionUnavailable as unavailable, isLiveConnection as live, POSTMAN_CONNECTION,
  type ExternalMcpCaller, type MemberConnectionTarget,
} from './member-connection-gate';
import { authorizeExternalMcpAccess } from './external-mcp-authority';
export type { ExternalMcpCaller } from './member-connection-gate';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockMember(tx: Transaction, did: string) {
  const lockKey = `external-mcp:${did}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
}
const connection = (tx: Pick<Transaction, 'select'>, did: string, target: MemberConnectionTarget = POSTMAN_CONNECTION) =>
  findMemberConnection(tx, did, target.provider, target.binding);
export async function auditMemberConnection(tx: Pick<Transaction, 'insert'>, memberDid: string, orgContextDid: string | null,
  action: 'connected' | 'disconnected' | 'call', extra: Record<string, unknown> = {}, provider = POSTMAN_PROVIDER) {
  await tx.insert(attestations).values(await prepareMechanicalAttestation({
    subjectDid: memberDid, type: 'connector.external-mcp', contextId: memberDid, contextType: 'external-mcp',
    payload: { provider, memberDid, orgContextDid, action, ...extra },
  }));
}
function publicConnection(row: ConnectorRow | undefined, target: MemberConnectionTarget = POSTMAN_CONNECTION) {
  return { provider: target.provider === POSTMAN_PROVIDER ? 'postman' : target.provider,
    connected: !!row && live(row) && (target.binding === undefined || row.upstreamBinding === target.binding),
    orgContextDid: row?.orgContextDid ?? null };
}
export async function externalMcpStatus(memberDid: string, target: MemberConnectionTarget = POSTMAN_CONNECTION) {
  const row = await connection(db, memberDid, target);
  const result = publicConnection(row, target);
  if (result.connected) {
    result.connected = !!row?.sealedKeyField && (await vaultFieldStatusForGrantee(
      row.sealedKeyField, getNodeSigningIdentity().senderDid,
    )) === 'ready';
  }
  return result;
}

/** Immutable fields prevent a failed commit from destroying a prior working seal. */
export function connectExternalMcp(memberDid: string, raw: unknown, target: MemberConnectionTarget = POSTMAN_CONNECTION, appDid?: string) {
  const parsed = connectInput.safeParse(raw);
  if (!parsed.success) throw new ExternalMcpError(400, 'Invalid connection input');
  return persistExternalMcp(memberDid, parsed.data, target, appDid);
}
/** Server-only bundle writer; no public route accepts this larger payload. */
export function sealExternalMcpBundle(memberDid: string, bundle: object, target: MemberConnectionTarget,
  options: { expectedField?: string; loadedByDid: string; permissions?: string[] }) {
  const secret = JSON.stringify(bundle);
  if (Buffer.byteLength(secret) > 262_144) throw new ExternalMcpError(400, 'Remote MCP bundle too large');
  return persistExternalMcp(memberDid, { secret }, target, undefined, options);
}
function persistExternalMcp(memberDid: string, input: { secret: string; orgContextDid?: string }, target: MemberConnectionTarget,
  appDid?: string, options?: { expectedField?: string; loadedByDid: string; permissions?: string[] }) {
  const { secret, orgContextDid } = input;
  if (orgContextDid?.includes(secret)) throw new ExternalMcpError(400, 'Invalid organization context');
  if (JSON.stringify([memberDid, appDid, target]).includes(secret)) throw new ExternalMcpError(400, 'Invalid connection metadata');
  if (isVaultTier1()) throw new ExternalMcpError(409, 'External MCP requires kernel vault custody');
  return db.transaction(async tx => {
    await lockMember(tx, memberDid);
    await checkStanding(tx, memberDid, orgContextDid ?? null);
    const previous = await connection(tx, memberDid, target);
    if (previous?.status === 'removed') throw unavailable();
    if (options?.expectedField && (!previous || !live(previous) || previous.sealedKeyField !== options.expectedField)) {
      throw new ExternalMcpError(409, 'Connection changed; restart the connection flow');
    }
    const node = getNodeSigningIdentity();
    const field = `${EXTERNAL_MCP_NAMESPACE}:${generateId('mcp')}:${memberDid}`;
    const sealed = await sealAndGrantStaticSecret(field, secret, {
      principalDid: memberDid, granteeDid: node.senderDid, purpose: target.scope, tx,
    });
    if (previous?.sealedKeyField) await revokeStaticSecretGrant(previous.sealedKeyField, node.senderDid, tx);
    const connectionId = previous?.id ?? connectorRegistryId(memberDid, target.provider, target.binding ?? 'primary');
    await tx.insert(connectors).values({
      id: connectionId,
      ownerDid: memberDid, provider: target.provider, purpose: 'inference',
      slot: target.binding ?? 'primary', channel: 'external-mcp',
      connectorDid: node.senderDid, sealedKeyField: field, orgContextDid: orgContextDid ?? null,
      upstreamBinding: target.binding ?? null, status: 'active',
      ...(options ? { loadedByDid: options.loadedByDid, loadedAt: new Date() } : {}),
    }).onConflictDoUpdate({
      target: [connectors.ownerDid, connectors.provider, connectors.purpose, connectors.slot],
      set: { sealedKeyField: field, orgContextDid: orgContextDid ?? null, upstreamBinding: target.binding ?? null,
        ...(options ? { loadedByDid: options.loadedByDid, loadedAt: new Date() } : {}),
        status: 'active', revokedAt: null, updatedAt: new Date() },
    });
    await auditMemberConnection(tx, memberDid, orgContextDid ?? null, 'connected', {
      appDid: appDid ?? null,
      ...(options ? { actorDid: options.loadedByDid, permissions: options.permissions ?? [] } : {}),
      ...(target.upstreamId ? {
        upstreamId: target.upstreamId, connectionId, binding: target.binding,
        permissions: target.permissions ?? [],
      } : {}),
    }, target.provider);
    await vaultService.set(sealed.entry);
    if (previous?.sealedKeyField) await deleteFromVault(previous.sealedKeyField);
    return { provider: target.provider === POSTMAN_PROVIDER ? 'postman' : target.provider, connected: true, orgContextDid: orgContextDid ?? null };
  });
}
/** Revoke + signed tombstone, retaining registry, grants and attestation history. */
export function disconnectExternalMcp(memberDid: string, target: MemberConnectionTarget = POSTMAN_CONNECTION, appDid?: string) {
  return db.transaction(async tx => {
    await lockMember(tx, memberDid);
    const row = target.connectionId
      ? (await tx.select().from(connectors).where(and(
        eq(connectors.id, target.connectionId), eq(connectors.ownerDid, memberDid),
        eq(connectors.purpose, 'inference'),
      )).limit(1))[0] : await connection(tx, memberDid, target);
    if (!row?.sealedKeyField) return { disconnected: true };
    await revokeStaticSecretGrant(row.sealedKeyField, getNodeSigningIdentity().senderDid, tx);
    await tx.update(connectors).set({ status: 'revoked', revokedAt: new Date(), updatedAt: new Date() })
      .where(eq(connectors.id, row.id));
    await auditMemberConnection(tx, memberDid, row.orgContextDid, 'disconnected', { appDid: appDid ?? null }, target.provider);
    await deleteFromVault(row.sealedKeyField);
    return { disconnected: true };
  });
}


/** Short custody snapshot, serialized with connect/disconnect only until unseal. */
export function authorizeExternalMcp(
  caller: ExternalMcpCaller, target: MemberConnectionTarget = POSTMAN_CONNECTION, validateCall?: () => void,
) {
  return db.transaction(async tx => {
    await lockMember(tx, caller.memberDid);
    const selected = caller.caller?.actingAs ?? caller.caller?.actingFor;
    if (selected) {
      const lock = `org-held-connection:${selected}`;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
    }
    const { row, custodyId } = await authorizeExternalMcpAccess(tx, caller, target);
    if (!custodyId) throw unavailable();
    // A changed member binding is refused generically before request policy or unseal.
    validateCall?.();
    const node = getNodeSigningIdentity();
    const [custody] = await tx.select().from(vaultDelegationGrants)
      .where(eq(vaultDelegationGrants.id, custodyId)).limit(1).for('update');
    if (!custody || !live(custody) || custody.oneTime) throw unavailable();
    const entry = await vaultService.get(row.sealedKeyField!);
    if (!entry || entry.deleted || entry.senderPubkey !== node.senderPubkey || entry.custodyScheme !== 'delegation-grant') {
      throw unavailable();
    }
    const credential = await _applyDelegationGrant(entry, custody, getNodeXPrivateKey(), node.senderPubkey);
    if (!live(custody)) throw unavailable();
    return { credential, sealedKeyField: row.sealedKeyField!, ownerDid: row.ownerDid, orgContextDid: caller.caller?.actingAs ?? row.orgContextDid };
  });
}

/** No DB transaction or lock spans network I/O. Already-admitted calls may finish after disconnect. */
export async function invokeExternalMcp(caller: ExternalMcpCaller, call: ExternalMcpCall) {
  call = parseExternalMcpCall(call);
  const release = reserveExternalMcpCall(caller.memberDid, caller.appDid);
  try {
    const context = await authorizeExternalMcp(caller);
    let result;
    try { result = { value: await forwardPostmanCall(call, context.credential) }; }
    catch { result = { error: 'External MCP upstream unavailable' as const }; }
    finally { context.credential = ''; }
    // A second short transaction records the admitted attempt, never provider bytes or arguments.
    await db.transaction(tx => auditMemberConnection(tx, context.ownerDid, context.orgContextDid, 'call', {
      actorDid: caller.caller?.actorDid ?? caller.memberDid,
      appDid: caller.appDid ?? null, method: call.method, tool: call.params?.name ?? null,
    }));
    return result;
  } finally {
    release();
  }
}
