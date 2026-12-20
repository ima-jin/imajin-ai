import { beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProfileViewProps } from '../../../lib/types';
const h = vi.hoisted(() => ({ membership: vi.fn() }));
vi.mock('../../../lib/profile-data', () => ({ getForestConfig: async () => null, getViewerMembership: h.membership }));
vi.mock('../../../lib/profile-utils', () => ({ formatMemberSince: () => '2026' }));
vi.mock('../../ProfileWidgets', () => ({ ProfileWidgets: () => null }));
vi.mock('../../ScopeHeader', () => ({ ScopeHeader: () => null }));
vi.mock('../../ServiceLinks', () => ({ ServiceLinks: () => null }));
vi.mock('../../BusinessDetails', () => ({ BusinessDetails: () => null }));
vi.mock('../../MemberList', () => ({ MemberList: () => null }));
vi.mock('../../StubActions', () => ({ StubActions: () => null }));
vi.mock('../../StubGallery', () => ({ StubGallery: () => null }));
import { BusinessProfile } from '../BusinessProfile';
const props: ProfileViewProps = {
  profile: { did: 'did:imajin:business', displayName: 'Business', createdAt: '2026-01-01', claimStatus: 'claimed' },
  identity: { scope: 'business', subtype: null, tier: 'established', chainVerified: true },
  viewer: { viewerDid: 'did:imajin:human', isSelf: false, isConnected: false, isFollowing: false },
  counts: { followers: 0, following: 0, connections: 0 }, links: [], serviceApps: [], registryApps: [],
};
beforeEach(() => vi.clearAllMocks());
it.each(['owner', 'admin', 'member'])('links %s to the selected business Agents page', async role => {
  h.membership.mockResolvedValue(role);
  const html = renderToStaticMarkup(await BusinessProfile(props));
  expect(html).toContain('/auth/agents/instances?orgDid=did%3Aimajin%3Abusiness');
  expect(html).toContain('Agents');
});
it('does not offer the private page to a non-member', async () => {
  h.membership.mockResolvedValue(null);
  expect(renderToStaticMarkup(await BusinessProfile(props))).not.toContain('Agents');
});
