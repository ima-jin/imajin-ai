import { eq } from 'drizzle-orm';
import { db, agentProvisions } from '@/src/db';
import { instanceBindings } from './instance-bindings';

/** An existing provision, including retirement or ambiguity, is authoritative. */
export async function resolveStoredAgentOwner(agentDid: string, reader: Pick<typeof db, 'select'> = db) {
  const provisions = await reader.select().from(agentProvisions).where(eq(agentProvisions.agentDid, agentDid));
  if (provisions.length) {
    const [provision] = provisions;
    return provisions.length === 1 && !provision.revokedAt && provision.status !== 'revoked'
      && (!provision.bindingStatus || provision.bindingStatus === 'accepted')
      ? { ownerDid: provision.servingDid, employeeDid: provision.employeeDid } : null;
  }
  const bindings = await instanceBindings({ agentDid }, reader, true);
  return bindings.length === 1 ? { ownerDid: bindings[0].ownerDid, employeeDid: null } : null;
}
