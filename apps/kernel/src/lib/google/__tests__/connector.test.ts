import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { sealMock, loadMock, publishMock, whereMock, updateSetMock, updateWhereMock, revokeRegistrationMock, readScopesMock, requireApprovalMock, resetApprovalMock } = vi.hoisted(() => ({
  sealMock: vi.fn(),
  loadMock: vi.fn(),
  publishMock: vi.fn(),
  whereMock: vi.fn(),
  updateSetMock: vi.fn(),
  updateWhereMock: vi.fn(),
  revokeRegistrationMock: vi.fn(),
  readScopesMock: vi.fn(),
  requireApprovalMock: vi.fn(),
  resetApprovalMock: vi.fn(),
}));

vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => args,
  eq: (col: unknown, val: unknown) => ({ col, val }),
}));

vi.mock('@/src/lib/vault', () => ({ sealAndStoreV2: sealMock, loadAndUnseal: loadMock }));
vi.mock('../scope-manifest', () => ({ readActiveGoogleScopes: readScopesMock }));
vi.mock('../setup', () => ({
  requireBusinessProfileApproval: requireApprovalMock,
  resetBusinessProfileApproval: resetApprovalMock,
}));

vi.mock('@/src/db', () => {
  const channelLinks = { slot: 'slot', channel: 'channel', did: 'did', appDid: 'appDid', status: 'status', scopes: 'scopes' };
  return {
    db: {
      select: () => ({ from: () => ({ where: whereMock }) }),
      update: () => ({
        set: (values: unknown) => {
          updateSetMock(values);
          return { where: updateWhereMock };
        },
      }),
    },
    connectors: { ownerDid: 'ownerDid', provider: 'provider', purpose: 'purpose', channel: 'channel', connectorDid: 'connectorDid', slot: 'slot', status: 'status', scopes: 'scopes' },
    channelLinks,
    googleWorkspaceState: { ownerDid: 'ownerDid', slot: 'slot' },
  };
});

vi.mock('@imajin/bus', () => ({ publish: publishMock }));
vi.mock('../../kernel/connector-registry-store', () => ({ recordConnectorRegistration: vi.fn(), revokeConnectorRegistration: revokeRegistrationMock, readConnectorRegistration: vi.fn() }));

import { withConnectorConnection } from '../../kernel/connector-connection-context';
import { recordConnectorRegistration } from '../../kernel/connector-registry-store';
import { VaultDelegationError } from '@/src/lib/vault/errors';
import { describeActiveGrantContract } from '../../kernel/__tests__/connector-active-grant-contract';
import {
  buildAuthorizeUrl,
  exchangeCodeAndStore,
  resolveActiveGrant,
  readGoogleScopeAuthority,
  requireGrantAndToken,
  revokeAtGoogle,
  listActiveGrantOwners,
  listActiveGrantConnections,
  captureGoogleAccountEmail,
  resetGoogleConnectionState,
  storeConfig,
  configField,
  oauthVaultField,
  readConfigFlow,
  googleApiFetch,
  googleApiRequest,
  GOOGLE_CONNECTOR_DID,
  GOOGLE_OAUTH_SCOPES,
} from '../connector';

const OWNER = 'did:imajin:jin';
const CONFIG = { clientId: 'cid', clientSecret: 'csecret', redirectUri: 'https://imajin.test/google/api/callback' };

let configResponse: string | undefined;
let tokensResponse: string | undefined;

function grant(scopes: string[]) {
  whereMock.mockResolvedValue([{ scopes }]);
}

function noGrant() {
  whereMock.mockResolvedValue([]);
}

function setConfig(present = true) {
  configResponse = present ? JSON.stringify(CONFIG) : undefined;
}

function sealedTokens(overrides: Record<string, unknown> = {}) {
  tokensResponse = JSON.stringify({
    accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, ...overrides,
  });
}

