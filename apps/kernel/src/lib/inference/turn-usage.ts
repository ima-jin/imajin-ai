import type { ResolvedBrain } from './brain';
import type { TurnAttribution } from './turn-speaker';

/** Project identifiers only; never spread a credential-bearing brain into a usage record. */
export function turnUsageAttribution(brain: ResolvedBrain): TurnAttribution & { instanceId?: string } {
  return {
    ...(brain.instanceId ? { instanceId: brain.instanceId } : {}),
    ...(brain.speakerDid ? { speakerDid: brain.speakerDid } : {}),
    ...(brain.speakerReferenceId ? { speakerReferenceId: brain.speakerReferenceId } : {}),
    keySource: brain.keySource ?? (brain.orgUsage ? 'org' : 'agent_own'),
  };
}
