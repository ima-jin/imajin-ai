import { canonicalize } from '@imajin/auth';
import { sha256 } from '@noble/hashes/sha2.js';

/** Full approval intent, signed with the human controller's own key. */
export function boxClaimContent(instanceId: string, code: string, ownerDid: string) {
  const codeHash = Array.from(sha256(new TextEncoder().encode(code)), byte => byte.toString(16).padStart(2, '0')).join('');
  return canonicalize({ purpose: 'owner-box.claim', instanceId, codeHash, ownerDid });
}

export const BOX_CLAIM_TTL_MS = 10 * 60 * 1000;

/** Proof of the box's own signing key, separate from the X25519 delivery key. */
export function boxRecipientContent(instanceId: string, boxPublicKey: string, recipientDid: string, publicKey: string) {
  return canonicalize({ purpose: 'owner-box.recipient', instanceId, boxPublicKey, recipientDid, publicKey });
}

export function boxClaimRevokeContent(instanceId: string, claimId: string, ownerDid: string) {
  return canonicalize({ purpose: 'owner-box.claim.revoke', instanceId, claimId, ownerDid });
}
