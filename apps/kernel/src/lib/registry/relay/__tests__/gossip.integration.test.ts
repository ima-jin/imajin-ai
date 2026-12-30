import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapRelayIdentity, MemoryRelayStore } from '@metalabel/dfos-web-relay';
import { createCustomRelay } from '../create-relay';

const { submitOperations, getOperationLog, info, error } = vi.hoisted(() => ({
  submitOperations: vi.fn(),
  getOperationLog: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@metalabel/dfos-web-relay', async importOriginal => ({
  ...await importOriginal<typeof import('@metalabel/dfos-web-relay')>(),
  createHttpPeerClient: () => ({ submitOperations, getOperationLog }),
}));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ info, error }) }));

const dfosPeer = 'https://relay.dfos.com';
const otherPeer = 'https://peer.example';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('RELAY_GOSSIP_PAUSED_PEERS', undefined);
  submitOperations.mockResolvedValue([]);
  getOperationLog.mockResolvedValue({ entries: [], next: null });
});
afterEach(() => vi.unstubAllEnvs());

async function submitNewOperations(relay: Awaited<ReturnType<typeof createCustomRelay>>) {
  // Generate a valid fixture with the established library, without storing keys.
  const source = new MemoryRelayStore();
  await bootstrapRelayIdentity(source);
  const page = await source.readLog({ limit: 100 });
  const operations = page!.entries.map(entry => entry.jwsToken);
  const response = await relay.app.request('/proof/v1/operations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operations }),
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.results).toHaveLength(operations.length);
  expect(body.results.every((result: { status: string }) => result.status === 'new')).toBe(true);
  return operations;
}

describe('outbound gossip with the real DFOS relay', () => {
  it.each(['dev', 'prod'])('never submits to the default-paused peer in %s, while other peers still receive every batch', async environment => {
    vi.stubEnv('IMAJIN_ENV', environment);
    submitOperations.mockImplementation(async (url: string) => {
      if (url === dfosPeer) throw new Error('submitOperations returned 501');
      return [];
    });
    const relay = await createCustomRelay({
      store: new MemoryRelayStore(),
      peers: [{ url: dfosPeer }, { url: otherPeer }],
    });
    for (let batch = 0; batch < 2; batch++) {
      const operations = await submitNewOperations(relay);
      expect(submitOperations).toHaveBeenLastCalledWith(otherPeer, operations, {});
    }
    expect(submitOperations).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      { event: 'relay.gossip.paused', peer: dfosPeer }, '[relay] Outbound gossip paused',
    );
    expect(error).not.toHaveBeenCalled();
    await relay.syncFromPeers();
    expect(getOperationLog.mock.calls.map(call => call[0])).toEqual([dfosPeer, otherPeer]);
    expect(submitOperations).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it.each([
    { pauseList: otherPeer, peers: [{ url: otherPeer }], pausedPeer: otherPeer },
    { pauseList: '', peers: [{ url: otherPeer, gossip: false }], pausedPeer: otherPeer },
    { pauseList: undefined, peers: [{ url: dfosPeer }], pausedPeer: dfosPeer },
  ])('does not submit when every peer is paused: $pauseList', async ({ pauseList, peers, pausedPeer }) => {
    vi.stubEnv('RELAY_GOSSIP_PAUSED_PEERS', pauseList);
    const relay = await createCustomRelay({ store: new MemoryRelayStore(), peers });
    await submitNewOperations(relay);
    expect(submitOperations).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      { event: 'relay.gossip.paused', peer: pausedPeer }, '[relay] Outbound gossip paused',
    );
  });

  it('re-enables submitOperations with only a config flip on the next boot', async () => {
    const peers = [{ url: dfosPeer, gossip: true }];
    const paused = await createCustomRelay({ store: new MemoryRelayStore(), peers });
    await submitNewOperations(paused);
    expect(submitOperations).not.toHaveBeenCalled();
    vi.stubEnv('RELAY_GOSSIP_PAUSED_PEERS', '');
    info.mockClear();
    const resumed = await createCustomRelay({ store: new MemoryRelayStore(), peers });
    const operations = await submitNewOperations(resumed);
    expect(submitOperations).toHaveBeenCalledTimes(1);
    expect(submitOperations).toHaveBeenCalledWith(dfosPeer, operations, {});
    expect(info).not.toHaveBeenCalled();
  });
});
