export interface SlotGrantReference {
  grantId: string;
  agentDid: string;
  agentName: string;
  capabilities: string[];
  expiresAt: string;
  audience: { type: 'all' } | { type: 'dids'; values: string[] };
  slots: string[];
}

export function slotGrantHref(grantId: string): string {
  return `/auth/agents#grant-${encodeURIComponent(grantId)}`;
}
