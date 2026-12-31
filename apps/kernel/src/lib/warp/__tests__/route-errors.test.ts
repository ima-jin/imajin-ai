/**
 * Tests for the Warp route error mapping (#1428).
 *
 * These pin the distinction the routes depend on: a caller missing the grant gets
 * an actionable 403/409, rejected upstream keys get a typed 403, and upstream
 * outages remain 502 without inviting re-authentication against us.
 */
import { describe, it, expect } from 'vitest';
import { warpErrorLogFields, warpErrorResponse } from '../route-errors';
import { WarpApiError } from '../errors';

const CORS = { 'Access-Control-Allow-Origin': 'https://app.imajin.ai' };

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe('gate failures are actionable', () => {
  it('maps a missing warp:dispatch grant to 403', async () => {
    const response = warpErrorResponse(new Error('warp_no_grant: DID has no active grant'), CORS);

    expect(response.status).toBe(403);
    expect(await bodyOf(response)).toMatchObject({ error: 'warp_no_grant' });
  });

  it('maps a missing or revoked sealed key to 409', async () => {
    const response = warpErrorResponse(new Error('warp_no_secret: nothing sealed'), CORS);

    expect(response.status).toBe(409);
    expect(await bodyOf(response)).toMatchObject({ error: 'warp_no_secret' });
  });

  it('maps caller input faults to 400', async () => {
    const response = warpErrorResponse(new Error('warp_invalid_prompt: empty'), CORS);
    expect(response.status).toBe(400);
  });

  it('carries the CORS headers through', () => {
    const response = warpErrorResponse(new Error('warp_no_grant: nope'), CORS);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.imajin.ai');
  });
});

describe('error log allowlist', () => {
  it('includes only status, code and traceId, never arbitrary error properties', () => {
    const err = Object.assign(new WarpApiError('credential-sentinel', {
      status: 403, code: 'unauthorized', traceId: 'trace-log', detail: 'sealed-material-sentinel',
    }), { headers: { authorization: 'authorization-sentinel' } });
    expect(warpErrorLogFields(err)).toEqual({ status: 403, code: 'unauthorized', traceId: 'trace-log' });
  });

  it.each([new Error('credential-sentinel'), 'sealed-material-sentinel', null])(
    'keeps non-Warp failures opaque (%s)', (err) => {
      expect(warpErrorLogFields(err)).toEqual({});
    },
  );
});

describe('upstream failures are reported as upstream', () => {
  it('passes a 4xx through with its problem metadata', async () => {
    const response = warpErrorResponse(
      new WarpApiError('warp_api_error: 402 Insufficient credits', {
        status: 402,
        code: 'insufficient_credits',
        detail: 'Team has no remaining add-on credits',
        retryable: false,
        traceId: 'trace-123',
      }),
      CORS,
    );

    expect(response.status).toBe(402);
    expect(await bodyOf(response)).toEqual({
      error: 'warp_upstream_error',
      upstreamStatus: 402,
      code: 'insufficient_credits',
      detail: 'Team has no remaining add-on credits',
      retryable: false,
      traceId: 'trace-123',
    });
  });

  describe.each([false, true])('org-held key: %s', (orgHeldKey) => {
    it.each([401, 403])('maps upstream %i to an actionable typed 403', async (status) => {
      const response = warpErrorResponse(
        new WarpApiError('untrusted upstream message', {
          status, code: 'unauthorized', traceId: 'trace-rejected',
          detail: 'untrusted upstream detail', retryable: true,
        }),
        CORS,
        { orgHeldKey },
      );

      expect(response.status).toBe(403);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(CORS['Access-Control-Allow-Origin']);
      const body = await bodyOf(response);
      expect(body).toEqual({
        error: 'warp_key_rejected', upstreamStatus: status, retryable: false,
        code: 'unauthorized', traceId: 'trace-rejected',
        detail: expect.stringContaining('/auth/connectors → Warp → Settings'),
      });
      expect(String(body.detail).includes('org-held Warp key')).toBe(orgHeldKey);
      expect(JSON.stringify(body)).not.toContain('untrusted upstream');
    });

    it.each([500, 503])('keeps upstream %i on the 502 path', async (status) => {
      const response = warpErrorResponse(
        new WarpApiError('upstream outage', { status, retryable: true }),
        CORS,
        { orgHeldKey },
      );
      expect(response.status).toBe(502);
      expect(await bodyOf(response)).toEqual({
        error: 'warp_upstream_error', upstreamStatus: status, retryable: true,
      });
    });
  });

  it('omits absent upstream metadata on rejected-key responses', async () => {
    const response = warpErrorResponse(new WarpApiError('rejected', { status: 401 }), CORS);
    expect(await bodyOf(response)).toEqual({
      error: 'warp_key_rejected', upstreamStatus: 401, retryable: false,
      detail: expect.stringContaining('/auth/connectors → Warp → Settings'),
    });
  });

  it('omits problem fields that were absent rather than sending nulls', async () => {
    const response = warpErrorResponse(
      new WarpApiError('warp_api_error: 400 bad', { status: 400 }),
      CORS,
    );

    expect(await bodyOf(response)).toEqual({ error: 'warp_upstream_error', upstreamStatus: 400 });
  });
});

describe('unknown failures stay opaque', () => {
  it('does not leak an unexpected error message to the caller', async () => {
    const response = warpErrorResponse(new Error('Bearer sk-secret-value leaked into a stack'), CORS);

    expect(response.status).toBe(500);
    expect(await bodyOf(response)).toEqual({ error: 'warp_dispatch_failed' });
  });
});