beforeEach(() => {
  vi.stubEnv('GOOGLE_BUSINESS_PROFILE_ENABLED', '');
  readScopesMock.mockReset();
  readScopesMock.mockResolvedValue(['google:gmail:read']);
  requireApprovalMock.mockReset();
  requireApprovalMock.mockResolvedValue(undefined);
  resetApprovalMock.mockReset();
  resetApprovalMock.mockResolvedValue(undefined);
  vi.mocked(recordConnectorRegistration).mockClear();
  sealMock.mockReset();
  sealMock.mockResolvedValue(undefined);
  whereMock.mockReset();
  updateSetMock.mockReset();
  updateWhereMock.mockReset();
  updateWhereMock.mockResolvedValue(undefined);
  publishMock.mockReset();
  publishMock.mockResolvedValue(undefined);
  revokeRegistrationMock.mockReset();
  revokeRegistrationMock.mockResolvedValue(undefined);
  configResponse = undefined;
  tokensResponse = undefined;
  loadMock.mockReset();
  loadMock.mockImplementation((field: string) => {
    if (field.startsWith('google-config:')) return Promise.resolve(configResponse);
    return Promise.resolve(tokensResponse);
  });
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('read-only Google authority (#3256)', () => {
  it.each([false, true])('shares the Business Profile operator switch (enabled: %s) without custody', async enabled => {
    vi.stubEnv('GOOGLE_BUSINESS_PROFILE_ENABLED', enabled ? 'true' : '');
    grant(['google:business-profile:read']);
    expect(await readGoogleScopeAuthority(OWNER, 'google:business-profile:read')).toEqual({
      operatorEnabled: enabled, granted: enabled,
    });
    expect(loadMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    if (!enabled) {
      await expect(requireGrantAndToken(OWNER, 'google:business-profile:read')).rejects.toThrow('google_business_profile_disabled');
      expect(loadMock).not.toHaveBeenCalled();
    }
  });
  it('rechecks a scope exclusion without loading or refreshing any OAuth token', async () => {
    grant(['google:gmail:read']);
    expect(await readGoogleScopeAuthority(OWNER, 'google:gmail:read')).toEqual({ operatorEnabled: true, granted: true });
    expect(await readGoogleScopeAuthority(OWNER, 'google:gmail:send')).toEqual({ operatorEnabled: true, granted: false });
    await expect(requireGrantAndToken(OWNER, 'google:gmail:send')).rejects.toThrow('google_no_grant');
    expect(loadMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('googleApiFetch / googleApiRequest (#2144 review — shared REST fetch helper)', () => {
  it('attaches the bearer token and returns parsed JSON on success', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, json: async () => ({ hello: 'world' }) });

    const result = await googleApiFetch({ baseUrl: 'https://api.test/v1', path: '/things', token: 'tok', apiLabel: 'Test' });

    expect(result).toEqual({ hello: 'world' });
    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('https://api.test/v1/things');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(init.method).toBe('GET');
  });

  it('replays an absolute path verbatim instead of prefixing baseUrl', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, json: async () => ({}) });

    await googleApiFetch({ baseUrl: 'https://api.test/v1', path: 'https://api.test/v2/other', token: 'tok', apiLabel: 'Test' });

    const [url] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('https://api.test/v2/other');
  });

  it('JSON-encodes a body and sets Content-Type when one is provided', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, json: async () => ({}) });

    await googleApiFetch({ baseUrl: 'https://api.test/v1', path: '/things', token: 'tok', method: 'POST', body: { a: 1 }, apiLabel: 'Test' });

    const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({ a: 1 });
  });

  it('throws a labelled error on a non-2xx response, without parsing JSON', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false, status: 404, statusText: 'Not Found', text: async () => 'not found',
    });

    await expect(
      googleApiFetch({ baseUrl: 'https://api.test/v1', path: '/missing', token: 'tok', apiLabel: 'Test' }),
    ).rejects.toThrow(/Test API error 404 Not Found: not found/);
  });

  it('googleApiRequest returns the raw Response instead of parsed JSON (Drive content reads)', async () => {
    const fakeResponse = { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(fakeResponse);

    const res = await googleApiRequest({ baseUrl: 'https://api.test/v1', path: '/file', token: 'tok', apiLabel: 'Test' });

    expect(res).toBe(fakeResponse);
  });
});

