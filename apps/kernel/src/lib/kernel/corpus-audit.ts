import { db, attestations, systemEvents } from '@/src/db';
import { prepareMechanicalAttestation } from '../auth/emit-mechanical-attestation';
import type { CorpusAccessScope } from './corpus-access-claim';

/** Signed metadata and Record projection commit together before corpus access. */
export async function recordCorpusAccess(input: {
  callerDid: string; memberDid?: string; targetDid: string; tool: string; scope: CorpusAccessScope;
}): Promise<void> {
  const payload = {
    ...input, actorDid: input.callerDid, principal: input.targetDid,
    outcome: 'authorized',
  };
  const attestation = await prepareMechanicalAttestation({
    subjectDid: input.targetDid, type: 'corpus.access',
    contextId: input.targetDid, contextType: 'corpus', payload,
  });
  await db.transaction(async tx => {
    await tx.insert(attestations).values(attestation);
    await tx.insert(systemEvents).values({
      id: `corpus_${attestation.id}`, service: 'corpus', action: 'corpus.access',
      did: input.callerDid, payload: { ...payload, attestationId: attestation.id },
      status: 'success',
    });
  });
}
