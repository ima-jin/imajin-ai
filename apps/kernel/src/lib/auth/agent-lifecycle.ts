import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import {
  db, identities, identityMembers, agentProvisions, attestations, identityChains,
  tokens, registryApps, oauthRefreshTokens, delegationGrants, challenges,
} from '@/src/db';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import { revokeGrant } from './grants';
import { AgentLifecycleError } from './agent-lifecycle-error';
import { forEachSequential } from '@/src/lib/async/sequential';
export { AgentLifecycleError } from './agent-lifecycle-error';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** '~' is forbidden in public handles; the full DID digest makes retries deterministic. */
export function revokedAgentHandle(did: string): string {
  return `~revoked-${createHash('sha256').update(did).digest('hex')}`;
}

async function ownedAgent(tx: Transaction, did: string, ownerDid: string) {
  const [agent] = await tx.select().from(identities).where(and(
    eq(identities.id, did), eq(identities.scope, 'actor'), inArray(identities.subtype, ['agent', 'presence']),
  )).limit(1).for('update');
  if (!agent) throw new AgentLifecycleError('Agent not found', 404);
  // Provisions are canonical for org agents; a membership must not override them.
  const provisions = await tx.select().from(agentProvisions).where(eq(agentProvisions.agentDid, did));
  if (provisions.length > 0) {
    if (provisions.some(row => row.servingDid !== ownerDid)) {
      throw new AgentLifecycleError('Only the owning DID may manage this agent', 403);
    }
  } else {
    const memberships = await tx.select().from(identityMembers).where(and(
      eq(identityMembers.identityDid, did), eq(identityMembers.role, 'owner'),
    ));
    // Retained ownership still permits inspection/retry after revocation.
    if (!memberships.some(row => row.memberDid === ownerDid && (!row.removedAt || agent.suspendedAt))) {
      throw new AgentLifecycleError('Agent not found or not owned by you', 404);
    }
    if (memberships.some(row => row.memberDid !== ownerDid && !row.removedAt)) {
      throw new AgentLifecycleError('Agent has another owner', 409);
    }
  }
  return agent;
}

export const AGENT_HISTORY_REASON = 'Delete unavailable: this agent has authentication or signed history. Revoke it to release its handle; its DID and history are retained.';

/**
 * Include expired/revoked evidence, signatures as a third party, app credentials,
 * delegated messages and loop receipts, not just attestations issued by the agent.
 * Genesis alone is removable; no other signed record is ever deleted.
 */
async function hasAgentHistory(tx: Transaction, did: string): Promise<boolean> {
  const aliases = sql`SELECT ${did} UNION SELECT dfos_did FROM auth.identity_chains WHERE did = ${did}`;
  const rows = await tx.select({ used: sql<boolean>`(
      EXISTS (SELECT 1 FROM auth.tokens WHERE identity_id = ${did})
      OR EXISTS (SELECT 1 FROM auth.devices WHERE did = ${did})
      OR EXISTS (SELECT 1 FROM auth.challenges WHERE identity_id = ${did} AND used_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM auth.attestations
        WHERE issuer_did = ${did} OR subject_did = ${did} OR delegator_did = ${did})
      OR EXISTS (SELECT 1 FROM auth.attestation_signatures WHERE signer_did = ${did})
      OR EXISTS (SELECT 1 FROM auth.identity_chains
        WHERE did = ${did} AND (jsonb_array_length(log) > 1 OR is_deleted OR key_count > 1))
      OR EXISTS (SELECT 1 FROM auth.delegation_grants
        WHERE agent_did = ${did} OR delegator_did = ${did})
      OR EXISTS (SELECT 1 FROM auth.oauth_refresh_tokens WHERE user_did = ${did})
      OR EXISTS (SELECT 1 FROM registry.apps WHERE app_did = ${did})
      OR EXISTS (SELECT 1 FROM chat.messages_v2 WHERE from_did = ${did} OR composed_by = ${did})
      OR EXISTS (SELECT 1 FROM chat.public_keys WHERE did = ${did})
      OR EXISTS (SELECT 1 FROM kernel.loop_events
        WHERE issuer = ${did} OR publisher_did = ${did} OR principal = ${did})
      OR EXISTS (SELECT 1 FROM kernel.surface_lease WHERE issuer = ${did} OR principal = ${did})
      OR EXISTS (SELECT 1 FROM inference.attestations WHERE owner_did = ${did})
      OR EXISTS (SELECT 1 FROM usage.incurred WHERE agent_did = ${did} OR principal_did = ${did})
      OR EXISTS (SELECT 1 FROM relay.relay_identity_chains
        WHERE did IN (${aliases}) AND jsonb_array_length(log) > 1)
      OR EXISTS (SELECT 1 FROM relay.relay_documents WHERE signer_did IN (${aliases}))
      OR EXISTS (SELECT 1 FROM relay.relay_public_credentials WHERE issuer_did IN (${aliases}))
      OR EXISTS (SELECT 1 FROM relay.relay_revocations WHERE issuer_did IN (${aliases}))
      OR EXISTS (SELECT 1 FROM relay.relay_countersignatures WHERE witness_did IN (${aliases}))
    )` }).from(sql`(SELECT 1) AS lifecycle_check`);
  return rows[0]?.used !== false;
}