describe('GOOGLE_OAUTH_SCOPES (#2144)', () => {
  it('declares one Google API scope per supported imajin scope', () => {
    expect(Object.keys(GOOGLE_OAUTH_SCOPES).sort()).toEqual([
      'google:business-profile:read', 'google:calendar:read', 'google:calendar:write', 'google:drive:read',
      'google:gmail:read', 'google:gmail:send', 'google:meet:records',
      'google:search-console:read',
    ]);
  });
});

describe('buildAuthorizeUrl (#2144)', () => {
  it('requests offline access and forces the consent screen', async () => {
    setConfig();
    const url = await buildAuthorizeUrl(OWNER, 'state123');
    expect(url).toContain('access_type=offline');
    expect(url).toContain('prompt=consent');
    expect(url).toContain('include_granted_scopes=true');
    expect(url).toContain('client_id=cid');
    expect(url).toContain('state=state123');
    expect(url).toContain(encodeURIComponent('https://imajin.test/google/api/callback'));
  });

  it('requests only the selected manifest scopes and deduplicates them', async () => {
    setConfig();
    readScopesMock.mockResolvedValue(['google:search-console:read', 'google:search-console:read']);
    const url = await buildAuthorizeUrl(OWNER, 'state123');
    const params = new URL(url).searchParams;
    expect(params.get('scope')).toBe(GOOGLE_OAUTH_SCOPES['google:search-console:read']);
    expect(readScopesMock).toHaveBeenCalledWith(OWNER, 'primary');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('selects the organization identity and named connection, while preserving shared primary app config', async () => {
    const org = 'did:imajin:org';
    const sharedApp = 'did:imajin:shared-app';
    setConfig();
    readScopesMock.mockImplementation(async (owner: string, slot: string) =>
      owner === org && slot === 'marketing' ? ['google:search-console:read'] : ['google:gmail:read']);
    const url = await withConnectorConnection('google', org, 'marketing', () =>
      buildAuthorizeUrl(org, 'state', sharedApp));
    expect(readScopesMock).toHaveBeenCalledWith(org, 'marketing');
    expect(loadMock).toHaveBeenCalledWith(`google-config:${sharedApp}`);
    expect(new URL(url).searchParams.get('scope')).toBe(GOOGLE_OAUTH_SCOPES['google:search-console:read']);
  });

  it.each([{ selection: [] }, { selection: ['unknown:scope'] }, { selection: ['toString'] }, { selection: ['google:business-profile:read'] }])(
    'rejects empty or disabled scope selections before loading credentials or contacting Google: $selection', async ({ selection }) => {
      readScopesMock.mockResolvedValue(selection);
      await expect(buildAuthorizeUrl(OWNER, 'state')).rejects.toThrow('google_no_scopes');
      expect(loadMock).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, '', 'false', 'TRUE', '1'])('omits Business scope when flag is %s without blocking Search Console', async (flag) => {
    vi.stubEnv('GOOGLE_BUSINESS_PROFILE_ENABLED', flag);
    setConfig();
    readScopesMock.mockResolvedValue(['google:search-console:read', 'google:business-profile:read']);
    const url = await buildAuthorizeUrl(OWNER, 'state');
    expect(new URL(url).searchParams.get('scope')).toBe(GOOGLE_OAUTH_SCOPES['google:search-console:read']);
    expect(requireApprovalMock).not.toHaveBeenCalled();
  });

  it('requests Business scope only when explicitly enabled and selected', async () => {
    vi.stubEnv('GOOGLE_BUSINESS_PROFILE_ENABLED', 'true');
    setConfig();
    readScopesMock.mockResolvedValue(['google:business-profile:read']);
    const url = await buildAuthorizeUrl(OWNER, 'state', undefined, 'marketing');
    expect(readScopesMock).toHaveBeenCalledWith(OWNER, 'marketing');
    expect(new URL(url).searchParams.get('scope')).toBe('https://www.googleapis.com/auth/business.manage');
    expect(requireApprovalMock).toHaveBeenCalledWith(OWNER, 'marketing');
  });

  it('rejects Business consent without per-connection project approval before accessing credentials', async () => {
    vi.stubEnv('GOOGLE_BUSINESS_PROFILE_ENABLED', 'true');
    readScopesMock.mockResolvedValue(['google:business-profile:read']);
    requireApprovalMock.mockRejectedValue(new Error('google_business_profile_approval_pending'));
    await expect(buildAuthorizeUrl(OWNER, 'state', undefined, 'marketing')).rejects.toThrow('google_business_profile_approval_pending');
    expect(requireApprovalMock).toHaveBeenCalledWith(OWNER, 'marketing');
    expect(loadMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps Search Console consent available when selected Business approval becomes pending', async () => {
    vi.stubEnv('GOOGLE_BUSINESS_PROFILE_ENABLED', 'true');
    setConfig();
    readScopesMock.mockResolvedValue(['google:search-console:read', 'google:business-profile:read']);
    requireApprovalMock.mockRejectedValue(new Error('google_business_profile_approval_pending'));
    const url = await buildAuthorizeUrl(OWNER, 'state', undefined, 'marketing');
    expect(new URL(url).searchParams.get('scope')).toBe(GOOGLE_OAUTH_SCOPES['google:search-console:read']);
    expect(requireApprovalMock).toHaveBeenCalledWith(OWNER, 'marketing');
  });

  it('does not downgrade a mixed consent request when approval storage fails', async () => {
    vi.stubEnv('GOOGLE_BUSINESS_PROFILE_ENABLED', 'true');
    readScopesMock.mockResolvedValue(['google:search-console:read', 'google:business-profile:read']);
    requireApprovalMock.mockRejectedValue(new Error('storage unavailable'));
    await expect(buildAuthorizeUrl(OWNER, 'state')).rejects.toThrow('storage unavailable');
    expect(loadMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('exchangeCodeAndStore (#2144)', () => {
  it('exchanges the code and seals the token bundle per-DID', async () => {
    setConfig();
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: GOOGLE_OAUTH_SCOPES['google:search-console:read'] }),
    });

    await exchangeCodeAndStore(OWNER, 'code123');

    expect(sealMock).toHaveBeenCalledTimes(1);
    const [field, blob] = sealMock.mock.calls[0];
    expect(field).toBe(oauthVaultField(OWNER));
    expect(JSON.parse(blob as string)).toMatchObject({
      accessToken: 'at', refreshToken: 'rt', scope: GOOGLE_OAUTH_SCOPES['google:search-console:read'],
    });
  });
});

describeActiveGrantContract({
  connectorLabel: 'google',
  owner: OWNER,
  scope: 'google:gmail:read',
  otherScope: 'google:calendar:read',
  whereMock,
  resolveActiveGrant,
  listActiveGrantOwners,
});

describe('requireGrantAndToken (#2144, fail-closed)', () => {
  it('rejects Business calls before credential or provider access when disabled', async () => {
    grant(['google:business-profile:read']);
    sealedTokens({ scope: GOOGLE_OAUTH_SCOPES['google:business-profile:read'] });
    await expect(requireGrantAndToken(OWNER, 'google:business-profile:read')).rejects.toThrow('google_business_profile_disabled');
    expect(loadMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  describe.each(['google:search-console:read', 'google:business-profile:read'])('%s provider consent', (scope) => {
    beforeEach(() => vi.stubEnv('GOOGLE_BUSINESS_PROFILE_ENABLED', 'true'));

    it.each([undefined, 'https://www.googleapis.com/auth/gmail.readonly', `${GOOGLE_OAUTH_SCOPES[scope]}.extra`])(
      'rejects a local grant without exact provider scope evidence (%s)', async (providerScope) => {
        grant([scope]);
        sealedTokens({ scope: providerScope });
        await expect(requireGrantAndToken(OWNER, scope)).rejects.toThrow('google_insufficient_scope');
        expect(fetch).not.toHaveBeenCalled();
      },
    );

    it('returns a token only with both local grant and exact returned provider scope', async () => {
      grant([scope]);
      sealedTokens({ scope: `https://www.googleapis.com/auth/gmail.readonly ${GOOGLE_OAUTH_SCOPES[scope]}` });
      await expect(requireGrantAndToken(OWNER, scope)).resolves.toBe('at');
    });

    it('uses refreshed provider scopes rather than stale scope evidence', async () => {
      grant([scope]);
      setConfig();
      sealedTokens({ expiresAt: 0, scope: GOOGLE_OAUTH_SCOPES[scope] });
      vi.mocked(fetch).mockResolvedValue({
        ok: true, json: async () => ({ access_token: 'new', scope: GOOGLE_OAUTH_SCOPES['google:gmail:read'] }),
      } as Response);
      await expect(requireGrantAndToken(OWNER, scope)).rejects.toThrow('google_insufficient_scope');
    });

    it('cannot borrow provider consent from another organization connection slot', async () => {
      const org = 'did:imajin:org';
      grant([scope]);
      loadMock.mockImplementation(async (field: string) => JSON.stringify({
        accessToken: field.endsWith(':marketing') ? 'marketing' : 'primary',
        expiresAt: Date.now() + 3_600_000,
        scope: field.endsWith(':marketing') ? GOOGLE_OAUTH_SCOPES['google:gmail:read'] : GOOGLE_OAUTH_SCOPES[scope],
      }));
      await expect(withConnectorConnection('google', org, 'marketing', () => requireGrantAndToken(org, scope)))
        .rejects.toThrow('google_insufficient_scope');
      expect(loadMock).toHaveBeenCalledWith(`google-oauth:${org}:marketing`);
      expect(loadMock).not.toHaveBeenCalledWith(`google-oauth:${org}`);
    });
  });
  it('throws google_no_grant with no active channel_links row', async () => {
    noGrant();
    await expect(requireGrantAndToken(OWNER, 'google:gmail:read')).rejects.toThrow(/google_no_grant/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('throws google_no_credential when a grant exists but nothing is sealed', async () => {
    grant(['google:gmail:read']);
    await expect(requireGrantAndToken(OWNER, 'google:gmail:read')).rejects.toThrow(/google_no_credential/);
  });

  it('throws google_credential_pending when the token bundle is sealed behind a pending delegation grant', async () => {
    grant(['google:gmail:read']);
    setConfig();
    loadMock.mockImplementation((field: string) => {
      if (field.startsWith('google-config:')) return Promise.resolve(configResponse);
      return Promise.reject(new VaultDelegationError('pending', { field, nodeDid: 'node' }));
    });
    await expect(requireGrantAndToken(OWNER, 'google:gmail:read')).rejects.toThrow(/google_credential_pending/);
  });

  it('returns a valid access token when granted and sealed', async () => {
    grant(['google:gmail:read']);
    setConfig();
    sealedTokens();
    const token = await requireGrantAndToken(OWNER, 'google:gmail:read');
    expect(token).toBe('at');
    expect(fetch).not.toHaveBeenCalled(); // not expired, no refresh needed
  });

  it('refreshes an expiring access token before returning it', async () => {
    grant(['google:gmail:read']);
    setConfig();
    sealedTokens({ expiresAt: Date.now() - 1000 });
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'at2', expires_in: 3600 }),
    });

    const token = await requireGrantAndToken(OWNER, 'google:gmail:read');

    expect(token).toBe('at2');
    expect(sealMock).toHaveBeenCalled();
  });

  it('fails closed and tombstones the grant when Google rejects the refresh with invalid_grant (revoked on Google side)', async () => {
    grant(['google:gmail:read']);
    setConfig();
    sealedTokens({ expiresAt: Date.now() - 1000 });
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () => JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }),
    });

    await expect(requireGrantAndToken(OWNER, 'google:gmail:read')).rejects.toThrow(/google_credential_revoked/);

    // Tombstone bookkeeping ran: local grant revoked, registry mirrored, event published.
    expect(updateSetMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'revoked' }));
    expect(revokeRegistrationMock).toHaveBeenCalledWith(OWNER, 'google', 'primary');
    expect(publishMock).toHaveBeenCalledWith('connector.disconnected', expect.objectContaining({
      subject: OWNER,
      payload: expect.objectContaining({ connector: 'google' }),
    }));
  });

  it('a subsequent call still fails closed after the grant has been tombstoned', async () => {
    // Once tombstoned, resolveActiveGrant reads no active rows.
    noGrant();
    await expect(requireGrantAndToken(OWNER, 'google:gmail:read')).rejects.toThrow(/google_no_grant/);
  });
});

