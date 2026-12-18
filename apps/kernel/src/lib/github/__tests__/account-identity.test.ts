import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubAccountLogin, readGithubAccountLogin } from '../account-identity';

afterEach(() => vi.unstubAllGlobals());

describe('GitHub non-secret account identity', () => {
  it.each(['artifactadsinc', 'ryan-artifact-jin', 'A', 'a'.repeat(39)])('accepts a provider login %s', login => {
    expect(githubAccountLogin(login)).toBe(login);
  });
  it.each([null, undefined, {}, 123, '', '@login', 'user@example.test', '-login', 'login-', 'a'.repeat(40), 'raw\nerror'])(
    'refuses missing or malformed display metadata %#', login => {
      expect(githubAccountLogin(login)).toBeNull();
    },
  );
  it('fetches only /user server-side and returns only the validated login', async () => {
    const accessToken = randomBytes(32).toString('hex');
    const fetcher = vi.fn().mockResolvedValue(Response.json({ login: 'operator', email: 'ignored', access_token: accessToken }));
    vi.stubGlobal('fetch', fetcher);
    expect(await readGithubAccountLogin({ accessToken })).toBe('operator');
    expect(fetcher).toHaveBeenCalledWith('https://api.github.com/user', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${accessToken}` }),
      redirect: 'error', cache: 'no-store',
    }));
  });
  it('does not read a failed response body into display metadata', async () => {
    const json = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json }));
    expect(await readGithubAccountLogin({ accessToken: randomBytes(32).toString('hex') })).toBeNull();
    expect(json).not.toHaveBeenCalled();
  });
  it.each([{}, null, { login: '<invalid>' }])('handles missing or invalid profile responses %#', async body => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)));
    expect(await readGithubAccountLogin({ accessToken: randomBytes(32).toString('hex') })).toBeNull();
  });
});
