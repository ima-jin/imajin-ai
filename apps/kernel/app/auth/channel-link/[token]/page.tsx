import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getClient } from '@imajin/db';
import { getEffectiveDid } from '@/app/auth/lib/get-effective-did';

const sql = getClient();

interface TokenDetails {
  id: string;
  channel: string;
  channelUid: string;
  appDid: string;
  requestedScopes: string[];
  expiresAt: Date;
  appName: string | null;
  expectedOwnerDid: string | null;
}

async function getTokenDetails(token: string): Promise<TokenDetails | null> {
  const rows = await sql<{
    id: string;
    channel: string;
    channel_uid: string;
    app_did: string;
    requested_scopes: string[];
    expires_at: Date;
    app_name: string | null;
    expected_owner_did: string | null;
  }[]>`
    SELECT
      t.id, t.channel, t.channel_uid, t.app_did, t.requested_scopes, t.expires_at, t.expected_owner_did,
      COALESCE(r.name, bot.name, bot.handle, t.app_did) AS app_name
    FROM auth.channel_link_tokens t
    LEFT JOIN registry.apps r ON r.app_did = t.app_did
    LEFT JOIN auth.identities bot ON bot.id = t.app_did
    WHERE t.token = ${token}
      AND t.consumed_at IS NULL
      AND t.expires_at > now()
    LIMIT 1
  `;
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    id: r.id,
    channel: r.channel,
    channelUid: r.channel_uid,
    appDid: r.app_did,
    requestedScopes: r.requested_scopes ?? [],
    expiresAt: r.expires_at,
    appName: r.app_name,
    expectedOwnerDid: r.expected_owner_did,
  };
}

function channelLabel(channel: string): string {
  return channel.charAt(0).toUpperCase() + channel.slice(1);
}

function maskUid(uid: string): string {
  if (uid.length <= 6) return '••••••';
  return uid.slice(0, 3) + '•'.repeat(Math.max(4, uid.length - 6)) + uid.slice(-3);
}

function linkPurpose(details: TokenDetails): string {
  if (details.expectedOwnerDid) {
    return ' so your personal bot can verify that you are its owner on every message. Approve while acting as your personal identity, not an organization.';
  }
  return details.requestedScopes.includes('channel:speaker')
    ? ' so the org bot can identify you and check your org membership.'
    : ' so it can act on your behalf.';
}

export default async function ChannelLinkApprovalPage(
  props: Readonly<{
    params: Promise<{ token: string }>;
    searchParams: Promise<{ approved?: string; error?: string }>;
  }>
) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  const { effectiveDid } = await getEffectiveDid();

  // Not signed in — redirect to login, come back after. /auth/login only
  // reads `next=` and `/auth` (the Identity Hub) doesn't consume `redirect=`
  // at all, so this silently dropped the user on the homepage instead of
  // back on the approval page (#1797).
  if (!effectiveDid) {
    const returnUrl = encodeURIComponent(`/auth/channel-link/${params.token}`);
    redirect(`/auth/login?next=${returnUrl}`);
  }

  const tokenDetails = await getTokenDetails(params.token);

  // Already approved flow.
  if (searchParams.approved === '1' && !searchParams.error) {
    return (
      <main style={{ maxWidth: 480, margin: '80px auto', padding: '0 24px', fontFamily: 'sans-serif' }}>
        <h1 style={{ fontSize: 22, fontWeight: 600 }}>✓ Account linked</h1>
        <p style={{ color: '#555' }}>
          Your {tokenDetails ? channelLabel(tokenDetails.channel) : 'messenger'} account is now linked to your Imajin identity.
          You can close this tab and return to the chat.
        </p>
        <p style={{ marginTop: 24 }}>
          <Link href="/auth/settings" style={{ color: '#6366f1', textDecoration: 'none' }}>
            Manage your linked accounts →
          </Link>
        </p>
      </main>
    );
  }

  // Token invalid / expired / consumed.
  if (!tokenDetails) {
    return (
      <main style={{ maxWidth: 480, margin: '80px auto', padding: '0 24px', fontFamily: 'sans-serif' }}>
        <h1 style={{ fontSize: 22, fontWeight: 600 }}>Link unavailable</h1>
        <p style={{ color: '#555' }}>
          This link has expired, already been used, or is invalid.
          Please ask the bot to generate a new link.
        </p>
      </main>
    );
  }

  const appName = tokenDetails.appName ?? tokenDetails.appDid.slice(0, 20) + '…';

  return (
    <main style={{ maxWidth: 480, margin: '80px auto', padding: '0 24px', fontFamily: 'sans-serif' }}>
      <h1 style={{ fontSize: 22, fontWeight: 600 }}>
        Link your {channelLabel(tokenDetails.channel)} account
      </h1>
      <p style={{ color: '#555', marginTop: 8 }}>
        <strong>{appName}</strong> wants to link your{' '}
        {channelLabel(tokenDetails.channel)} account (<code>{maskUid(tokenDetails.channelUid)}</code>) to your
        Imajin identity{linkPurpose(tokenDetails)}
      </p>

      {tokenDetails.requestedScopes.length > 0 && (
        <>
          <p style={{ marginTop: 20, fontWeight: 500 }}>Requested permissions:</p>
          <ul style={{ paddingLeft: 20, color: '#444' }}>
            {tokenDetails.requestedScopes.map((s) => (
              <li key={s}><code>{s}</code></li>
            ))}
          </ul>
        </>
      )}

      <p style={{ marginTop: 16, fontSize: 13, color: '#888' }}>
        This link expires at {new Date(tokenDetails.expiresAt).toLocaleTimeString()}.
        You can revoke this link any time from your account settings.
      </p>

      {searchParams.error && (
        <p style={{ color: '#e53e3e', marginTop: 12 }}>{searchParams.error}</p>
      )}

      {/* Approve form — POST to the API route */}
      <form
        action="/auth/api/channel-link/approve-redirect"
        method="POST"
        style={{ marginTop: 24 }}
      >
        <input type="hidden" name="token" value={params.token} />
        <input type="hidden" name="returnTo" value={`/auth/channel-link/${params.token}?approved=1`} />
        <button
          type="submit"
          style={{
            background: '#6366f1',
            color: '#fff',
            border: 'none',
            borderRadius: 6,
            padding: '10px 24px',
            fontSize: 15,
            cursor: 'pointer',
            fontWeight: 600,
          }}
        >
          Approve
        </button>
        <Link
          href="/"
          style={{ marginLeft: 16, color: '#888', fontSize: 14, textDecoration: 'none' }}
        >
          Cancel
        </Link>
      </form>
    </main>
  );
}
