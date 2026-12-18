import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createOrgGrantHarness } from '../../auth/__tests__/org-grant-harness';
import { delegationGrants, delegationGrantCapabilities } from '@/src/db/schemas/auth';

const fixture = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'), get db() { return fixture.db; },
}));
import { listSlotGrants, referencedSlots } from '../slot-grants';

let harness: Awaited<ReturnType<typeof createOrgGrantHarness>>;
beforeAll(async () => {
  harness = await createOrgGrantHarness();
  fixture.db = harness.db;
  await harness.client.query('INSERT INTO auth.identities (id, public_key, scope, name) VALUES ($1, $2, $3, $4)',
    ['did:agent', 'public-fixture', 'actor', 'Artifact Jin']);
  const now = Date.now();
  await harness.db.insert(delegationGrants).values([
    { id: 'personal', delegatorDid: 'did:human', connectionPins: { github: 'work' } },
    { id: 'org', delegatorDid: 'did:org', connectionPins: { github: 'work' } },
    { id: 'audience', delegatorDid: 'did:org', audience: { type: 'dids' as const, values: ['did:imajin:github-installation:primary'] } },
    { id: 'other', delegatorDid: 'did:other', connectionPins: { github: 'work' } },
    { id: 'expired', delegatorDid: 'did:org', connectionPins: { github: 'work' }, expiresAt: new Date(now - 1000) },
    { id: 'revoked', delegatorDid: 'did:org', connectionPins: { github: 'work' }, status: 'revoked' },
    { id: 'revokedAt', delegatorDid: 'did:org', connectionPins: { github: 'work' }, revokedAt: new Date(now) },
    { id: 'unbound', delegatorDid: 'did:org' },
  ].map(row => ({
    agentDid: 'did:agent', audience: { type: 'all' as const }, expiresAt: new Date(now + 3600000), ...row,
  })));
  await harness.db.insert(delegationGrantCapabilities).values([
    { id: 'c1', grantId: 'org', capability: 'github:read' },
    { id: 'c2', grantId: 'org', capability: 'github:write', status: 'revoked' },
    { id: 'c3', grantId: 'personal', capability: 'github:read' },
    { id: 'c4', grantId: 'org', capability: 'messages:write', revokedAt: new Date(now) },
  ]);
}, 30000);
afterAll(async () => { await harness.close(); });

it.each([['did:human', ['personal']], ['did:org', ['audience', 'org']]])(
  'projects only live references belonging to %s', async (owner, ids) => {
    const rows = await listSlotGrants(owner, 'github');
    expect(rows.map(row => row.grantId)).toEqual(ids);
    expect(rows.every(row => row.agentName === 'Artifact Jin' && row.agentDid === 'did:agent')).toBe(true);
    expect(rows.every(row => Date.parse(row.expiresAt) > Date.now())).toBe(true);
    if (owner === 'did:org') expect(rows.find(row => row.grantId === 'org')?.capabilities).toEqual(['github:read']);
  },
);
it('has no primary or cross-provider fallback', async () => {
  expect(await listSlotGrants('did:org', 'google')).toEqual([]);
  expect(await listSlotGrants('did:missing', 'github')).toEqual([]);
});
it('recognizes exact OAuth and installation audiences, deduplicates pins and rejects malformed selectors', () => {
  expect(referencedSlots('github', { github: 'work', google: 'other' }, { type: 'dids', values: [
    'did:imajin:github-connection:work', 'did:imajin:github-installation:primary',
    'did:imajin:google-connection:foreign', 'did:imajin:github-connection:../bad',
    'did:imajin:github-connection:work:extra',
  ] })).toEqual(['primary', 'work']);
  expect(referencedSlots('github', { github: 'Bad' }, { type: 'all' })).toEqual([]);
});
it('falls back to handle, then DID, without hiding a grant to an unknown agent', async () => {
  await harness.db.insert(delegationGrants).values({
    id: 'unknown-agent', delegatorDid: 'did:unknown-owner', agentDid: 'did:external',
    audience: { type: 'all' }, connectionPins: { github: 'work' }, expiresAt: new Date(Date.now() + 3600000),
  });
  expect((await listSlotGrants('did:unknown-owner', 'github'))[0].agentName).toBe('did:external');
  await harness.client.query('INSERT INTO auth.identities (id, public_key, scope, handle) VALUES ($1, $2, $3, $4)',
    ['did:external', 'external-public-fixture', 'actor', 'external']);
  expect((await listSlotGrants('did:unknown-owner', 'github'))[0].agentName).toBe('@external');
});
