/**
 * #2565 — `createCustomRelay` awaits `createRelay` before returning so it
 * stays an honest async boundary (typescript:S7503): a rejection from relay
 * construction still rejects the caller's promise.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { createRelayMock, createHttpPeerClientMock, infoMock } = vi.hoisted(() => ({
  createRelayMock: vi.fn(),
  createHttpPeerClientMock: vi.fn(() => ({ kind: 'http-peer-client' })),
  infoMock: vi.fn(),
}));

vi.mock('@metalabel/dfos-web-relay', () => ({
  createRelay: createRelayMock,
  createHttpPeerClient: createHttpPeerClientMock,
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ info: infoMock }),
}));

import { createCustomRelay } from '../create-relay';

const STORE = {} as never;

beforeEach(() => {
  createRelayMock.mockReset();
  createHttpPeerClientMock.mockClear();
  infoMock.mockClear();
  vi.stubEnv('RELAY_GOSSIP_PAUSED_PEERS', undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('createCustomRelay', () => {
  it.each(['dev-registry.imajin.ai', 'registry.imajin.ai'])('configures authority %s and one external write gate', async authority => {
    vi.stubEnv('RELAY_AUTHORITY', authority);
    createRelayMock.mockResolvedValue({ app: 'relay' });
    await createCustomRelay({ store: STORE });
    const options = createRelayMock.mock.calls[0][0];
    expect(options.authority).toBe(authority);
    expect(options.ingestion).toBe('open');
    expect(options.indexProjection).toBe('external');
    expect(options.admissionPolicy(null)).toBe(true);
    expect(options.openapi.document.paths['/proof/v1/operations']).toBeDefined();
  });

  it('resolves with the relay and wires no peer client when there are no peers', async () => {
    const relay = { app: 'relay' };
    createRelayMock.mockResolvedValue(relay);

    await expect(createCustomRelay({ store: STORE })).resolves.toBe(relay);

    expect(createRelayMock).toHaveBeenCalledWith(expect.objectContaining({ store: STORE, peerClient: undefined }));
    expect(createHttpPeerClientMock).not.toHaveBeenCalled();
  });

  it('wires an HTTP peer client when peers are configured', async () => {
    createRelayMock.mockResolvedValue({ app: 'relay' });
    const peers = [{ url: 'https://peer.example' }] as never;

    await createCustomRelay({ store: STORE, peers });

    expect(createHttpPeerClientMock).toHaveBeenCalledTimes(1);
    expect(createRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ peers, peerClient: { kind: 'http-peer-client' } }),
    );
  });

  it.each(['dev', 'prod'])('defaults only relay.dfos.com to paused in %s', async environment => {
    vi.stubEnv('IMAJIN_ENV', environment);
    const peers = [
      { url: 'https://relay.dfos.com/', gossip: true, readThrough: true, sync: true },
      { url: 'https://peer.example', gossip: true, readThrough: false, sync: true },
    ];
    await createCustomRelay({ store: STORE, peers });
    expect(createRelayMock.mock.calls[0][0].peers).toEqual([
      { ...peers[0], gossip: false }, peers[1],
    ]);
    expect(peers[0].gossip).toBe(true);
    expect(infoMock).toHaveBeenCalledTimes(1);
    expect(infoMock).toHaveBeenCalledWith(
      { event: 'relay.gossip.paused', peer: 'https://relay.dfos.com' },
      '[relay] Outbound gossip paused',
    );
  });

  it('supports a per-peer override list without affecting other peers or logging twice', async () => {
    vi.stubEnv('RELAY_GOSSIP_PAUSED_PEERS', ' https://PEER.example/ , , https://peer.example ');
    const peers = [
      { url: 'https://peer.example', readThrough: true, sync: false },
      { url: 'https://peer.example/' },
      { url: 'https://relay.dfos.com' },
      { url: 'https://peer.example/other' },
    ];
    await createCustomRelay({ store: STORE, peers });
    expect(createRelayMock.mock.calls[0][0].peers).toEqual([
      { ...peers[0], gossip: false }, { ...peers[1], gossip: false }, peers[2], peers[3],
    ]);
    expect(infoMock).toHaveBeenCalledTimes(1);
  });

  it('normalizes long trailing slash runs without changing path-specific peer selection', async () => {
    vi.stubEnv('RELAY_GOSSIP_PAUSED_PEERS', 'https://peer.example/nested');
    const peers = [
      { url: `https://peer.example/nested${'/'.repeat(10_000)}` },
      { url: 'https://peer.example/nested/other' },
    ];
    await createCustomRelay({ store: STORE, peers });
    expect(createRelayMock.mock.calls[0][0].peers).toEqual([
      { ...peers[0], gossip: false }, peers[1],
    ]);
    expect(infoMock).toHaveBeenCalledTimes(1);
    expect(infoMock).toHaveBeenCalledWith(
      { event: 'relay.gossip.paused', peer: 'https://peer.example/nested' },
      '[relay] Outbound gossip paused',
    );
  });

  it('re-enables gossip with an explicitly empty list but preserves a stored disable', async () => {
    vi.stubEnv('RELAY_GOSSIP_PAUSED_PEERS', '');
    const peers = [{ url: 'https://relay.dfos.com' }, { url: 'https://peer.example', gossip: false }];
    await createCustomRelay({ store: STORE, peers });
    expect(createRelayMock.mock.calls[0][0].peers).toEqual(peers);
    expect(infoMock).toHaveBeenCalledTimes(1);
    expect(infoMock).toHaveBeenCalledWith(
      { event: 'relay.gossip.paused', peer: 'https://peer.example' },
      '[relay] Outbound gossip paused',
    );
  });

  it('does not log absent or enabled peers', async () => {
    await createCustomRelay({ store: STORE });
    await createCustomRelay({ store: STORE, peers: [] });
    await createCustomRelay({ store: STORE, peers: [{ url: 'https://peer.example' }] });
    expect(infoMock).not.toHaveBeenCalled();
  });

  it('rejects malformed pause configuration before constructing the relay', async () => {
    vi.stubEnv('RELAY_GOSSIP_PAUSED_PEERS', 'not-a-url');
    await expect(createCustomRelay({ store: STORE })).rejects.toThrow();
    expect(createRelayMock).not.toHaveBeenCalled();
    expect(infoMock).not.toHaveBeenCalled();
  });

  it('rejects when relay construction rejects', async () => {
    createRelayMock.mockRejectedValue(new Error('relay boot failed'));

    await expect(createCustomRelay({ store: STORE })).rejects.toThrow('relay boot failed');
  });

  it('rejects (rather than throwing synchronously) when relay construction throws', async () => {
    createRelayMock.mockImplementation(() => {
      throw new Error('sync boom');
    });

    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = createCustomRelay({ store: STORE });
    }).not.toThrow();
    await expect(pending).rejects.toThrow('sync boom');
  });
});
