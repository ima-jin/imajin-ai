import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionInput, personal, stateAt, tagged, unselected } from './fixtures';
import { POLL_INTERVAL_MS, type InventoryState } from '../protocol';

const mocks = vi.hoisted(() => ({
  read: vi.fn(), write: vi.fn(), principals: vi.fn(), seal: vi.fn(), requireSecret: vi.fn(),
  sealed: vi.fn(), pending: vi.fn(), grant: vi.fn(), revoke: vi.fn(), publish: vi.fn(),
  register: vi.fn(), unregister: vi.fn(),
}));
vi.mock('../store', () => ({
  withInventoryLock: (_did: string, fn: () => Promise<unknown>) => fn(),
  readState: mocks.read, writeState: mocks.write, inventoryPrincipals: mocks.principals,
  tailscaleCredential: {
    sealAndGrant: mocks.seal, requireSecret: mocks.requireSecret, secretSealed: mocks.sealed,
    secretPending: mocks.pending, resolveActiveGrant: mocks.grant, revokeGrant: mocks.revoke,
    secretField: (did: string) => `tailscale-oauth-client:${did}`,
  },
}));
vi.mock('../scope-manifest', () => ({ publishScopes: mocks.publish }));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({
  recordConnectorRegistration: mocks.register, revokeConnectorRegistration: mocks.unregister,
}));

import { connect, connectionStatus, pollInventory, readInventory, receiveWebhook, revoke } from '../service';

const personalDid = 'did:imajin:human';
const orgDid = 'did:imajin:org';
const input = connectionInput();
const credential = { clientId: input.clientId, clientSecret: input.clientSecret, webhookSecret: input.webhookSecret };
const states = new Map<string, InventoryState>();
const fetchMock = vi.fn();
function upstream(devices: unknown[] = [tagged, personal, unselected]) {
  fetchMock.mockResolvedValueOnce(Response.json({
    access_token: input.clientId, token_type: 'Bearer', scope: 'devices:core:read',
  })).mockResolvedValueOnce(Response.json({ devices }));
}
function signed(body: string, secret = input.webhookSecret, time = Math.floor(Date.now() / 1000)) {
  return `t=${time},v1=${createHmac('sha256', secret).update(`${time}.${body}`).digest('hex')}`;
}
const events = JSON.stringify([{ tailnet: input.tailnet, version: 1, type: 'nodeCreated', data: { deviceName: 'private-laptop' } }]);

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-20T06:00:00Z'));
  states.clear();
  vi.stubGlobal('fetch', fetchMock);
  mocks.read.mockImplementation(async (did: string) => states.get(did));
  mocks.write.mockImplementation(async (did: string, state: InventoryState) => { states.set(did, structuredClone(state)); });
  mocks.principals.mockResolvedValue([personalDid]);
  mocks.seal.mockResolvedValue({ grantId: 'grant', requestId: null });
  mocks.requireSecret.mockResolvedValue(JSON.stringify(credential));
  mocks.sealed.mockResolvedValue(true);
  mocks.pending.mockResolvedValue(false);
  mocks.grant.mockResolvedValue(true);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('connect and revoke', () => {
  it.each([personalDid, orgDid])('seals under principal %s and persists only a filtered config', async did => {
    upstream();
    expect(await connect(did, input)).toEqual({ sealed: true, credentialPending: false });
    expect(mocks.seal).toHaveBeenCalledWith(did, JSON.stringify(credential));
    expect(mocks.publish).toHaveBeenCalledWith(did, ['tailscale:read']);
    const status = await connectionStatus(did);
    expect(status).toMatchObject({ secretSealed: true, connected: true, stale: false, tailnet: input.tailnet });
    expect(status.devices.map(device => device.id)).toEqual([tagged.id]);
    const stored = JSON.stringify(states.get(did));
    for (const excluded of [input.clientId, input.clientSecret, input.webhookSecret, personal.hostname, unselected.hostname, tagged.user]) {
      expect(stored.includes(excluded)).toBe(false);
      expect(JSON.stringify(status).includes(excluded)).toBe(false);
    }
    expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({ ownerDid: did, provider: 'tailscale' }), 'primary');
  });
  it('does not seal or persist when validation or provider access fails', async () => {
    await expect(connect(personalDid, { ...input, tags: [] })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRejectedValueOnce(new Error(input.clientSecret));
    await expect(connect(personalDid, input)).rejects.toThrow('Tailscale read unavailable');
    expect(mocks.seal).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });
  it('represents pending Tier-1 custody without claiming usable credentials', async () => {
    upstream();
    mocks.seal.mockResolvedValue({ grantId: null, requestId: 'pending' });
    expect(await connect(personalDid, input)).toEqual({ sealed: true, credentialPending: true });
    mocks.sealed.mockResolvedValue(false);
    mocks.pending.mockResolvedValue(true);
    expect(await connectionStatus(personalDid)).toMatchObject({ secretSealed: false, credentialPending: true, stale: true });
  });
  it('revokes before projections, retains snapshot history and prevents further refresh', async () => {
    states.set(personalDid, stateAt());
    mocks.revoke.mockImplementation(async () => { mocks.requireSecret.mockRejectedValue(new Error('revoked')); mocks.sealed.mockResolvedValue(false); });
    expect(await revoke(personalDid)).toEqual({ revoked: true, stale: true });
    expect(mocks.revoke.mock.invocationCallOrder[0]).toBeLessThan(mocks.write.mock.invocationCallOrder[0]);
    expect(mocks.publish).toHaveBeenCalledWith(personalDid, []);
    expect(mocks.unregister).toHaveBeenCalledWith(personalDid, 'tailscale', 'primary');
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    await pollInventory();
    await expect(receiveWebhook(personalDid, events, signed(events))).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await connectionStatus(personalDid)).stale).toBe(true);
  });
  it('is safe to revoke with no config and reports projection failure without pretending success', async () => {
    await expect(revoke(personalDid)).resolves.toEqual({ revoked: true, stale: true });
    mocks.publish.mockRejectedValueOnce(new Error('unavailable'));
    await expect(revoke(personalDid)).rejects.toThrow('unavailable');
    expect(mocks.revoke).toHaveBeenCalledTimes(2);
  });
});

