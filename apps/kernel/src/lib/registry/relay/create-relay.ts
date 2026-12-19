import { createRelay, createHttpPeerClient } from '@metalabel/dfos-web-relay';
import type { CreatedRelay, PeerConfig, RelayIdentity, RelayStore } from '@metalabel/dfos-web-relay';
import document from '@metalabel/dfos-web-relay/openapi.json';

export async function createCustomRelay(options: {
  store: RelayStore;
  identity?: RelayIdentity;
  content?: boolean;
  peers?: PeerConfig[];
}): Promise<CreatedRelay> {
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
    peers: options.peers,
    peerClient: options.peers?.length ? createHttpPeerClient() : undefined,
  });
}
