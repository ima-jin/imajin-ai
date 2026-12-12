import { canonicalize } from '@imajin/auth';
import { sha256 } from '@noble/hashes/sha2.js';

/** Full approval intent, signed with the human controller's own key. */
export function boxClaimContent(instanceId: string, code: string, ownerDid: string) {
  const codeHash = Array.from(sha256(new TextEncoder().encode(code)), byte => byte.toString(16).padStart(2, '0')).join('');
  return canonicalize({ purpose: 'owner-box.claim', instanceId, codeHash, ownerDid });
}

export const BOX_CLAIM_TTL_MS = 10 * 60 * 1000;
