import { readFile } from 'node:fs/promises';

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

/** Both client and server sockets work: the reverse entry belongs to the peer. No cache. */
export async function hasLocalPeerUid(socket, allowedUids) {
  try {
    if (process.platform !== 'linux' || !allowedUids.length ||
        !allowedUids.every(uid => Number.isSafeInteger(uid) && uid >= 0)) return false;
    const uid = peerUidFromTable(socket, await readFile('/proc/net/tcp', 'utf8'));
    return uid !== undefined && allowedUids.includes(uid);
  } catch {
    return false;
  }
}
