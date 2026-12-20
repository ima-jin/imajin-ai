import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  auth: vi.fn(), appAuth: vi.fn(), key: vi.fn(), load: vi.fn(), lookup: vi.fn(),
  emit: vi.fn(), receipt: vi.fn(), brief: vi.fn(), publish: vi.fn(),
}));
vi.mock('@imajin/auth', () => ({
  requireAuth: h.auth, requireAppAuth: h.appAuth,
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('@imajin/bus', () => ({ publish: h.publish }));
vi.mock('@/src/lib/vault', () => ({ loadAndUnseal: h.load }));
vi.mock('../connector', () => ({ requireAgentKey: h.key }));
vi.mock('@/src/lib/kernel/lookup', () => ({ lookupIdentity: h.lookup }));
vi.mock('../environment', () => ({ readEnvironmentId: vi.fn() }));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeDid: vi.fn().mockResolvedValue('') }));
vi.mock('../brief-ledger', () => ({ recordWarpBrief: h.brief, recordWarpBriefDispatchFailed: vi.fn() }));
vi.mock('../loop-emit', () => ({ emitWarpRunLoopEvent: h.emit }));
vi.mock('../run-watch-sweep', () => ({ claimTerminalPublish: vi.fn() }));
vi.mock('../run-access', async () => ({
  ...await import('./run-access-stub'), readRunReceipt: h.receipt,
}));
vi.mock('../dispatch', async importOriginal => ({
  ...await importOriginal<typeof import('../dispatch')>(), watchRun: vi.fn(),
}));
import { POST } from '../../../../app/warp/api/dispatch/route';
import { getAgentRun, listAgentRuns, watchRun } from '../dispatch';
import { recordWarpBrief } from '../brief-ledger';

const PERSON = 'did:imajin:person';
const ORG = 'did:imajin:org';
const RUN = 'run-worker-test';
const HOST = 'imajin-ml';
const brief = { hash: 'a'.repeat(64), assetId: 'asset_test', storage: 'full-text', browserTesting: 'no' };

function request(body: unknown, org = false) {
  return new NextRequest('https://kernel.test/warp/api/dispatch', {
    method: 'POST', headers: org ? { 'x-acting-as': ORG } : {}, body: JSON.stringify(body),
  });
}