describe('revokeAtGoogle (our revoke \u2192 Google, #2144)', () => {
  it('posts the refresh token to the revoke endpoint', async () => {
    sealedTokens();
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true });

    await revokeAtGoogle(OWNER);

    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/revoke');
    expect((init.body as string)).toContain('token=rt');
  });

  it('falls back to the access token when no refresh token is sealed', async () => {
    sealedTokens({ refreshToken: undefined });
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true });

    await revokeAtGoogle(OWNER);

    const [, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect((init.body as string)).toContain('token=at');
  });

  it('is a no-op when nothing is sealed', async () => {
    await revokeAtGoogle(OWNER);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never throws when the provider request fails (best-effort)', async () => {
    sealedTokens();
    (fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network down'));
    await expect(revokeAtGoogle(OWNER)).resolves.toBeUndefined();
  });

  it('never throws on a non-2xx provider response (best-effort)', async () => {
    sealedTokens();
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, status: 400, text: async () => 'invalid_token' });
    await expect(revokeAtGoogle(OWNER)).resolves.toBeUndefined();
  });
});

describe('storeConfig / readConfigFlow (#2144)', () => {
  it('resets organization/named-slot approval before sealing the OAuth client', async () => {
    const org = 'did:imajin:org';
    await withConnectorConnection('google', org, 'marketing', () => storeConfig(org, CONFIG));
    expect(resetApprovalMock).toHaveBeenCalledWith(org, 'marketing');
    expect(resetApprovalMock.mock.invocationCallOrder[0]).toBeLessThan(sealMock.mock.invocationCallOrder[0]);
    expect(sealMock).toHaveBeenCalledWith(`google-config:${org}:marketing`, expect.any(String));
  });

  it('does not replace credentials when resetting project approval fails', async () => {
    resetApprovalMock.mockRejectedValue(new Error('storage unavailable'));
    await expect(storeConfig(OWNER, CONFIG, 'marketing')).rejects.toThrow('storage unavailable');
    expect(resetApprovalMock).toHaveBeenCalledWith(OWNER, 'marketing');
    expect(sealMock).not.toHaveBeenCalled();
  });
  it('seals the app config under the per-DID config field', async () => {
    await storeConfig(OWNER, CONFIG);
    expect(sealMock).toHaveBeenCalledTimes(1);
    const [field, blob] = sealMock.mock.calls[0];
    expect(field).toBe(configField(OWNER));
    expect(JSON.parse(blob as string)).toMatchObject({ clientId: 'cid' });
  });

  it('reports authorization_code once a config is sealed', async () => {
    setConfig();
    expect(await readConfigFlow(OWNER)).toBe('authorization_code');
  });

  it('reports null when nothing is sealed yet', async () => {
    setConfig(false);
    expect(await readConfigFlow(OWNER)).toBeNull();
  });
});

