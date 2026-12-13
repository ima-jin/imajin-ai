import { eq } from 'drizzle-orm';
import { crypto } from '@imajin/auth';
import { db, identities } from '@/src/db';
import { getInstance } from '@/src/lib/auth/instance-registry';
import { boxClaimState } from '@/src/lib/auth/box-claims';
import { installHistory } from '@/src/lib/auth/box-install';
import { readTailnetReadiness } from '@/src/lib/auth/box-tailnet-observation';
import { installMessage } from '../../../../../deploy/owner-box/install-contract.mjs';
import type { BoxObservation, BoxSnapshot } from './owner-box';

/** Authority first, then authenticated signed observations; never browser/placement state. */
export async function readOwnerBox(ownerDid: string, id: string): Promise<BoxSnapshot> {
  const { instance } = await getInstance(ownerDid, id);
  const [agent] = await db.select({ publicKey: identities.publicKey, suspendedAt: identities.suspendedAt })
    .from(identities).where(eq(identities.id, instance.agentDid)).limit(1);
  if (!agent || agent.suspendedAt) throw new Error('Box identity unavailable');
  const receipts = await installHistory(id); // validates each kernel countersignature
  const observations: BoxObservation[] = receipts.map(row => {
    const payload = row.payload;
    if (row.contextId !== id || row.subjectDid !== instance.agentDid || payload.instanceId !== id
      || (row.type === 'instance.install.requested' && payload.ownerDid !== ownerDid)) {
      throw new Error('Foreign install observation');
    }
    if (row.type === 'instance.install.step'
      && !crypto.verifySync(String(payload.signature), installMessage(payload), agent.publicKey)) {
      throw new Error('Invalid box observation');
    }
    return { type: row.type, receivedAt: row.issuedAt.getTime(),
      payload: { ...payload, ...(row.type === 'instance.install.requested' ? { requestId: row.id } : {}) } as BoxObservation['payload'] };
  });
  const readiness = await readTailnetReadiness(id);
  return { instance, claim: await boxClaimState(id, ownerDid, instance.agentDid), observations,
    ownerSshReachable: readiness.check?.status === 'passed' };
}