function provider(value: unknown, status = 200) {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(value), { status }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn());
  h.auth.mockResolvedValue({ identity: { id: PERSON } });
  h.key.mockResolvedValue('mock-provider-credential');
  h.lookup.mockImplementation(async did => ({ did, handle: did === ORG ? 'business' : 'person' }));
  h.load.mockImplementation(async field => field === `warp-worker-hosts:${PERSON}` ? JSON.stringify([HOST]) : '[]');
  h.emit.mockResolvedValue(true);
  h.receipt.mockResolvedValue(null);
  h.brief.mockResolvedValue(brief);
  h.publish.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe('HTTP dispatch through real client and worker authorization, mocked Warp API', () => {
  it.each([false, true])('routes the exact registered host in personal/org context (org=%s)', async org => {
    const did = org ? ORG : PERSON;
    h.auth.mockResolvedValue({ identity: { id: PERSON, ...(org ? { actingAs: ORG } : {}) } });
    h.load.mockImplementation(async field => field === `warp-worker-hosts:${did}` ? JSON.stringify([HOST]) : '[]');
    provider({ run_id: RUN, state: 'QUEUED' });
    const response = await POST(request({ prompt: 'go', host: HOST, environmentId: 'env-test' }, org));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ runId: RUN, host: HOST });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toMatch(/\/agent\/run$/);
    expect(JSON.parse(init!.body as string)).toEqual({
      prompt: 'go', config: { name: `${org ? 'business' : 'person'}-jin`, worker_host: HOST, environment_id: 'env-test' },
    });
    expect(h.load).toHaveBeenCalledWith(`warp-worker-hosts:${did}`);
    expect(h.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'loop.started', principalDid: did, host: HOST }));
  });
  it('preserves the no-host payload and does not read worker configuration', async () => {
    provider({ run_id: RUN });
    const response = await POST(request({ prompt: 'go' }));
    expect(response.status).toBe(201);
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({
      prompt: 'go', config: { name: 'person-jin' },
    });
    expect(h.load).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ host: null });
  });
  it.each(['unknown', 'foreign-worker'])('denies unregistered %s without dispatch or brief writes', async host => {
    const response = await POST(request({ prompt: 'go', host }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'warp_host_forbidden' });
    expect(fetch).not.toHaveBeenCalled();
    expect(recordWarpBrief).not.toHaveBeenCalled();
    expect(watchRun).not.toHaveBeenCalled();
  });
  it('does not borrow a personal worker while acting as an org', async () => {
    h.auth.mockResolvedValue({ identity: { id: PERSON, actingAs: ORG } });
    const response = await POST(request({ prompt: 'go', host: HOST }, true));
    expect(response.status).toBe(403);
    expect(h.load).toHaveBeenCalledTimes(1);
    expect(h.load).toHaveBeenCalledWith(`warp-worker-hosts:${ORG}`);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([null, '', ' ', 12, [], {}, 'worker/path', 'worker id', 'x'.repeat(129), 'warp-hosted', ' worker '])(
    'refuses invalid host %j rather than dropping it', async host => {
      const response = await POST(request({ prompt: 'go', host }));
      expect(response.status).toBe(400);
      expect(fetch).not.toHaveBeenCalled();
    });
  it.each([null, [], 42])('refuses a non-object body %j', async body => {
    expect((await POST(request(body))).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([401, 403])('does not reach Warp when authentication or act-as is refused (%s)', async status => {
    h.auth.mockResolvedValue({ error: 'Denied', status });
    expect((await POST(request({ prompt: 'go', host: HOST }, true))).status).toBe(status);
    expect(h.load).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('does not reach Warp if dispatch custody refuses', async () => {
    h.key.mockRejectedValueOnce(new Error('warp_no_grant'));
    expect((await POST(request({ prompt: 'go', host: HOST }))).status).toBe(403);
    expect(h.load).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('refuses unreadable allowlists without hosted fallback', async () => {
    h.load.mockRejectedValueOnce(new Error('private diagnostics'));
    const response = await POST(request({ prompt: 'go', host: HOST }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private diagnostics');
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([400, 503])('never retries a provider worker refusal (%s) without host', async status => {
    provider({ title: 'Unavailable' }, status);
    expect((await POST(request({ prompt: 'go', host: HOST }))).status).toBe(status === 400 ? 400 : 502);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each(['foreign-worker', 'warp-hosted'])('reports an accepted provider host mismatch (%s) without retry', async actual => {
    provider({ run_id: RUN, agent_config: { worker_host: actual } });
    const response = await POST(request({ prompt: 'go', host: HOST }));
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: 'warp_host_mismatch', runId: RUN, accepted: true, retryable: false,
    });
    expect(h.emit).toHaveBeenCalledWith(expect.objectContaining({ host: actual }));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('run host projection', () => {
  it.each(['agent_config', 'config'])('projects %s.worker_host in get and list', async field => {
    const run = { run_id: RUN, [field]: { worker_host: HOST } };
    provider(run);
    expect(await getAgentRun(PERSON, RUN)).toMatchObject({ host: HOST });
    provider({ runs: [run] });
    expect((await listAgentRuns(PERSON)).runs[0]).toMatchObject({ host: HOST });
  });
  it('recovers the retained signed target when sparse provider reads omit it', async () => {
    h.receipt.mockResolvedValue({ principalDid: PERSON, parentRunId: null, host: HOST });
    provider({ run_id: RUN });
    expect(await getAgentRun(PERSON, RUN)).toMatchObject({ host: HOST });
    provider({ runs: [{ run_id: RUN }] });
    expect((await listAgentRuns(PERSON)).runs[0]).toMatchObject({ host: HOST });
  });
  it('does not override provider-reported execution host with the requested target', async () => {
    h.receipt.mockResolvedValue({ principalDid: PERSON, host: HOST });
    provider({ run_id: RUN, agent_config: { worker_host: 'actual-worker' } });
    expect(await getAgentRun(PERSON, RUN)).toMatchObject({ host: 'actual-worker' });
  });
  it('returns null for legacy runs without a recorded target', async () => {
    provider({ run_id: RUN });
    expect(await getAgentRun(PERSON, RUN)).toMatchObject({ host: null });
  });
});