describe('identity constants', () => {
  it('exposes the connector DID', () => {
    expect(GOOGLE_CONNECTOR_DID).toBe('did:imajin:google-connector');
  });
});

describe('Google connection slot isolation (#2365)', () => {
  it('resets only selected owner/slot operational state and clears its old account identity', async () => {
    const states = [
      { ownerDid: OWNER, slot: 'primary', gmailEmailAddress: 'home@example.test', drivePageToken: 'home-cursor' },
      { ownerDid: OWNER, slot: 'work', gmailEmailAddress: 'old-work@example.test', drivePageToken: 'work-cursor' },
      { ownerDid: 'did:imajin:other', slot: 'work', gmailEmailAddress: 'other@example.test', drivePageToken: 'other-cursor' },
    ];
    updateWhereMock.mockImplementation(async (conditions: Array<{ col: string; val: string }>) => {
      for (const state of states) {
        if (conditions.every(({ col, val }) => state[col as 'ownerDid' | 'slot'] === val)) {
          Object.assign(state, updateSetMock.mock.calls.at(-1)?.[0]);
        }
      }
    });
    await withConnectorConnection('google', OWNER, 'work', () => resetGoogleConnectionState(OWNER));
    expect(states[0]).toMatchObject({ gmailEmailAddress: 'home@example.test', drivePageToken: 'home-cursor' });
    expect(states[1]).toMatchObject({
      gmailEmailAddress: null, gmailHistoryId: null, gmailWatchExpiration: null, drivePageToken: null,
    });
    expect(states[2]).toMatchObject({ gmailEmailAddress: 'other@example.test', drivePageToken: 'other-cursor' });
    expect(recordConnectorRegistration).toHaveBeenCalledWith({
      ownerDid: OWNER, provider: 'google', slot: 'work', accountEmail: null,
    });
  });

  it('keeps account identity cleared if reconnect profile lookup fails', async () => {
    await resetGoogleConnectionState(OWNER, 'work');
    tokensResponse = JSON.stringify({ accessToken: 'new-work', expiresAt: Date.now() + 3_600_000 });
    (fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('profile unavailable'));
    await captureGoogleAccountEmail(OWNER, 'work');
    expect(recordConnectorRegistration).toHaveBeenCalledTimes(1);
    expect(recordConnectorRegistration).toHaveBeenCalledWith({
      ownerDid: OWNER, provider: 'google', slot: 'work', accountEmail: null,
    });
  });

  it('refreshes tokens without resetting cursors or clearing known account identity', async () => {
    grant(['google:gmail:read']);
    setConfig();
    sealedTokens({ expiresAt: 0 });
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true, json: async () => ({ access_token: 'renewed', expires_in: 3600 }),
    });
    await expect(requireGrantAndToken(OWNER, 'google:gmail:read')).resolves.toBe('renewed');
    expect(updateSetMock).not.toHaveBeenCalled();
    expect(recordConnectorRegistration).not.toHaveBeenCalledWith(expect.objectContaining({ accountEmail: null }));
  });
  function credentials() {
    const values = new Map([
      [`google-config:${OWNER}`, JSON.stringify(CONFIG)],
      [`google-config:${OWNER}:work`, JSON.stringify(CONFIG)],
      [`google-oauth:${OWNER}`, JSON.stringify({
        accessToken: 'primary-access', refreshToken: 'primary-refresh', expiresAt: Date.now() + 3_600_000,
      })],
      [`google-oauth:${OWNER}:work`, JSON.stringify({
        accessToken: 'work-access', refreshToken: 'work-refresh', expiresAt: Date.now() + 3_600_000,
      })],
    ]);
    loadMock.mockImplementation(async (field: string) => values.get(field));
    return values;
  }

  it('loads each slot token independently, keeping primary at the unsuffixed field', async () => {
    grant(['google:gmail:read']);
    credentials();
    const [primary, work] = await Promise.all([
      requireGrantAndToken(OWNER, 'google:gmail:read'),
      withConnectorConnection('google', OWNER, 'work', () => requireGrantAndToken(OWNER, 'google:gmail:read')),
    ]);
    expect([primary, work]).toEqual(['primary-access', 'work-access']);
    expect(loadMock).toHaveBeenCalledWith(`google-oauth:${OWNER}`);
    expect(loadMock).toHaveBeenCalledWith(`google-oauth:${OWNER}:work`);
  });

  it('a new slot cannot borrow primary credentials or grants', async () => {
    credentials();
    whereMock.mockImplementation(async (conditions: Array<{ col: string; val: string }>) =>
      conditions.some((condition) => condition.col === 'slot' && condition.val === 'primary')
        ? [{ scopes: ['google:gmail:read'] }] : [],
    );
    await expect(requireGrantAndToken(OWNER, 'google:gmail:read', 'new')).rejects.toThrow('google_no_grant');
    expect(loadMock).not.toHaveBeenCalled();
    grant(['google:gmail:read']);
    await expect(requireGrantAndToken(OWNER, 'google:gmail:read', 'new')).rejects.toThrow('google_no_credential');
    expect(loadMock).not.toHaveBeenCalledWith(`google-oauth:${OWNER}`);
  });

  it('revokeAtGoogle sends only the selected connection token', async () => {
    credentials();
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true });
    await revokeAtGoogle(OWNER, 'work');
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].body as string;
    expect(new URLSearchParams(body).get('token')).toBe('work-refresh');
    expect(loadMock).not.toHaveBeenCalledWith(`google-oauth:${OWNER}`);
  });

  it('invalid_grant tombstones only the failed slot and primary remains usable', async () => {
    const values = credentials();
    values.set(`google-oauth:${OWNER}:work`, JSON.stringify({
      accessToken: 'work-access', refreshToken: 'work-refresh', expiresAt: 0,
    }));
    grant(['google:gmail:read']);
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false, status: 400, text: async () => '{"error":"invalid_grant"}',
    });
    await expect(requireGrantAndToken(OWNER, 'google:gmail:read', 'work')).rejects.toThrow('google_credential_revoked');
    expect(updateWhereMock).toHaveBeenCalledWith(expect.arrayContaining([{ col: 'slot', val: 'work' }]));
    expect(revokeRegistrationMock).toHaveBeenCalledWith(OWNER, 'google', 'work');
    expect(await requireGrantAndToken(OWNER, 'google:gmail:read', 'primary')).toBe('primary-access');
  });

  it('enumerates owner/slot pairs without merging two mailbox grants', async () => {
    whereMock.mockResolvedValue([
      { did: OWNER, slot: 'primary', scopes: ['google:gmail:read'] },
      { did: OWNER, slot: 'work', scopes: ['google:gmail:read'] },
      { did: OWNER, slot: 'send-only', scopes: ['google:gmail:send'] },
    ]);
    expect(await listActiveGrantConnections('google:gmail:read')).toEqual([
      { ownerDid: OWNER, slot: 'primary' }, { ownerDid: OWNER, slot: 'work' },
    ]);
    expect(await listActiveGrantOwners('google:gmail:read')).toEqual([OWNER]);
  });

  it('account-email capture uses selected credentials and tolerates unavailable profile scope', async () => {
    credentials();
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, json: async () => ({ emailAddress: 'work@example.test' }) });
    await captureGoogleAccountEmail(OWNER, 'work');
    expect(recordConnectorRegistration).toHaveBeenCalledWith({
      ownerDid: OWNER, provider: 'google', slot: 'work', accountEmail: 'work@example.test',
    });
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/profile'), expect.objectContaining({
      headers: { Authorization: 'Bearer work-access' },
    }));
    (fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('unavailable'));
    await expect(captureGoogleAccountEmail(OWNER, 'work')).resolves.toBeUndefined();
  });
});
