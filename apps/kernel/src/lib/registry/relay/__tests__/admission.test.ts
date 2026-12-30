import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isOperationIngestion, limitRelaySubmission, relayAdmissionPolicy, usesProtocolAdmission } from '../admission';

const mocks = vi.hoisted(() => ({ rateLimit: vi.fn() }));
vi.mock('@imajin/config', () => ({
  getClientIP: (request: Request) => request.headers.get('x-forwarded-for') ?? '127.0.0.1',
  rateLimit: mocks.rateLimit,
}));

const operations = '/proof/v1/operations';
const blob = '/content/id/blob/cid';
const nativeProof = `${Buffer.from(JSON.stringify({
  alg: 'EdDSA', typ: 'did:dfos:identity-proof', kid: 'did:dfos:test#key_test',
})).toString('base64url')}.e30.AA`;
const request = (method = 'POST', headers = {}) => new Request('https://relay.example', { method, headers });

beforeEach(() => mocks.rateLimit.mockReset().mockReturnValue({ limited: false, retryAfter: 0 }));

describe('protocol admission dispatch is not authorization', () => {
  it('exempts only credential-free operation ingestion, including the supported trailing slash', () => {
    expect(isOperationIngestion('POST', operations)).toBe(true);
    expect(usesProtocolAdmission(request(), operations)).toBe(true);
    expect(usesProtocolAdmission(request(), `${operations}/`)).toBe(true);
    expect(usesProtocolAdmission(request('POST', { cookie: 'session=present' }), operations)).toBe(false);
    expect(usesProtocolAdmission(request('POST', { authorization: 'Bearer present' }), operations)).toBe(false);
    expect(usesProtocolAdmission(request('PUT'), blob)).toBe(false);
  });

  it.each([['POST', operations], ['PUT', blob]])(
    'routes native proof %s %s to upstream without claiming it is verified', (method, path) => {
      for (const scheme of ['DFOS', 'dfos']) {
        expect(usesProtocolAdmission(request(method, { authorization: `${scheme} ${nativeProof}` }), path)).toBe(true);
      }
    },
  );

  it.each(['DFOS invalid', 'DFOS a.b.c', `DFOS ${'a'.repeat(4097)}`, 'DFOS ', 'Basic value'])(
    'does not exempt malformed or other credentials: %s', authorization => {
      expect(usesProtocolAdmission(request('POST', { authorization }), operations)).toBe(false);
    },
  );

  it.each([
    ['PUT', operations], ['PATCH', operations], ['DELETE', operations],
    ['POST', `${operations}/extra`], ['POST', '/index/v0/identities'],
    ['POST', '/signing/v0/requests'], ['POST', blob], ['PUT', `${blob}/extra`],
    ['PUT', '/content/id/blob'], ['GET', operations],
  ])('never exempts %s %s, even with a forged native proof', (method, path) => {
    expect(usesProtocolAdmission(request(method, { authorization: `DFOS ${nativeProof}` }), path)).toBe(false);
  });
});

describe('admission abuse budgets', () => {
  it('charges a global budget before allocating the namespaced client bucket', () => {
    expect(limitRelaySubmission(request('POST', { 'x-forwarded-for': '192.0.2.1' }), operations)).toBeNull();
    expect(mocks.rateLimit.mock.calls).toEqual([
      ['relay:write:global', 3000, 60_000], ['relay:write:ip:192.0.2.1', 1200, 60_000],
    ]);
  });

  it.each([1, 2])('returns 429 and Retry-After when budget %s is exhausted', async call => {
    mocks.rateLimit.mockImplementationOnce(() => ({ limited: call === 1, retryAfter: 7 }));
    if (call === 2) mocks.rateLimit.mockReturnValueOnce({ limited: true, retryAfter: 9 });
    const response = limitRelaySubmission(request('PUT'), blob)!;
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe(call === 1 ? '7' : '9');
    expect(await response.json()).toEqual({ error: 'relay submission rate exceeded' });
    expect(mocks.rateLimit).toHaveBeenCalledTimes(call);
  });

  it('does not consume write budgets for reads or unrelated routes', () => {
    expect(limitRelaySubmission(request('GET'), operations)).toBeNull();
    expect(limitRelaySubmission(request(), '/elsewhere')).toBeNull();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
  });

  it('shares the operation admission budget across anonymous and named submissions', () => {
    expect(relayAdmissionPolicy()).toBe(true);
    expect(mocks.rateLimit).toHaveBeenCalledWith('relay:operations:admission', 3000, 60_000);
    mocks.rateLimit.mockReturnValueOnce({ limited: true, retryAfter: 1 });
    expect(relayAdmissionPolicy()).toBe(false);
  });
});
