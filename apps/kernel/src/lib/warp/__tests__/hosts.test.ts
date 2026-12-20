import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ load: vi.fn(), seal: vi.fn() }));
vi.mock('@/src/lib/vault', () => ({ loadAndUnseal: h.load, sealAndStore: h.seal }));
import { authorizeWorkerHost, readWorkerHosts, warpHostsField, writeWorkerHosts } from '../hosts';
import { isWorkerHost, parseWorkerHost, parseWorkerHosts } from '../host-policy';
import { warpErrorResponse } from '../route-errors';
import { WarpHostError } from '../errors';

beforeEach(() => { vi.resetAllMocks(); });

describe('exact self-hosted worker policy', () => {
  it.each([null, 4, true, {}, [], '', ' ', ' worker', 'worker ', 'a/b', 'a:b', 'a\nb', 'a'.repeat(129),
    'warp', 'warp-hosted', 'warpanything', 'worker\n', 'worker\r'])('rejects malformed or hosted target %j', value => {
    expect(isWorkerHost(value)).toBe(false);
    expect(() => parseWorkerHost(value)).toThrow(WarpHostError);
  });
  it.each(['imajin-ml', 'my_host.1', 'A'.repeat(128), 'Warp-worker'])('preserves valid token %s', host => {
    expect(parseWorkerHost(host)).toBe(host);
  });
  it('allows omission, but does not interpret null as omission', async () => {
    expect(parseWorkerHost(undefined)).toBeUndefined();
    await authorizeWorkerHost('did:person', undefined);
    expect(h.load).not.toHaveBeenCalled();
  });
  it.each([undefined, null, {}, 'worker', [null], ['warp-worker'], ['a', 'a'],
    Array.from({ length: 101 }, (_, i) => `worker-${i}`)])('rejects invalid registration %j', async hosts => {
    expect(() => parseWorkerHosts(hosts)).toThrow(WarpHostError);
    await expect(writeWorkerHosts('did:person', hosts)).rejects.toMatchObject({ status: 400 });
    expect(h.seal).not.toHaveBeenCalled();
  });
  it('accepts the exact registration count boundary', () => {
    const hosts = Array.from({ length: 100 }, (_, i) => `worker-${i}`);
    expect(parseWorkerHosts(hosts)).toEqual(hosts);
  });
});

describe('principal-keyed worker registrations', () => {
  it.each(['did:person', 'did:org'])('stores and revokes through signed vault history for %s', async did => {
    expect(await writeWorkerHosts(did, ['imajin-ml'])).toEqual(['imajin-ml']);
    expect(h.seal).toHaveBeenLastCalledWith(warpHostsField(did), '["imajin-ml"]');
    expect(await writeWorkerHosts(did, [])).toEqual([]);
    expect(h.seal).toHaveBeenLastCalledWith(warpHostsField(did), '[]');
  });
  it('treats absent registration as denied, never a hosted default', async () => {
    expect(await readWorkerHosts('did:person')).toEqual([]);
    await expect(authorizeWorkerHost('did:person', 'missing')).rejects.toMatchObject({ status: 403 });
  });
  it('uses only the acting org configuration, not personal or node registrations', async () => {
    h.load.mockImplementation(async field => field === warpHostsField('did:org') ? '["org-worker"]' : '["personal-worker"]');
    await authorizeWorkerHost('did:org', 'org-worker');
    await expect(authorizeWorkerHost('did:org', 'personal-worker')).rejects.toMatchObject({ code: 'warp_host_forbidden' });
    expect(h.load.mock.calls.every(([field]) => field === warpHostsField('did:org'))).toBe(true);
  });
  it.each(['{', '{}', 'null', '["warp-hosted"]', '["a","a"]'])('fails closed on corrupt stored config %s', async stored => {
    h.load.mockResolvedValue(stored);
    await expect(authorizeWorkerHost('did:person', 'worker')).rejects.toMatchObject({ status: 503 });
  });
  it('fails closed on vault read failure without disclosing diagnostics', async () => {
    h.load.mockRejectedValue(new Error('private vault diagnostics'));
    await expect(readWorkerHosts('did:org')).rejects.toMatchObject({
      status: 503, code: 'warp_hosts_unavailable', message: 'Worker registration unavailable; no run dispatched',
    });
  });
  it.each([400, 403, 503])('maps worker denial to HTTP %s without fallback', async status => {
    const response = warpErrorResponse(new WarpHostError(status, 'warp_host_error', 'safe detail'), {});
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: 'warp_host_error', detail: 'safe detail' });
  });
});
