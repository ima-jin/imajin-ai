import { and, eq } from 'drizzle-orm';
import { canonicalize, crypto } from '@imajin/auth';
import { db, attestations } from '@/src/db';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import type { TailnetConfig } from '@/src/lib/vault/tailnet-key';

export type TailnetTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
const CONTEXT = 'agent.instance.tailnet';
const TYPES = ['instance.tailnet.sealed', 'instance.tailnet.observed', 'instance.tailnet.confirmed'] as const;

export async function tailnetHistory(executor: TailnetTransaction | typeof db, instanceId: string) {
  const rows = await executor.select().from(attestations).where(and(
    eq(attestations.contextType, CONTEXT), eq(attestations.contextId, instanceId),
  ));
  const node = getNodeSigningIdentity();
  for (const row of rows) {
    if (!TYPES.includes(row.type as typeof TYPES[number]) || row.issuerDid !== node.senderDid || !crypto.verifySync(row.signature, canonicalize({
      subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
      context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
    }), node.senderPubkey)) throw new Error('Invalid tailnet history');
  }
  return rows;
}

export function latestTailnetConfig(rows: Awaited<ReturnType<typeof tailnetHistory>>) {
  return rows.filter(row => row.type === 'instance.tailnet.sealed')
    .map(row => row.payload as TailnetConfig).sort((a, b) => a.generation - b.generation).at(-1);
}

export async function recordTailnet(tx: TailnetTransaction, instance: { instanceId: string; agentDid: string },
  type: typeof TYPES[number], payload: Record<string, unknown>, id?: string) {
  const node = getNodeSigningIdentity();
  const row = await prepareMechanicalAttestation({
    subjectDid: instance.agentDid, type, contextId: instance.instanceId, contextType: CONTEXT, payload,
  }, id, { issuerDid: node.senderDid, privateKey: node.privateKeyHex });
  await tx.insert(attestations).values(row);
  return row;
}
