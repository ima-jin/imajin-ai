/**
 * Tests for GET /warp/api/runs (#1639).
 *
 * The listing is scoped by the *credential*, not by a filter, so what these pin
 * is that the acting DID is always what the read is performed as, and that the
 * query string is translated faithfully — a dropped filter here would silently
 * widen a page rather than fail it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mocks ───────────────────────────────────────────────────────────────────

const { mockRequireAuth, mockRequireAppAuth, mockLogError } = vi.hoisted(() => ({
  mockRequireAuth: vi.fn(), mockRequireAppAuth: vi.fn(), mockLogError: vi.fn(),
}));

vi.mock('@imajin/auth', () => ({
  requireAuth: mockRequireAuth,
  requireAppAuth: mockRequireAppAuth,
  resolveActingDid: (identity: { id: string }) => identity.id,
}));

vi.mock('@/src/lib/kernel/cors', () => ({
  corsHeaders: () => ({ 'Access-Control-Allow-Origin': 'https://app.imajin.ai' }),
  corsOptions: () => new Response(null, { status: 204 }),
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ error: mockLogError, info: vi.fn(), warn: vi.fn() }),
}));

vi.mock('@/src/lib/warp/dispatch', () => ({
  listAgentRuns: vi.fn(),
}));

import { GET, OPTIONS } from '../route';
import { listAgentRuns } from '@/src/lib/warp/dispatch';
import { WarpApiError, WarpRunAccessError } from '@/src/lib/warp/errors';
import { makeAgentRun } from '@/src/lib/warp/__tests__/run-fixture';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const OWNER_DID = 'did:imajin:veteze';
const PAGE = {
  runs: [makeAgentRun({ runId: 'run-1' })],
  hasNextPage: true,
  nextCursor: 'cursor-2',
};

type RouteRequest = Parameters<typeof GET>[0];

function makeReq(query = '', headers?: HeadersInit): RouteRequest {
  return {
    headers: new Headers(headers),
    url: `https://kernel.test/warp/api/runs${query}`,
  } as unknown as RouteRequest;
}

/** Filters the route derived from the query string. */
function filters(): Record<string, unknown> {
  const call = vi.mocked(listAgentRuns).mock.calls.at(-1);
  return (call?.[1] ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireAuth.mockResolvedValue({ identity: { id: OWNER_DID } });
  mockRequireAppAuth.mockResolvedValue({ notAppToken: true });
  vi.mocked(listAgentRuns).mockResolvedValue(PAGE);
});

