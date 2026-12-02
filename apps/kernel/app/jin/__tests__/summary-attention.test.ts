import { describe, expect, it } from 'vitest';
import { runLoop } from '@/src/lib/jin/__tests__/runs-fixture';
import { agentNeedsAction, appNeedsAction, approvalNeedsAction, importNeedsAction, runNeedsAction, scopesNeedAction } from '../summary-attention';
import type { OperatorIdentityCard } from '../agent-identity-card';
import type { OperatorApprovalCard } from '../operator-approvals-panel';

describe('presentation-only triage', () => {
  it.each(['failed', 'errored', 'error', 'blocked'])('flags a %s run even after it finishes', state => {
    expect(runNeedsAction(runLoop({ state, finishedAt: '2026-12-01T00:00:00Z' }))).toBe(true);
  });
  it('flags a live blocker, not a completed run', () => {
    expect(runNeedsAction(runLoop({ state: 'waiting', lastEventType: 'loop.blocked' }))).toBe(true);
    expect(runNeedsAction(runLoop({ state: 'completed', finishedAt: '2026-12-01T00:00:00Z' }))).toBe(false);
  });
  it.each([true, false, null])('only known connector failure needs action (%s)', usable => {
    expect(agentNeedsAction({ connectors: [{ usable }] } as OperatorIdentityCard)).toBe(usable === false);
  });
  it('respects server approval actionability and expiry', () => {
    const card = { status: 'pending', detail: null, createdAt: new Date().toISOString() } as OperatorApprovalCard;
    expect(approvalNeedsAction(card)).toBe(true);
    expect(approvalNeedsAction({ ...card, actionable: false })).toBe(false);
    expect(approvalNeedsAction({ ...card, status: 'denied' })).toBe(false);
    expect(approvalNeedsAction({ ...card, detail: { expiresAt: '2000-01-01T00:00:00Z' } })).toBe(false);
  });
  it('flags credential expiry or a missing acknowledgment, not retained revoked history', () => {
    expect(importNeedsAction({ status: 'expired', timeline: [] })).toBe(true);
    expect(importNeedsAction({ status: 'active', timeline: [{ alert: true }] })).toBe(true);
    expect(importNeedsAction({ status: 'revoked', timeline: [] })).toBe(false);
    expect(importNeedsAction({ status: 'active', timeline: [{ alert: false }] })).toBe(false);
  });
  it('flags actionable app provisioning and secret gaps without changing the underlying data', () => {
    const app = { active: true, claimed: true, secrets: [{ status: 'active' }] };
    expect(appNeedsAction(app)).toBe(false);
    expect(appNeedsAction({ ...app, provisionFailed: true })).toBe(true);
    expect(appNeedsAction({ ...app, claimed: false })).toBe(true);
    expect(appNeedsAction({ ...app, secrets: [{ status: 'missing' }] })).toBe(true);
    expect(appNeedsAction({ ...app, active: false, claimed: false })).toBe(false);
    expect(app.secrets).toEqual([{ status: 'active' }]);
  });
  it('flags only outstanding service scope requests', () => {
    expect(scopesNeedAction({ requestedScopes: ['read'], approvedServiceScopes: [] })).toBe(true);
    expect(scopesNeedAction({ requestedScopes: ['read'], approvedServiceScopes: ['read'] })).toBe(false);
  });
});
