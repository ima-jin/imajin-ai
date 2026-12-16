import { and, eq, sql } from 'drizzle-orm';
import { emitAttestation } from '@imajin/auth';
import { openClawWakePurpose } from '@imajin/claw-envelope';
import { db, agentProvisions, vaultDelegationGrants, type AgentProvisionRow } from '@/src/db';
import { mintProvisionHookToken } from '@/src/lib/vault/mint';
import { vaultService } from '@/src/lib/vault';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';

export function needsProvisionWakeHook(row: AgentProvisionRow): boolean {
  return row.harness === 'openclaw';
}

/** Caller must already be the verified effective owner; check again under the row lock. */
export function prepareProvisionWakeHook(id: string, ownerDid: string): Promise<{ grantId: string }> {
  return db.transaction(async tx => {
    const [row] = await tx.select().from(agentProvisions).where(eq(agentProvisions.id, id)).for('update');
    if (row?.servingDid !== ownerDid || row.status === 'revoked'
      || (row.bindingStatus && row.bindingStatus !== 'accepted')
      || !row.agentDid || !needsProvisionWakeHook(row)) {
      throw new Error('Provision cannot prepare a wake hook');
    }
    const purpose = openClawWakePurpose(row.agentDid);
    // An agent may have more than one provision record; serialize its shared field too.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${purpose}, 0))`);
    const [existing] = await tx.select().from(vaultDelegationGrants).where(and(
      eq(vaultDelegationGrants.field, purpose), eq(vaultDelegationGrants.subject, ownerDid),
      eq(vaultDelegationGrants.grantedTo, row.agentDid),
      eq(vaultDelegationGrants.status, 'active'),
    )).limit(1);
    if (existing) {
      if (existing.status !== 'active' || existing.purpose !== purpose
        || existing.expiresAt && existing.expiresAt.getTime() <= Date.now()
        || existing.oneTime && existing.consumedAt) throw new Error('Wake grant is unavailable; explicit vault renewal is required');
      return { grantId: existing.id };
    }
    // Never silently rotate an existing field or strand another grant.
    if (await vaultService.get(purpose)) throw new Error('Wake field already exists; explicit vault renewal is required');
    return mintProvisionHookToken({
      field: purpose, purpose, principalDid: ownerDid, agentDid: row.agentDid, tx,
      record: async grantId => {
        await emitAttestation({
          issuer_did: getNodeSigningIdentity().senderDid, subject_did: row.agentDid!,
          type: 'vault.secret.generated', context_id: grantId, context_type: 'agent.provision',
          payload: { purpose, grantId, provisionId: id, ownerDid },
        });
        await tx.update(agentProvisions).set({
          steps: [...row.steps, { step: 'seal_wake_hook', status: 'ok', at: new Date().toISOString() }],
          updatedAt: new Date(),
        }).where(eq(agentProvisions.id, id));
      },
    });
  });
}
