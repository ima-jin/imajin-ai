import { AcceptSection } from './AcceptSection';
import { MediaShareSection } from './MediaShareSection';

import { buildPublicUrl } from '@imajin/config';

const AUTH_URL = buildPublicUrl('auth');

async function getInvite(code: string) {
  const baseUrl = `http://localhost:${process.env.PORT || 3000}`;
  try {
    const res = await fetch(`${baseUrl}/connections/api/invites/${code}`, { cache: 'no-store' });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export default async function InvitePage(
  props: Readonly<{
    params: Promise<{ did: string; code: string }>;
  }>
) {
  const params = await props.params;
  const invite = await getInvite(params.code);

  if (!invite) {
    return (
      <div className="min-h-screen bg-[#0a0a0a] flex items-center justify-center">
        <div className="text-center max-w-md mx-auto px-6">
          <div className="text-6xl mb-6">🔗</div>
          <h1 className="text-2xl font-bold text-white mb-3">Invalid Invite Link</h1>
          <p className="text-gray-400">
            This invite link is not valid or has been removed.
          </p>
          <a
            href={buildPublicUrl('www')}
            className="inline-block mt-6 px-6 py-2.5 bg-white/10 hover:bg-white/15 text-white rounded-lg transition"
          >
            Go to Imajin
          </a>
        </div>
      </div>
    );
  }

  if (invite.mediaShare) {
    const invitePageUrl = `${buildPublicUrl('connections')}/invite/${params.did}/${params.code}`;
    const loginUrl = `${AUTH_URL}/login?next=${encodeURIComponent(invitePageUrl)}`;
    return (
      <div className="min-h-screen bg-[#0a0a0a] flex items-center justify-center">
        <div className="text-center max-w-md mx-auto px-6">
          <h1 className="text-2xl font-bold text-white mb-3">
            {invite.mediaShare.available ? 'A media asset was shared with you' : 'This asset is no longer shared'}
          </h1>
          {invite.mediaShare.available && (
            <>
              <p className="text-gray-300 mb-4">{invite.note}</p>
              <MediaShareSection code={params.code} loginUrl={loginUrl} />
            </>
          )}
        </div>
      </div>
    );
  }

  if (invite.used) {
    return (
      <div className="min-h-screen bg-[#0a0a0a] flex items-center justify-center">
        <div className="text-center max-w-md mx-auto px-6">
          <div className="text-6xl mb-6">✅</div>
          <h1 className="text-2xl font-bold text-white mb-3">Invite Already Used</h1>
          <p className="text-gray-400">
            This invite has already been accepted.
          </p>
          <a
            href={buildPublicUrl('connections')}
            className="inline-block mt-6 px-6 py-2.5 bg-amber-500 hover:bg-amber-600 text-black font-medium rounded-lg transition"
          >
            View Your Connections
          </a>
        </div>
      </div>
    );
  }

  const displayName = invite.fromHandle ? `@${invite.fromHandle}` : invite.fromDid.slice(0, 20) + '...';
  const connectionsUrl = buildPublicUrl('connections');
  const invitePageUrl = `${connectionsUrl}/invite/${params.did}/${params.code}`;
  const loginUrl = `${AUTH_URL}/login?next=${encodeURIComponent(invitePageUrl)}`;

  // Invite context extension (#1834 Phase 2): when this invite carries a
  // scopeDid, route acceptors into onboarding (which already brands itself
  // for `?scope=`) instead of the generic register/connected screens. The
  // invite `code` travels along so /auth/api/onboard can re-resolve the
  // full context (including pendingAttestationId) server-side by code —
  // the attestation id itself is never put in this URL.
  const onboardUrl = invite.scopeDid
    ? `${AUTH_URL}/onboard?scope=${encodeURIComponent(invite.scopeDid)}&invite=${encodeURIComponent(params.code)}&redirect=${encodeURIComponent(connectionsUrl)}`
    : null;

  return (
    <div className="min-h-screen bg-[#0a0a0a] flex items-center justify-center">
      <div className="text-center max-w-md mx-auto px-6">
        <div className="text-6xl mb-6">🟠</div>
        <h1 className="text-2xl font-bold text-white mb-3">
          {displayName} wants to connect with you on Imajin
        </h1>
        {invite.note && (
          <p className="text-gray-300 mb-4 italic">&ldquo;{invite.note}&rdquo;</p>
        )}
        <p className="text-gray-400 mb-8 text-sm">
          Accept this invite to create a trusted connection.
        </p>

        <AcceptSection loginUrl={loginUrl} code={params.code} connectionsUrl={connectionsUrl} onboardUrl={onboardUrl} />
      </div>
    </div>
  );
}
