import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { exchangeAppSignInCode, matchesSignInState } from '../src/sign-in';

const opaque = () => randomBytes(32).toString('hex');
describe('framework-independent app sign-in', () => {
  it('shares strict timing-safe state validation with the Next handlers', () => {
    const state = opaque();
    expect(matchesSignInState(state, state)).toBe(true);
    for (const candidate of [undefined, '', opaque(), 'a', 'é'.repeat(64)]) {
      expect(matchesSignInState(state, candidate)).toBe(false);
    }
    expect(matchesSignInState(null, state)).toBe(false);
  });
  it('exchanges using proof over the exact app/code/nonce/timestamp and never caller identity', async () => {
    const code = opaque();
    const state = opaque();
    const signature = opaque();
    const sign = vi.fn(() => signature);
    const response = { subjectDid: 'did:imajin:owner', attestationId: 'att_test', token: opaque() };
    const fetchImpl = vi.fn().mockResolvedValue(Response.json(response));
    expect(await exchangeAppSignInCode({ authUrl: 'https://kernel.example/', appDid: 'did:imajin:box', code, state, sign, fetchImpl }))
      .toEqual(response);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://kernel.example/auth/api/apps/token');
    const body = JSON.parse(init.body);
    expect(sign).toHaveBeenCalledWith(`${body.appDid}:${code}:${body.nonce}:${body.timestamp}`);
    expect(body).toEqual({ appDid: 'did:imajin:box', code, state, nonce: expect.any(String), timestamp: expect.any(String), signature });
    expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' });
  });
  it.each([null, {}, { subjectDid: 'not-a-did' }, { subjectDid: 'did:imajin:owner', attestationId: '', token: '' }])('refuses malformed exchange %j', async response => {
    await expect(exchangeAppSignInCode({
      authUrl: 'https://kernel.example', appDid: 'did:imajin:box', code: opaque(), state: opaque(), sign: opaque,
      fetchImpl: vi.fn().mockResolvedValue(Response.json(response)),
    })).rejects.toThrow('Invalid authorization response');
  });
});
