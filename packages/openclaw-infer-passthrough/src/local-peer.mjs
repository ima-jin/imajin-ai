import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const PEER_LOOKUP_ATTEMPTS = 3;
const PEER_LOOKUP_DELAY_MS = 10;
const TUPLE_FIELDS = ['localAddress', 'localPort', 'remoteAddress', 'remotePort'];

function endpoint(address, port) {
  if (!/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address ?? '') ||
      !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const bytes = address.split('.').map(Number);
  if (bytes.some(byte => byte > 255)) return undefined;
  bytes.reverse();
  return `${bytes.map(byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase()}:${port.toString(16).padStart(4, '0').toUpperCase()}`;
}

/** Linux kernel-owned table, exact established IPv4 loopback four-tuple; never trust a header. */
export function peerUidFromTable(socket, table) {
  const local = endpoint(socket.localAddress, socket.localPort);
  const remote = endpoint(socket.remoteAddress, socket.remotePort);
  if (!local || !remote) return undefined;
  const matches = table.trim().split('\n').slice(1).map(line => line.trim().split(/\s+/))
    .filter(fields => fields[1] === remote && fields[2] === local && fields[3] === '01' &&
      /^\d+$/.test(fields[9] ?? '') && fields[9] !== '0');
  if (matches.length !== 1 || !/^\d+$/.test(matches[0][7] ?? '')) return undefined;
  const uid = Number(matches[0][7]);
  return Number.isSafeInteger(uid) ? uid : undefined;
}

function sameLiveConnection(socket, peer) {
  return !socket.destroyed && TUPLE_FIELDS.every(field => socket[field] === peer[field]);
}

/** Both client and server sockets work: the reverse entry belongs to the peer. No cache. */
export async function hasLocalPeerUid(socket, allowedUids) {
  try {
    if (process.platform !== 'linux' || !allowedUids.length ||
        !allowedUids.every(uid => Number.isSafeInteger(uid) && uid >= 0)) return false;
    const peer = {
      localAddress: socket.localAddress, localPort: socket.localPort,
      remoteAddress: socket.remoteAddress, remotePort: socket.remotePort,
    };
    for (let attempt = 0; attempt < PEER_LOOKUP_ATTEMPTS; attempt++) {
      if (!sameLiveConnection(socket, peer)) return false;
      const table = await readFile('/proc/net/tcp', 'utf8');
      if (!sameLiveConnection(socket, peer)) return false;
      const uid = peerUidFromTable(peer, table);
      // A known wrong UID is an immediate refusal, never a reason to retry.
      if (uid !== undefined) return allowedUids.includes(uid);
      // Kernel-table reads are snapshots. Allow a bounded fresh observation
      // for a not-yet-visible peer; never fall back to request headers or cache.
      if (attempt + 1 < PEER_LOOKUP_ATTEMPTS) await delay(PEER_LOOKUP_DELAY_MS);
    }
    return false;
  } catch {
    return false;
  }
}
