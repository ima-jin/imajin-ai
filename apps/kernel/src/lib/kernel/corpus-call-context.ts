/** Verified caller context only; never populated from corpus tool arguments. */
import type { Identity } from '@imajin/auth';
import type { CorpusAccessScope } from './corpus-access-claim';

export interface CorpusCallContext {
  tool?: string;
  /** Authenticated signer, distinct from a human's acting-as identity. */
  actorDid?: string;
  /** Verified agent principal; its scoped delegation is checked at the owner boundary. */
  memberDid?: string;
  /** Internal layered-search marker: source is a filter, not an owner selector. */
  searchLayer?: boolean;
}

/** Optional argument tuple preserves existing personal dashboard call shapes. */
export function corpusSessionContext(identity: Identity): [] | [CorpusCallContext] {
  if (identity.actingFor) return [{ actorDid: identity.id, memberDid: identity.actingFor }];
  return identity.actingAs ? [{ actorDid: identity.id }] : [];
}

/** Assignment selects a principal; only a live scoped grant delegates its authority. */
export async function corpusDelegationAllows(
  actorDid: string, memberDid: string | undefined, targetDid: string, scope: CorpusAccessScope,
): Promise<boolean> {
  if (!memberDid) return true;
  const { introspectGrant } = await import('../auth/grants');
  return (await introspectGrant({ agentDid: actorDid, delegatorDid: memberDid, targetDid, capability: scope })).authorized;
}
