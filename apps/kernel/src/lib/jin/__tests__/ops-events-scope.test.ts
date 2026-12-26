import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ vault: vi.fn(), effect: vi.fn() }));
vi.mock('../../vault/internal-secret', () => ({ getInternalSecret: mocks.vault }));
vi.mock('@/src/db', () => ({ db: {}, attestations: {} }));
vi.mock('@/src/lib/kernel/corpus-owner', () => ({ resolveCorpusDid: mocks.effect, authorizeCorpusOwner: mocks.effect }));
vi.mock('@/src/lib/github/corpus-credential', () => ({ resolveCorpusGitHubCredential: mocks.effect }));
vi.mock('@/src/lib/auth/grants', () => ({ introspectGrant: mocks.effect }));
vi.mock('@/src/lib/auth/agent-authority', () => ({ resolveAgentAuthority: mocks.effect, resolvePrivateReachAuthority: mocks.effect }));
vi.mock('@/src/lib/jin/session-command-intake', () => ({ ingestSessionCommandFrame: mocks.effect }));
vi.mock('@/src/lib/jin/session-command-authority', () => ({ SessionCommandError: class extends Error {} }));
vi.mock('@/src/lib/notify/backlog', () => ({ getNotificationBacklog: mocks.effect }));
vi.mock('@/src/lib/notify/delivery', () => ({ ackNotificationDelivery: mocks.effect, releaseWsClaimsForDid: mocks.effect }));
vi.mock('@/src/lib/notify/approval-expiry', () => ({ reportApprovalSourceState: mocks.effect }));
vi.mock('@/src/lib/notify/operator-approvals-service', () => ({ markApplied: mocks.effect, attachApprovalOutcome: mocks.effect }));
vi.mock('@/src/lib/auth/attestation-type-registry', () => ({ isRegisteredAttestationType: mocks.effect }));
vi.mock('@/app/auth/api/attestations/attestation-helpers', () => ({
  resolveIssuedAt: mocks.effect, validateNostrKeyBinding: mocks.effect, deriveOriginUrl: mocks.effect,
  resolveEnvelopeFields: mocks.effect, verifyDelegatedAttestation: mocks.effect, validateSupersedesReference: mocks.effect,
}));

const routes = [
  ['/auth/api/internal/corpus/credential', () => import('@/app/auth/api/internal/corpus/credential/route')],
  ['/auth/api/internal/corpus/owner', () => import('@/app/auth/api/internal/corpus/owner/route')],
  ['/auth/api/internal/grants/introspect', () => import('@/app/auth/api/internal/grants/introspect/route')],
  ['/auth/api/internal/verify-delegation', () => import('@/app/auth/api/internal/verify-delegation/route')],
  ['/auth/api/attestations/internal', () => import('@/app/auth/api/attestations/internal/route')],
  ['/jin/api/internal/session-events', () => import('@/app/jin/api/internal/session-events/route')],
  ['/notify/api/internal/ack', () => import('@/app/notify/api/internal/ack/route')],
  ['/notify/api/internal/backlog', () => import('@/app/notify/api/internal/backlog/route')],
  ['/notify/api/internal/release', () => import('@/app/notify/api/internal/release/route')],
  ['/notify/api/internal/operator-approvals/applied', () => import('@/app/notify/api/internal/operator-approvals/applied/route')],
  ['/notify/api/internal/operator-approvals/outcome', () => import('@/app/notify/api/internal/operator-approvals/outcome/route')],
  ['/notify/api/internal/operator-approvals/state', () => import('@/app/notify/api/internal/operator-approvals/state/route')],
] as const;
let scoped: string;
beforeEach(() => {
  scoped = randomBytes(32).toString('hex');
  vi.stubEnv('AUTH_INTERNAL_API_KEY', randomBytes(32).toString('hex'));
  mocks.vault.mockReset().mockImplementation(async (purpose: string) =>
    purpose === 'kernel.ops-events' ? scoped : randomBytes(32).toString('hex'));
  mocks.effect.mockReset().mockImplementation(() => { throw new Error('Unauthorized side effect'); });
});
afterEach(() => vi.unstubAllEnvs());

it.each(routes)('refuses the ops-events token on %s with scoped, internal-key and Bearer header replay', async (path, load) => {
  const route = await load();
  for (const headers of [
    { 'x-ops-events-key': scoped },
    { 'x-internal-key': scoped },
    { authorization: `Bearer ${scoped}` },
  ]) {
    const response = await route.POST(new NextRequest(`http://localhost${path}`, {
      method: 'POST', headers, body: '{}',
    }));
    expect(response.status, path).toBe(401);
    expect(mocks.effect).not.toHaveBeenCalled();
  }
  expect(mocks.vault).not.toHaveBeenCalledWith('kernel.ops-events');
});

function inventory(directory: string, root: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return inventory(file, root);
    const path = relative(root, file).replaceAll('\\', '/');
    return entry.name === 'route.ts' && path.split('/').includes('internal')
      ? [`/${path.slice(0, -'/route.ts'.length)}`] : [];
  });
}

it('keeps replay coverage exhaustive when an internal route is added', () => {
  const root = resolve(import.meta.dirname, '../../../../app');
  expect(inventory(root, root).filter(path => path !== '/jin/api/internal/ops-events').sort())
    .toEqual(routes.map(([path]) => path).sort());
});
