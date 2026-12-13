import type { BoxObservation, BoxSnapshot, TemplateStep } from '../owner-box';

export const boxOwner = 'did:imajin:sample-business';
export const boxId = 'inst_samplebox';
export const boxTemplate = `example-org/fictional-box@${'a'.repeat(40)}:templates/sample`;
export function boxFixture(now = Date.now()): BoxSnapshot {
  const steps: TemplateStep[] = [
    { name: 'runtime' },
    { name: 'plugin-health', label: 'Sample plugin connects',
      check: { kind: 'step-status', step: 'plugin-health', maxAgeSeconds: 300 },
      fix: { action: 'instance.redeploy' }, who: 'kernel' },
    { name: 'owner-profile', label: 'Sample owner setup',
      check: { kind: 'step-status', step: 'plugin-health', maxAgeSeconds: 60 },
      fix: { href: '/profile/edit' }, who: 'owner' },
    { name: 'advisory', label: 'Check without a fix',
      check: { kind: 'step-status', step: 'plugin-health', maxAgeSeconds: 60 } },
  ];
  const observation = (step: string, status: string, index: number): BoxObservation => ({
    type: 'instance.install.step', receivedAt: now - 1000 + index,
    payload: { template: boxTemplate, requestId: 'initial', runId: 'sample-run', step, status,
      at: new Date(now - 1000 + index).toISOString() },
  });
  const start = observation('fetch', 'started', 0);
  const declaration = observation('fetch', 'ok', 1); declaration.payload.steps = steps;
  return {
    instance: { instanceId: boxId, ownerDid: boxOwner, agentDid: 'did:imajin:sample-agent', name: 'Sample Box',
      template: boxTemplate, target: 'owner-box', harness: 'openclaw', state: 'created' },
    claim: 'claimed',
    observations: [start, declaration, observation('plugin-health', 'started', 2),
      observation('plugin-health', 'ok', 3), observation('install', 'deployed', 4)],
  };
}
