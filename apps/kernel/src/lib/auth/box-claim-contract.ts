import { canonicalize } from '@imajin/auth';

/** Full approval intent, signed with the human controller's own key. */
export function boxClaimContent(instanceId: string, code: string, ownerDid: string) {
  return canonicalize({ purpose: 'owner-box.claim', instanceId, code, ownerDid });
}

export const BOX_CLAIM_TTL_MS = 10 * 60 * 1000;