describe.each([false, true])('upstream failures (org-held key: %s)', (orgHeldKey) => {
  it.each([401, 403, 500, 503])('returns and logs safe metadata for upstream %i', async (status) => {
    const orgDid = 'did:imajin:artifact';
    mockRequireAuth.mockResolvedValueOnce({
      identity: { id: OWNER_DID, ...(orgHeldKey ? { actingAs: orgDid } : {}) },
    });
    const err = Object.assign(new WarpApiError('credential-sentinel', {
      status, code: 'provider_failure', traceId: 'trace-runs', detail: 'sealed-material-sentinel',
    }), { headers: { authorization: 'authorization-sentinel' } });
    vi.mocked(listAgentRuns).mockRejectedValueOnce(err);

    const res = await GET(makeReq('', {
      authorization: 'authorization-sentinel', ...(orgHeldKey ? { 'x-acting-as': orgDid } : {}),
    }));

    expect(listAgentRuns).toHaveBeenCalledWith(
      orgHeldKey ? orgDid : OWNER_DID, {},
      ...(orgHeldKey ? [{ actorDid: OWNER_DID, actingAs: orgDid }] : []),
    );
    expect(res.status).toBe(status >= 500 ? 502 : 403);
    const body = await res.json();
    expect(body).toMatchObject({
      error: status >= 500 ? 'warp_upstream_error' : 'warp_key_rejected', upstreamStatus: status,
      code: 'provider_failure', traceId: 'trace-runs',
    });
    if (status < 500) {
      expect(body.detail).toContain('/auth/connectors → Warp → Settings');
      expect(body.detail.includes('org-held Warp key')).toBe(orgHeldKey);
      expect(body.retryable).toBe(false);
      expect(JSON.stringify(body)).not.toContain('sentinel');
    }
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.imajin.ai');
    expect(mockLogError).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith(
      { status, code: 'provider_failure', traceId: 'trace-runs' }, 'Warp run list failed',
    );
  });

  it('does not log unexpected error messages or attached request material', async () => {
    mockRequireAuth.mockResolvedValueOnce({
      identity: { id: OWNER_DID, ...(orgHeldKey ? { actingAs: 'did:imajin:artifact' } : {}) },
    });
    vi.mocked(listAgentRuns).mockRejectedValueOnce(Object.assign(new Error('credential-sentinel'), {
      sealed: 'sealed-material-sentinel', headers: { authorization: 'authorization-sentinel' },
    }));
    const res = await GET(makeReq());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'warp_dispatch_failed' });
    expect(mockLogError).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith({}, 'Warp run list failed');
  });
});

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('GET /warp/api/runs', () => {
  it('retains the member actor while listing in the authenticated acting-as-org context', async () => {
    mockRequireAuth.mockResolvedValueOnce({ identity: { id: OWNER_DID, actingAs: 'did:imajin:org' } });
    await GET(makeReq());
    expect(listAgentRuns).toHaveBeenCalledWith('did:imajin:org', {}, {
      actorDid: OWNER_DID, actingAs: 'did:imajin:org',
    });
  });
  it('returns a detail-free 403 for an unauthorized ancestor filter', async () => {
    vi.mocked(listAgentRuns).mockRejectedValueOnce(new WarpRunAccessError());
    const res = await GET(makeReq('?ancestorRunId=foreign-run'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'warp_run_forbidden' });
  });
  it('returns 401 without a lookup when unauthenticated', async () => {
    mockRequireAuth.mockResolvedValueOnce({ error: 'Unauthorized', status: 401 });

    const res = await GET(makeReq());

    expect(res.status).toBe(401);
    expect(listAgentRuns).not.toHaveBeenCalled();
  });

  it('lists as the acting DID and returns the page plus its cursor', async () => {
    const res = await GET(makeReq());

    expect(listAgentRuns).toHaveBeenCalledWith(OWNER_DID, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ hasNextPage: true, nextCursor: 'cursor-2' });
  });

  it('forwards every documented filter', async () => {
    await GET(
      makeReq(
        '?name=veteze-jin&state=QUEUED&state=INPROGRESS' +
          '&environmentId=ENVUID&createdAfter=2026-08-01T00:00:00Z&cursor=c1' +
          '&ancestorRunId=run-ancestor-1&limit=50',
      ),
    );

    expect(filters()).toEqual({
      name: 'veteze-jin',
      states: ['QUEUED', 'INPROGRESS'],
      environmentId: 'ENVUID',
      createdAfter: '2026-08-01T00:00:00Z',
      cursor: 'c1',
      ancestorRunId: 'run-ancestor-1',
      limit: 50,
    });
  });

  it('drops a blank or unparseable filter rather than forwarding an empty one', async () => {
    await GET(makeReq('?name=%20%20&state=&limit=abc'));

    expect(filters()).toEqual({});
  });

  it('returns 403 when the caller holds no warp:dispatch grant', async () => {
    vi.mocked(listAgentRuns).mockRejectedValueOnce(new Error('warp_no_grant: nope'));

    const res = await GET(makeReq());

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'warp_no_grant' });
  });

  it('maps an upstream failure through the shared error mapping', async () => {
    vi.mocked(listAgentRuns).mockRejectedValueOnce(
      new WarpApiError('warp_api_error: 429 Too many requests', {
        status: 429,
        retryable: true,
      }),
    );

    const res = await GET(makeReq());

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ retryable: true });
  });

  it('carries the CORS headers and answers pre-flight', async () => {
    const res = await GET(makeReq());
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.imajin.ai');

    expect((await OPTIONS(makeReq())).status).toBe(204);
  });
});
