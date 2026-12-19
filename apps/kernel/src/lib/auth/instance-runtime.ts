import { and, eq, inArray } from 'drizzle-orm';
import { canonicalize, crypto as authCrypto } from '@imajin/auth';
import { registerInstanceRuntime, type InstanceRuntimeCommand } from '@imajin/bus';
import { applyMlLifecycle, MlProvisioningUnavailable, type ImajinMlHost } from '@imajin/claw-provisioner';
import { db, attestations } from '@/src/db';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import { instanceHistory, requireBusiness } from './instance-registry';
import { instanceEventProof, projectInstance, verifyInstanceEvent, type InstanceState } from './instance-events';
import { getKernelSigningKeyDocument } from './kernel-signing-key';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const RUNTIME_TYPES = ['instance.runtime.succeeded', 'instance.runtime.failed'] as const;

export async function instanceRuntimeHistory(instanceId: string, tx: Transaction | typeof db = db) {
  const rows = await tx.select().from(attestations).where(and(
    eq(attestations.contextType, 'agent.instance'),
    eq(attestations.contextId, instanceId),
    inArray(attestations.type, [...RUNTIME_TYPES]),
  )).orderBy(attestations.issuedAt, attestations.id);
  const document = getKernelSigningKeyDocument();
  const publicKey = document?.keys.find(key => key.kid === document.current)?.publicKey;
  for (const row of rows) {
    const payload = row.payload as Record<string, unknown> | null;
    if (!publicKey || payload?.instanceId !== instanceId
      || row.issuerDid !== `did:imajin:${publicKey.slice(0, 16)}`
      || !authCrypto.verifySync(row.signature, canonicalize({
        subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
        context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
      }), publicKey)) throw new Error('Invalid instance runtime history');
  }
  return rows;
}

function validReceipt(row: Awaited<ReturnType<typeof instanceRuntimeHistory>>[number], event: InstanceRuntimeCommand) {
  const payload = row.payload as Record<string, unknown>;
  return row.subjectDid === event.subject && payload.commandEventId === event.payload.eventId;
}

async function prepareOutcome(event: InstanceRuntimeCommand, outcome: 'succeeded' | 'failed', code?: string) {
  const signer = getNodeSigningIdentity();
  return prepareMechanicalAttestation({
    subjectDid: event.subject, type: `instance.runtime.${outcome}`,
    contextId: event.payload.instanceId, contextType: 'agent.instance',
    payload: {
      commandEventId: event.payload.eventId, commandSequence: event.payload.sequence,
      action: event.type, instanceId: event.payload.instanceId, ownerDid: event.payload.ownerDid,
      agentDid: event.payload.agentDid, target: event.payload.target, template: event.payload.template,
      harness: event.payload.harness, outcome, ...(code ? { code } : {}),
    },
  }, undefined, { issuerDid: signer.senderDid, privateKey: signer.privateKeyHex });
}

/**
 * Desired events are never rewritten into observed state. Use the same business
 * lock as registry transitions: multiple processes cannot overlap side effects,
 * and a delayed start cannot resurrect a stopped/destroyed instance.
 */
export async function executeImajinMl(event: InstanceRuntimeCommand, host?: ImajinMlHost): Promise<void> {
  if (event.payload?.target !== 'imajin-ml') return;
  if (!verifyInstanceEvent(event)) throw new Error('Invalid instance signature');
  await db.transaction(async tx => {
    await requireBusiness(event.payload.ownerDid, tx, true);
    const history = await instanceHistory(event.payload.ownerDid, tx, event.payload.instanceId);
    const latest = projectInstance(history);
    // Only a committed, current command can drive a container.
    if (!latest || latest.payload.eventId !== event.payload.eventId
      || canonicalize(instanceEventProof(latest)) !== canonicalize(instanceEventProof(event))) return;
    const receipts = await instanceRuntimeHistory(event.payload.instanceId, tx);
    if (receipts.some(row => row.type === RUNTIME_TYPES[0] && validReceipt(row, event))) return;
    // Prove signing availability before touching the host. All error text stays
    // out of durable payloads: transports/template resolvers can carry secrets.
    const success = await prepareOutcome(event, 'succeeded');
    const failure = await prepareOutcome(event, 'failed', 'runtime_action_failed');
    const unavailable = await prepareOutcome(event, 'failed', 'provisioning_unavailable');
    let receipt = success;
    try {
      await applyMlLifecycle(event.type.slice('instance.'.length) as InstanceState, event.payload, host);
    } catch (error) {
      receipt = error instanceof MlProvisioningUnavailable ? unavailable : failure;
    }
    await tx.insert(attestations).values(receipt);
  }, { accessMode: 'read write' });
}

/** No credential or speculative Docker connection is adopted at boot. */
export function registerImajinMlRuntime(): void {
  registerInstanceRuntime('imajin-ml', event => executeImajinMl(event));
}
