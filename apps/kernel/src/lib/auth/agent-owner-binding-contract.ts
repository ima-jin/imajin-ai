import { canonicalize } from '@imajin/auth';

export interface OwnerBindingIntent {
  action: 'bind' | 'revoke';
  agentDid: string;
  ownerDid: string;
  harness: 'openclaw' | 'nanoclaw';
}

/** Domain-separated, effective-owner-bound wish; no authority comes from a selector. */
export function ownerBindingContent(intent: OwnerBindingIntent) {
  return canonicalize({ purpose: 'agent.owner-binding:v1', ...intent });
}

/** A binding-only genesis, not a template that a provisioner should execute. */
export const EXISTING_AGENT_TEMPLATE = 'existing-agent';
