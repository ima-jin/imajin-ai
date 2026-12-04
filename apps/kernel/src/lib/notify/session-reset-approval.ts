import { canonicalize, crypto as authCrypto, type Identity } from '@imajin/auth';
import type { OperatorApprovalRow } from '@/src/db';
import { computeApprovalContentHash, type OperatorCountersignFields, type OperatorCountersignature } from './operator-approvals';
import { reachActAsPrincipal } from './reach-approval-authority';

import { SESSION_RESET_DECIDE, SESSION_RESET_CUSTODY_PURPOSE } from './session-reset-contract';
export { isSessionResetApproval } from './session-reset-contract';

/** The plugin's request pin, never a session key or a standing admin grant. */
export function validSessionResetRequest(row: Pick<OperatorApprovalRow,
  'proposalId' | 'source' | 'kind' | 'summary' | 'keysTouched' | 'detail' | 'operatorDid' | 'signerDid' | 'contentHash'>): boolean {
  const detail = row.detail;
  if (!detail || detail.principal !== row.operatorDid || detail.agentDid !== row.signerDid
    || detail.method !== 'sessions.reset' || detail.requiredScope !== 'operator.admin') return false;
  const required = ['commandId', 'agentDid', 'principal', 'loopId', 'expectedSessionId'];
  if (!required.every(key => typeof detail[key] === 'string' && (detail[key] as string).trim().length > 0)) return false;
  if (typeof detail.targetHash !== 'string' || !/^[a-f0-9]{64}$/.test(detail.targetHash)
    || typeof detail.expiresAt !== 'string' || !Number.isFinite(Date.parse(detail.expiresAt))) return false;
  return row.contentHash === computeApprovalContentHash({
    proposalId: row.proposalId, source: row.source, kind: row.kind, summary: row.summary,
    keysTouched: row.keysTouched ?? [], detail,
  });
}

/** A controller role alone is not reset approval authority. No membership fallback. */
export async function sessionResetPrincipal(identity: Identity, principalDid: string): Promise<string | null> {
  if (identity.scope !== 'actor' || identity.subtype !== 'human' || identity.actingFor) return null;
  if (!identity.actingAs) return identity.id === principalDid ? principalDid : null;
  if (await reachActAsPrincipal(identity) !== principalDid) return null;
  const { introspectGrant } = await import('../auth/grants');
  const grant = await introspectGrant({
    agentDid: identity.id, delegatorDid: principalDid, targetDid: principalDid,
    capability: SESSION_RESET_DECIDE,
  });
  return grant.authorized ? principalDid : null;
}

/** Explicit custody only. No stored-key decryption, secret export, or node-key substitution. */
export async function countersignOrgReset(
  principalDid: string, fields: OperatorCountersignFields,
): Promise<OperatorCountersignature | null> {
  try {
    const { getNodeDidFromConfig } = await import('../kernel/node-identity');
    const { fetchPurposeCredential } = await import('../vault/purpose-credential');
    const key = await fetchPurposeCredential(principalDid, await getNodeDidFromConfig(), SESSION_RESET_CUSTODY_PURPOSE);
    return {
      keyId: authCrypto.getPublicKey(key), alg: 'ed25519',
      sig: authCrypto.signSync(canonicalize(fields), key),
    };
  } catch {
    // Vault/provider errors must never reach generic route logging.
    return null;
  }
}
