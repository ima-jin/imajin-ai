/** Fictional template declaration; no deployment or private-repository content. */
export const fictionalSteps = [
  { name: 'runtime' },
  { name: 'health', label: 'Sample gateway responds',
    check: { kind: 'step-status', step: 'health', maxAgeSeconds: 300 },
    who: 'kernel', fix: { action: 'instance.redeploy' } },
  { name: 'profile', label: 'Sample owner profile',
    who: 'owner', fix: { href: '/profile/edit' } },
  { name: 'review', who: 'did:imajin:sample-operator', fix: { href: 'https://example.com/setup' } },
];
