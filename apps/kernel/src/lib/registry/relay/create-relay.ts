import { createRelay, createHttpPeerClient } from '@metalabel/dfos-web-relay';
import type { CreatedRelay, PeerConfig, RelayIdentity, RelayStore } from '@metalabel/dfos-web-relay';
import document from '@metalabel/dfos-web-relay/openapi.json';
import { createLogger } from '@imajin/logger';

const log = createLogger('kernel');

function peerAddress(value: string): string {
  const url = new URL(value);
  // Match equivalent peer URLs and never log credentials, query or fragment.
  let end = url.pathname.length;
  while (url.pathname[end - 1] === '/') end -= 1;
  return `${url.origin}${url.pathname.slice(0, end)}`;
}

function configureGossip(peers?: PeerConfig[]): PeerConfig[] | undefined {
  const paused = new Set(
    (process.env.RELAY_GOSSIP_PAUSED_PEERS ?? 'https://relay.dfos.com')
      .split(',').map(value => value.trim()).filter(Boolean).map(peerAddress),
  );
  const logged = new Set<string>();
  return peers?.map(peer => {
    const address = peerAddress(peer.url);
    if (peer.gossip !== false && !paused.has(address)) return peer;
    if (!logged.has(address)) {
      log.info({ event: 'relay.gossip.paused', peer: address }, '[relay] Outbound gossip paused');
      logged.add(address);
    }
    return { ...peer, gossip: false };
  });
}

export async function createCustomRelay(options: {
  store: RelayStore;
  identity?: RelayIdentity;
  content?: boolean;
  peers?: PeerConfig[];
}): Promise<CreatedRelay> {
  const peers = configureGossip(options.peers);
  return await createRelay({
    ...options,
    indexProjection: 'external',
    authority: process.env.RELAY_AUTHORITY,
    // The Next proxy is the sole operation-write gate (#2132, #3307).
    // API-AUTH proofs cannot replace the ruled DFOS JWT + Imajin schemes.
    // Never expose this internal Hono app without that proxy.
    ingestion: 'open',
    admissionPolicy: () => true,
    openapi: { document },
    peers,
    peerClient: peers?.length ? createHttpPeerClient() : undefined,
  });
}
