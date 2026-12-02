import type { LoopJson } from '@/src/lib/loops/serialize';
import { isBlockedLoop } from '@/src/lib/jin/runs-lane';
import type { OperatorIdentityCard } from './agent-identity-card';
import { isApprovalActionable } from '@/src/lib/notify/approval-attention';
import type { OperatorApprovalCard } from './operator-approvals-panel';

export function runNeedsAction(loop: LoopJson): boolean {
  return isBlockedLoop(loop) || ['failed', 'errored', 'error', 'blocked'].includes(loop.state.toLowerCase());
}

export function agentNeedsAction(card: OperatorIdentityCard): boolean {
  return card.connectors.some(connector => connector.usable === false);
}

export function approvalNeedsAction(card: OperatorApprovalCard): boolean {
  return card.actionable ?? isApprovalActionable({ ...card, nativeDecision: Boolean(card.sessionBinding) });
}

export function importNeedsAction(card: { status: string; timeline: { alert?: boolean }[] }): boolean {
  return card.status === 'expired' || card.timeline.some(event => event.alert);
}

export function appNeedsAction(app: {
  active: boolean; claimed: boolean; provisionFailed?: boolean; secrets: { status: string }[];
}): boolean {
  return Boolean(app.provisionFailed) || (app.active && (!app.claimed || app.secrets.some(secret => secret.status === 'missing')));
}

export function scopesNeedAction(app: { requestedScopes: string[]; approvedServiceScopes: string[] }): boolean {
  return app.requestedScopes.some(scope => !app.approvedServiceScopes.includes(scope));
}
