import { randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authorizeOpsEvent } from '../ops-events-auth';
import { OPS_EVENTS_KEY_PURPOSE } from '../ops-events-purpose';

const vault = vi.hoisted(() => vi.fn());
vi.mock('../../vault/internal-secret', () => ({ getInternalSecret: vault }));
let scoped: string;
let legacy: string;
beforeEach(() => {
  scoped = randomBytes(32).toString('hex');
  legacy = randomBytes(32).toString('hex');
  vi.stubEnv('AUTH_INTERNAL_API_KEY', legacy);
  vault.mockReset().mockResolvedValue(scoped);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function request(path = '/jin/api/internal/ops-events', method = 'POST', header = 'x-ops-events-key', key = scoped) {
  return new NextRequest(`http://localhost${path}`, { method, headers: { [header]: key } });
}

it('uses an independent vault purpose for the scoped POST credential', async () => {
  vi.stubEnv('AUTH_INTERNAL_API_KEY', '');
  expect(await authorizeOpsEvent(request())).toBe(true);
  expect(vault).toHaveBeenCalledTimes(1);
  expect(vault).toHaveBeenCalledWith(OPS_EVENTS_KEY_PURPOSE);
  expect(OPS_EVENTS_KEY_PURPOSE).toBe('kernel.ops-events');
});

it('retains legacy kernel-owned callers without reading or distributing their key', async () => {
  expect(await authorizeOpsEvent(request(undefined, undefined, 'x-internal-key', legacy))).toBe(true);
  expect(vault).not.toHaveBeenCalled();
});

it.each(['x-internal-key', 'authorization'])('does not promote the scoped token through %s', async header => {
  expect(await authorizeOpsEvent(request(undefined, undefined, header))).toBe(false);
  expect(vault).not.toHaveBeenCalled();
});

it.each([
  ['/jin/api/internal/ops-events', 'GET'],
  ['/jin/api/internal/ops-events', 'PUT'],
  ['/jin/api/internal/session-events', 'POST'],
  ['/notify/api/internal/ack', 'POST'],
  ['/jin/api/internal/ops-events/', 'POST'],
])('rejects scoped credential outside exact POST: %s %s', async (path, method) => {
  expect(await authorizeOpsEvent(request(path, method))).toBe(false);
  expect(vault).not.toHaveBeenCalled();
});

it.each(['', 'wrong', 'x'.repeat(64), 'é'.repeat(32)])('refuses absent, wrong-length or equal-byte-length wrong tokens: %j', async key => {
  expect(await authorizeOpsEvent(request(undefined, undefined, undefined, key))).toBe(false);
});

it.each([undefined, ''])('fails closed on missing vault custody: %j', async value => {
  vault.mockResolvedValueOnce(value);
  expect(await authorizeOpsEvent(request())).toBe(false);
});

it('sanitizes vault failure without accepting an environment credential as fallback', async () => {
  vault.mockRejectedValueOnce(new Error(scoped));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await authorizeOpsEvent(request())).toBe(false);
  expect(log).not.toHaveBeenCalled();
});
