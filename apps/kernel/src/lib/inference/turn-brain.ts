import { db, identities } from '@/src/db';
import { eq } from 'drizzle-orm';
import { resolveConnectionPrincipal } from '@/src/lib/kernel/connection-principal';
import { isAgentCapableSubtype } from '@/src/lib/kernel/connection-principal-policy';
import { ExternalMcpError } from '@/src/lib/kernel/external-mcp-policy';
import { resolveTurnSpeaker, type InferenceKeySource } from './turn-speaker';
import { resolveBrain, NoBrainSealedError, NoModelSelectedError, type BrainCredentialContext, type ResolveBrainOptions, type ResolvedBrain } from './brain';
import { hostedInferenceInstance } from './hosted-instance';
import type { ConnectionCaller } from '@/src/lib/kernel/connection-principal-policy';

async function ownBrain(did: string, options?: ResolveBrainOptions) {
  try {
    return await resolveBrain({ ownerDid: did, exclusive: true }, options);
  } catch (error) {
    if (error instanceof NoBrainSealedError || error instanceof NoModelSelectedError
      || (error instanceof ExternalMcpError && error.code === 'connection_not_loaded')) return;
    throw error;
  }
}

async function resolveHostedTurnBrain(
  caller: ConnectionCaller, instance: { ownerDid: string; instanceId: string }, options?: ResolveBrainOptions,
): Promise<ResolvedBrain> {
  // Lifecycle history is not a grant. Recheck live assignment and service
  // restrictions even when the runtime omitted an org selector.
  const principal = await resolveConnectionPrincipal({ ...caller, actingAs: instance.ownerDid }, 'infer');
  const orgContext = 'orgContext' in principal ? principal.orgContext : undefined;
  if (!orgContext?.assignedAgentDid || orgContext.orgDid !== instance.ownerDid) {
    throw new ExternalMcpError(403, 'Hosted inference requires an active organization assignment');
  }
  const brain = await resolveBrain({ orgContext: { ...orgContext, instanceId: instance.instanceId } }, options);
  return { ...brain, actorDid: caller.actorDid, instanceId: instance.instanceId, keySource: 'org' };
}

async function requireActiveInferenceActor(actorDid: string) {
  const [actor] = await db.select().from(identities).where(eq(identities.id, actorDid)).limit(1);
  if (!actor || actor.suspendedAt) throw new ExternalMcpError(403, 'Inference identity unavailable', 'identity_inactive');
  return actor;
}

/** Credential priority is DID-major: requested model selection never outranks a relationship. */
export async function resolveTurnBrain(context: BrainCredentialContext, options?: ResolveBrainOptions): Promise<ResolvedBrain> {
  const caller = context.caller ?? { actorDid: context.ownerDid! };
  const instance = await hostedInferenceInstance(caller);
  if (instance) return resolveHostedTurnBrain(caller, instance, options);
  // Preserve the canonical live assignment/service gate before touching any key.
  const principal = await resolveConnectionPrincipal(caller, 'infer');
  const orgContext = 'orgContext' in principal ? principal.orgContext : undefined;
  const actor = await requireActiveInferenceActor(caller.actorDid);
  if (!isAgentCapableSubtype(actor.subtype)) {
    return { ...await resolveBrain({ ...principal, exclusive: true }, options), actorDid: caller.actorDid };
  }
  const speaker = await resolveTurnSpeaker(context.turn?.reference, caller, orgContext?.orgDid);
  const attributed = (brain: ResolvedBrain, keySource: InferenceKeySource): ResolvedBrain => ({
    ...brain, ...speaker, keySource, actorDid: caller.actorDid,
  });
  if (speaker) {
    const personal = await ownBrain(speaker.speakerDid, options);
    if (personal) return attributed(personal, 'speaker_personal');
  }
  const own = await ownBrain(caller.actorDid, options);
  if (own) return attributed(own, 'agent_own');
  if (orgContext && speaker) {
    try {
      const granted = await resolveBrain({ orgContext: {
        memberDid: speaker.speakerDid, orgDid: orgContext.orgDid,
      } }, options);
      return attributed(granted, 'speaker_org_grant');
    } catch (error) {
      // Only absence of the speaker's entitlement permits the existing org lane.
      if (!(error instanceof ExternalMcpError)
        || !['org_grant_required', 'org_membership_required'].includes(error.code ?? '')) throw error;
    }
  }
  // No arbitrary owner/registrant fallback: org custody retains its own live authorization.
  if (orgContext) return attributed(await resolveBrain({ orgContext }, options), 'org');
  throw new NoBrainSealedError([caller.actorDid], []);
}