describe('grant-gated reads', () => {
  it('refuses without a live grant before reading config', async () => {
    mocks.grant.mockResolvedValue(false);
    await expect(readInventory(personalDid)).rejects.toMatchObject({ status: 403 });
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it('only reads the requested effective principal, with revoked custody always stale', async () => {
    states.set(orgDid, stateAt());
    mocks.sealed.mockResolvedValue(false);
    expect(await readInventory(orgDid)).toMatchObject({ stale: true, connected: false });
    expect(mocks.read).toHaveBeenCalledWith(orgDid);
    expect(mocks.read).not.toHaveBeenCalledWith(personalDid);
    expect(await readInventory(personalDid)).toMatchObject({ stale: true, devices: [] });
  });
});

describe('webhook reconciliation', () => {
  beforeEach(() => states.set(personalDid, stateAt()));
  it.each([null, 'invalid', () => signed(events + ' '), () => signed(events, input.webhookSecret, Date.now() / 1000 - 301)])(
    'bad signature rejects with no permanent write or upstream call', async header => {
      await expect(receiveWebhook(personalDid, events, typeof header === 'function' ? header() : header)).rejects.toMatchObject({ status: 401 });
      expect(mocks.write).not.toHaveBeenCalled();
      expect(mocks.publish).not.toHaveBeenCalled();
      expect(mocks.seal).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
  it('refuses a correctly signed wrong-tailnet event without writes', async () => {
    const body = JSON.stringify([{ tailnet: 'other.tailnet', version: 1, type: 'test' }]);
    await expect(receiveWebhook(personalDid, body, signed(body))).rejects.toMatchObject({ status: 400 });
    expect(mocks.write).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('refuses absent/revoked custody without calling the provider or writing', async () => {
    mocks.requireSecret.mockRejectedValue(new Error('no grant'));
    await expect(receiveWebhook(personalDid, events, signed(events))).rejects.toThrow('no grant');
    expect(mocks.write).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('re-lists after verified notification; never trusts or stores raw webhook data', async () => {
    upstream();
    await expect(receiveWebhook(personalDid, events, signed(events))).resolves.toEqual({ refreshed: true });
    expect(states.get(personalDid)?.devices.map(device => device.hostname)).toEqual(['owner-box']);
    expect(JSON.stringify(mocks.write.mock.calls)).not.toContain(personal.hostname);
  });
  it('reconciles removals and tag withdrawals without deleting history', async () => {
    upstream();
    await receiveWebhook(personalDid, events, signed(events));
    const initial = structuredClone(mocks.write.mock.calls[0][1]);
    upstream([{ ...tagged, tags: [] }]);
    await receiveWebhook(personalDid, events, signed(events));
    expect(states.get(personalDid)?.devices).toEqual([]);
    expect(initial.devices).toHaveLength(1);
  });
});

describe('poll backstop', () => {
  it('reconciles missed webhooks and skips not-due, missing and disconnected configs', async () => {
    states.set(personalDid, stateAt());
    await pollInventory();
    expect(fetchMock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    upstream();
    await pollInventory();
    expect(states.get(personalDid)?.devices.map(device => device.id)).toEqual([tagged.id]);
    states.set(personalDid, { ...stateAt(), connected: false });
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    fetchMock.mockClear();
    await pollInventory();
    states.clear();
    await pollInventory();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('keeps last good data, flags stale at N missed intervals, then recovers', async () => {
    states.set(personalDid, stateAt());
    const initial = states.get(personalDid)?.lastSuccessAt;
    for (let interval = 1; interval <= 3; interval++) {
      vi.advanceTimersByTime(POLL_INTERVAL_MS);
      fetchMock.mockRejectedValueOnce(new Error(input.clientSecret));
      await pollInventory();
      expect(states.get(personalDid)?.lastSuccessAt).toBe(initial);
      expect((await readInventory(personalDid)).stale).toBe(interval === 3);
    }
    expect(JSON.stringify(mocks.write.mock.calls).includes(input.clientSecret)).toBe(false);
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    upstream();
    await pollInventory();
    expect((await readInventory(personalDid)).stale).toBe(false);
  });
  it('does not let one principal’s failed custody stop another principal', async () => {
    mocks.principals.mockResolvedValue([personalDid, orgDid]);
    states.set(personalDid, stateAt(Date.now() - POLL_INTERVAL_MS));
    states.set(orgDid, stateAt(Date.now() - POLL_INTERVAL_MS));
    mocks.requireSecret.mockRejectedValueOnce(new Error('revoked'));
    upstream();
    await pollInventory();
    expect(states.get(orgDid)?.devices).toHaveLength(1);
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });
});
