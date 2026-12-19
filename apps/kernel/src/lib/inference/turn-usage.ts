import type { ResolvedBrain } from './brain';
import type { TurnAttribution } from './turn-speaker';
import { recordInferenceUsage } from './usage-ledger';
import type { CompletionsRequestMetadata } from './completions/types';

/** Transport failures are incurred attempts too; refusals never reach this function. */
export async function recordHostedInferenceFailure(brain: ResolvedBrain, meta: CompletionsRequestMetadata) {
  if (!brain.instanceId) return;
  await recordInferenceUsage({
    ...meta, ...turnUsageAttribution(brain), principalDid: brain.credentialDid,
    agentDid: brain.actorDid ?? meta.agentDid, provider: brain.connector, model: brain.modelId, status: 'error',
    metadata: { orgDid: brain.credentialDid },
  });
}

/** Project identifiers only; never spread a credential-bearing brain into a usage record. */
export function turnUsageAttribution(brain: ResolvedBrain): TurnAttribution & { instanceId?: string } {
  return {
    ...(brain.instanceId ? { instanceId: brain.instanceId } : {}),
    ...(brain.speakerDid ? { speakerDid: brain.speakerDid } : {}),
    ...(brain.speakerReferenceId ? { speakerReferenceId: brain.speakerReferenceId } : {}),
    keySource: brain.keySource ?? (brain.orgUsage ? 'org' : 'agent_own'),
  };
}
