import type { Socket } from 'node:net';
export function peerUidFromTable(socket: Pick<Socket, 'localAddress' | 'localPort' | 'remoteAddress' | 'remotePort'>, table: string): number | undefined;
export function hasLocalPeerUid(socket: Socket, allowedUids: readonly number[]): Promise<boolean>;
