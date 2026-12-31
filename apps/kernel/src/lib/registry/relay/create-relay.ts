import { createRelay, createHttpPeerClient } from '@metalabel/dfos-web-relay';
import type { CreatedRelay, PeerConfig, RelayIdentity, RelayStore } from '@metalabel/dfos-web-relay';
import document from '@metalabel/dfos-web-relay/openapi.json';
import { createLogger } from '@imajin/logger';
import { relayAdmissionPolicy } from './admission';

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
    // Open deposit still verifies each operation's JWS and chain permissions.
    // The proxy bounds requests and retains the legacy credential adapters;
    // upstream enforces streamed 16 MiB bodies and batches of 1–100 operations.
    ingestion: 'open',
    admissionPolicy: relayAdmissionPolicy,
    openapi: { document },
    peers,
    peerClient: peers?.length ? createHttpPeerClient() : undefined,
  });
}
