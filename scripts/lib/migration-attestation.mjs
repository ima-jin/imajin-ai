import { randomUUID } from 'node:crypto';
import { canonicalize, crypto } from '@imajin/auth';

/** Same mechanical wire shape as the kernel signer, without importing the app or vault. */
export function migrationAttestationSigner(issuerDid, privateKey) {
  return async params => {
    if (!issuerDid || !privateKey) throw new Error('Node signing identity required for connector migration');
    const issuedAt = new Date();
    try {
      const signature = crypto.signSync(canonicalize({
        subject_did: params.subjectDid, type: params.type, context_id: params.contextId,
        context_type: params.contextType, payload: params.payload, issued_at: issuedAt.getTime(),
      }), privateKey);
      return { ...params, id: `att_${randomUUID()}`, issuerDid, signature, issuedAt: issuedAt.toISOString() };
    } catch {
      throw new Error('Node signing failed for connector migration');
    }
  };
}