export function agentDeletionStatus(did: string, ownerDid: string) {
  return db.transaction(async tx => {
    const agent = await ownedAgent(tx, did, ownerDid);
    const used = await hasAgentHistory(tx, did);
    const provisions = await tx.select({ employeeDid: agentProvisions.employeeDid }).from(agentProvisions)
      .where(eq(agentProvisions.agentDid, did));
    return {
      did, handle: agent.handle, revoked: Boolean(agent.suspendedAt && agent.handle === revokedAgentHandle(did)),
      employeeDid: provisions.length === 1 ? provisions[0].employeeDid : null,
      hardDeleteAllowed: !used, deleteUnavailableReason: used ? AGENT_HISTORY_REASON : null,
    };
  });
}

export async function revokeAgent(did: string, ownerDid: string, actorDid = ownerDid) {
  // Authorize before touching any grants. Each grant uses its canonical signed revoke rail.
  await db.transaction(tx => ownedAgent(tx, did, ownerDid));
  const grants = await db.select({ id: delegationGrants.id, delegatorDid: delegationGrants.delegatorDid })
    .from(delegationGrants).where(and(eq(delegationGrants.agentDid, did), eq(delegationGrants.status, 'active')));
  await forEachSequential(grants, async grant => {
    const result = await revokeGrant({ grantId: grant.id, requestedBy: grant.delegatorDid, actorDid });
    if ('error' in result) throw new AgentLifecycleError('Could not revoke agent grant; retry revocation', 503);
  });
  return db.transaction(async tx => {
    const agent = await ownedAgent(tx, did, ownerDid);
    const handle = revokedAgentHandle(did);
    if (agent.suspendedAt && agent.handle === handle) return { revoked: true, did, handle };
    const now = new Date();
    const audit = await prepareMechanicalAttestation({
      subjectDid: did, type: 'agent.revoked', contextId: did, contextType: 'identity',
      payload: { ownerDid, actorDid, previousHandle: agent.handle, handle },
    });
    await tx.update(identities).set({ handle, suspendedAt: agent.suspendedAt ?? now, updatedAt: now })
      .where(eq(identities.id, did));
    await tx.update(identityMembers).set({ removedAt: now }).where(and(
      or(eq(identityMembers.identityDid, did), eq(identityMembers.memberDid, did)), isNull(identityMembers.removedAt),
    ));
    await tx.update(tokens).set({ revokedAt: now }).where(and(eq(tokens.identityId, did), isNull(tokens.revokedAt)));
    await tx.update(oauthRefreshTokens).set({ revokedAt: now })
      .where(and(eq(oauthRefreshTokens.userDid, did), isNull(oauthRefreshTokens.revokedAt)));
    await tx.update(registryApps).set({ status: 'revoked', revokedAt: now, updatedAt: now })
      .where(eq(registryApps.appDid, did));
    await tx.update(agentProvisions).set({ status: 'revoked', revokedAt: now, updatedAt: now })
      .where(eq(agentProvisions.agentDid, did));
    await tx.insert(attestations).values(audit);
    return { revoked: true, did, handle };
  });
}

export async function hardDeleteAgent(did: string, ownerDid: string, actorDid = ownerDid) {
  // Reject unrelated callers before acquiring the history-admission locks.
  await db.transaction(tx => ownedAgent(tx, did, ownerDid));
  return db.transaction(async tx => {
    // Rare destructive operator action. Serialize admission with evidence inserts,
    // including tables without an identity FK; row locking alone cannot protect absence.
    await tx.execute(sql`LOCK TABLE auth.identities, auth.identity_members, auth.agent_provisions,
      auth.tokens, auth.attestations, auth.attestation_signatures, auth.identity_chains,
      auth.delegation_grants, auth.oauth_refresh_tokens, registry.apps,
      auth.devices, auth.challenges, chat.messages_v2, chat.public_keys,
      kernel.loop_events, kernel.surface_lease, inference.attestations, usage.incurred,
      relay.relay_identity_chains, relay.relay_documents, relay.relay_public_credentials,
      relay.relay_revocations, relay.relay_countersignatures
      IN SHARE ROW EXCLUSIVE MODE`);
    await ownedAgent(tx, did, ownerDid);
    if (await hasAgentHistory(tx, did)) throw new AgentLifecycleError(AGENT_HISTORY_REASON, 409);
    const audit = await prepareMechanicalAttestation({
      subjectDid: did, type: 'agent.deleted', contextId: did, contextType: 'identity',
      payload: { ownerDid, actorDid, reason: 'zero-signed-history' },
    });
    // #3472's sole hard-delete exception: bootstrap identity, genesis and links.
    await tx.delete(challenges).where(eq(challenges.identityId, did));
    await tx.delete(identityChains).where(eq(identityChains.did, did));
    await tx.delete(identityMembers).where(or(eq(identityMembers.identityDid, did), eq(identityMembers.memberDid, did)));
    // Retain provisioning attempt/history without a dangling live identity binding.
    await tx.update(agentProvisions).set({ status: 'deleted', agentDid: null, updatedAt: new Date() })
      .where(eq(agentProvisions.agentDid, did));
    await tx.delete(identities).where(eq(identities.id, did));
    await tx.insert(attestations).values(audit);
    return { deleted: true, did };
  });
}
