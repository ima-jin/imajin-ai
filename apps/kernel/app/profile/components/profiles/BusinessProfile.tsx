import { ProfileWidgets } from '../ProfileWidgets';
import Link from 'next/link';
import { getForestConfig, getViewerMembership } from '../../lib/profile-data';
import { formatMemberSince } from '../../lib/profile-utils';
import { ScopeHeader } from '../ScopeHeader';
import { ServiceLinks } from '../ServiceLinks';
import { BusinessDetails } from '../BusinessDetails';
import { MemberList } from '../MemberList';
import { StubActions } from '../StubActions';
import { StubGallery } from '../StubGallery';
import type { ProfileViewProps } from '../../lib/types';

export async function BusinessProfile({ profile, identity, viewer, links, serviceApps, registryApps }: Readonly<ProfileViewProps>) {
  const forestConfig = await getForestConfig(profile.did);
  const isUnclaimed = !profile.claimStatus || profile.claimStatus === 'unclaimed';
  let viewerRole: string | null;
  if (viewer.viewerDid && !viewer.isSelf) {
    viewerRole = await getViewerMembership(profile.did, viewer.viewerDid);
  } else if (viewer.isSelf) {
    viewerRole = 'owner';
  } else {
    viewerRole = null;
  }
  const isMaintainer = viewerRole === 'maintainer' || viewerRole === 'owner' || viewerRole === 'admin';

  // For unclaimed stubs: show maintainers. For claimed: show owners/admins.
  const memberTitle = isUnclaimed ? '🔧 Maintainers' : '👑 Owners & Admins';

  return (
    <div className="max-w-lg mx-auto">
      <div className="bg-[#0a0a0a] border border-gray-800 rounded-2xl overflow-hidden text-center">
        {/* Banner */}
        {profile.banner && (
          <div
            className="w-full h-48 bg-cover bg-center"
            style={{ backgroundImage: `url(${profile.banner})` }}
          />
        )}

        <div className="p-8">
        <ScopeHeader profile={profile} identity={identity} />
        {viewerRole && (
          <Link href={`/auth/agents/instances?orgDid=${encodeURIComponent(profile.did)}`}
            className="mb-6 inline-block border border-violet-700 px-4 py-2 font-mono text-violet-300">
            Agents
          </Link>
        )}

        {/* Bio / about */}
        {profile.bio && (
          <p className="text-gray-300 mb-6">{profile.bio}</p>
        )}

        {/* Business metadata */}
        <BusinessDetails metadata={profile.metadata} />

        {/* Members */}
        {isUnclaimed ? (
          <MemberList
            identityDid={profile.did}
            roleFilter="maintainer"
            showCount
            title={memberTitle}
          />
        ) : (
          <MemberList
            identityDid={profile.did}
            grouped
            showCount
            title={memberTitle}
          />
        )}

        {/* Stub / maintainer actions */}
        {(isUnclaimed || isMaintainer) && (
          <StubActions
            identityDid={profile.did}
            profileHandle={profile.handle}
            claimStatus={profile.claimStatus}
            isMaintainer={isMaintainer}
            viewerDid={viewer.viewerDid}
          />
        )}

        {/* Gallery */}
        <StubGallery identityDid={profile.did} isMaintainer={isMaintainer} />

        <ServiceLinks profile={profile} viewerDid={viewer.viewerDid} apps={serviceApps} />

        {/* Expanded links */}
        {links.length > 0 && (
          <div className="mb-6 space-y-2">
            {links.map((link) => (
              <a
                key={link.url}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="block px-4 py-3 bg-gray-900 border border-gray-800 rounded-lg hover:bg-gray-800 transition text-left"
              >
                <p className="text-white text-sm font-medium">{link.title}</p>
                {link.description && (
                  <p className="text-gray-500 text-xs mt-0.5">{link.description}</p>
                )}
              </a>
            ))}
          </div>
        )}

        <ProfileWidgets apps={registryApps} enabledSlugs={forestConfig?.enabledServices ?? []} profile={profile} viewerDid={viewer.viewerDid} />

        {/* Member since */}
        <p className="text-xs text-gray-500 mt-4">
          Member since {formatMemberSince(profile.createdAt)}
        </p>
        </div>
      </div>

      {/* DID */}
      <p className="text-center text-xs text-gray-500 mt-4 font-mono break-all">
        {profile.did}
      </p>
    </div>
  );
}
