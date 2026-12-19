import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { oauthMcpFixture, fixtureOrigin, fixtureResource } from './remote-mcp-fixture';

const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../egress-fetch', () => ({ egressSafeFetch: h.fetch }));
import {
  discoverRemoteOAuth, registerRemoteClient, remotePkce, remoteAuthorizeUrl,
  remoteTokenExchange, remoteTools, remoteRpc, remoteUrl, requestedScopes, revokeRemoteTokens,
} from '../remote-mcp-protocol';

let fixture: Awaited<ReturnType<typeof oauthMcpFixture>>;
beforeEach(async () => {
  fixture = await oauthMcpFixture();
  h.fetch.mockReset().mockImplementation((url, init, options) => {
    expect(options).toMatchObject({ allowPrivate: false, timeoutMs: 30_000 });
    if (!url.startsWith(fixtureOrigin)) throw new Error('Fixture target refused');
    return fixture.fetch(url, init);
  });
});
afterEach(async () => { await fixture.close(); });
async function connected() {
  const oauth = await discoverRemoteOAuth(fixtureResource);
  const redirect = 'https://kernel.example.test/auth/connectors/remote';
  const clientId = await registerRemoteClient(oauth, redirect);
  const pkce = remotePkce();
  fixture.state.challenge = pkce.challenge;
  const tokens = await remoteTokenExchange(oauth, clientId, ['read'], {
    code: fixture.state.code, verifier: pkce.verifier, redirectUri: redirect,
  });
  return { oauth, clientId, tokens, redirect, pkce };
}
describe('local OAuth MCP protocol', () => {
  it.each([
    'Basic realm="fixture"', 'Bearer realm="fixture"', 'Bearer resource_metadata=""',
    'Bearer resource_metadata="unterminated', `NotBearer resource_metadata="${fixtureOrigin}/resource"`,
  ])('refuses malformed OAuth challenge %s', async challenge => {
    h.fetch.mockResolvedValueOnce(new Response(null, { status: 401, headers: { 'WWW-Authenticate': challenge } }));
    await expect(discoverRemoteOAuth(fixtureResource)).rejects.toMatchObject({ status: 502 });
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });
  it('discovers challenge/resource/issuer metadata, registers a public client, uses S256 and resource on code + refresh', async () => {
    const { oauth, clientId, tokens, redirect, pkce } = await connected();
    const state = randomBytes(32).toString('base64url');
    const authorize = new URL(remoteAuthorizeUrl(oauth, clientId, redirect, state, pkce.challenge, ['read']));
    expect(authorize.searchParams.get('scope')).toBe('read');
    expect(authorize.searchParams.get('resource')).toBe(fixtureResource);
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize.searchParams.has('code_verifier')).toBe(false);
    expect(requestedScopes(oauth)).toEqual(['read']);
    expect(fixture.state.calls.slice(0, 4)).toEqual([
      'POST /mcp', 'GET /resource', 'GET /.well-known/oauth-authorization-server/issuer', 'POST /register',
    ]);
    expect(await remoteTools(oauth, tokens)).toEqual([
      { name: 'read_record', readOnlyHint: true }, { name: 'write_record', readOnlyHint: false },
    ]);
    const refreshed = await remoteTokenExchange(oauth, clientId, ['read'], { refreshToken: tokens.refreshToken! });
    expect(createHash('sha256').update(refreshed.accessToken).digest('hex'))
      .not.toBe(createHash('sha256').update(tokens.accessToken).digest('hex'));
    expect(fixture.state.tokenForms.at(-1)?.get('grant_type')).toBe('refresh_token');
    await revokeRemoteTokens(oauth, clientId, refreshed);
    expect(fixture.state.revoked).toBe(2);
  });
  it.each(['http://example.test/mcp', 'file:///etc/passwd', 'https://user:pass@example.test/mcp', 'https://example.test/mcp?token=x', 'https://example.test/#part'])('refuses unsafe URL %s', url => {
    expect(() => remoteUrl(url)).toThrow();
  });
  it.each(['resource', 'issuer', 'pkce', 'public-client', 'redirect'])('refuses invalid %s discovery', async kind => {
    if (kind === 'resource') fixture.state.resourceOverride = `${fixtureOrigin}/different`;
    if (kind === 'issuer') fixture.state.issuerOverride = 'https://other.example.test/';
    if (kind === 'pkce') fixture.state.challengeMethods = ['plain'];
    if (kind === 'public-client') fixture.state.authMethods = ['client_secret_basic'];
    if (kind === 'redirect') fixture.state.redirectMetadata = true;
    await expect(discoverRemoteOAuth(fixtureResource)).rejects.toMatchObject({ status: 502 });
  });
  it('refuses undeclared, duplicate and readless scope selections', async () => {
    const oauth = await discoverRemoteOAuth(fixtureResource);
    for (const scopes of [['admin'], ['act'], ['read', 'read'], []]) {
      expect(() => requestedScopes(oauth, scopes)).toThrow();
    }
  });
  it('refuses incorrect verifier, token escalation, credential echo and duplicate/paginating tool cycles', async () => {
    const { oauth, clientId, tokens, redirect } = await connected();
    await expect(remoteTokenExchange(oauth, clientId, ['read'], {
      code: fixture.state.code, verifier: remotePkce().verifier, redirectUri: redirect,
    })).rejects.toMatchObject({ status: 502 });
    fixture.state.echo = true;
    await expect(remoteRpc(oauth, tokens, 'tools/call', { name: 'read_record' })).rejects.toMatchObject({ status: 502 });
    fixture.state.repeatTool = true;
    await expect(remoteTools(oauth, tokens)).rejects.toMatchObject({ status: 502 });
    fixture.state.repeatTool = false; fixture.state.nextCursor = true;
    await expect(remoteTools(oauth, tokens)).rejects.toMatchObject({ status: 502 });
    fixture.state.grantedScope = 'read act';
    await expect(remoteTokenExchange(oauth, clientId, ['read'], { refreshToken: tokens.refreshToken! }))
      .rejects.toMatchObject({ status: 502 });
  });
  it('treats missing hints as write-capable and tolerates provider revoke failure', async () => {
    const { oauth, clientId, tokens } = await connected();
    fixture.state.omitHint = true;
    expect((await remoteTools(oauth, tokens)).every(tool => !tool.readOnlyHint)).toBe(true);
    fixture.state.failRevoke = true;
    await expect(revokeRemoteTokens(oauth, clientId, tokens)).resolves.toBeUndefined();
  });
  it('refuses oversized metadata and network errors without exposing diagnostics', async () => {
    h.fetch.mockResolvedValueOnce(new Response('x'.repeat(270_000)));
    await expect(discoverRemoteOAuth(fixtureResource)).rejects.toMatchObject({ status: 502, message: 'Remote MCP exchange unavailable' });
    h.fetch.mockRejectedValueOnce(new Error(randomBytes(32).toString('hex')));
    await expect(discoverRemoteOAuth(fixtureResource)).rejects.toMatchObject({ status: 502, message: 'Remote MCP exchange unavailable' });
  });
});
