export const AGENT_CLAIM_PURPOSE = 'agent.owner.claim:v1';
export const IMAJIN_AGENT_DID = /^did:imajin:[A-Za-z0-9_-]{1,128}$/;

export interface AgentClaimChallenge {
  challengeId: string;
  message: string;
  actorDid: string;
  expiresAt: string;
}

/** Both parties consent to the exact same kernel-issued, purpose-separated bytes. */
export function matchesAgentClaim(
  proof: AgentClaimChallenge,
  expected: { agentDid: string; ownerDid: string; actorDid: string },
) {
  const intent = JSON.parse(proof.message);
  return Object.entries({
    purpose: AGENT_CLAIM_PURPOSE, challengeId: proof.challengeId,
    ...expected, expiresAt: proof.expiresAt,
  }).every(([key, value]) => intent[key] === value);
}
