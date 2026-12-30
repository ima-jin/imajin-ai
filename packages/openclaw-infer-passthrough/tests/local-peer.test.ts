import type { Socket } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('node:fs/promises', () => ({ readFile: h.read }));

import { hasLocalPeerUid } from '../src/local-peer.mjs';

const uid = process.getuid?.() ?? 1000;
const table = (owner = uid) => `header\n0: 0100007F:D431 0200007F:01BB 01 0:0 0:0 0 ${owner} 0 1234`;
const connection = () => ({
  localAddress: '127.0.0.2', localPort: 443,
  remoteAddress: '127.0.0.1', remotePort: 54321, destroyed: false,
}) as Socket;

beforeEach(() => {
  vi.resetAllMocks();
  h.read.mockResolvedValue(table());
});

describe.skipIf(process.platform !== 'linux')('live kernel peer UID admission', () => {
  it('authenticates an exact unique peer without unnecessary retries', async () => {
    expect(await hasLocalPeerUid(connection(), [uid])).toBe(true);
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.read).toHaveBeenCalledWith('/proc/net/tcp', 'utf8');
  });

  it('rechecks a temporarily missing peer entry before refusing the same live connection', async () => {
    h.read.mockResolvedValueOnce('header\n').mockResolvedValueOnce(table());
    expect(await hasLocalPeerUid(connection(), [uid])).toBe(true);
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it('bounds retries and refuses a peer whose kernel entry never appears', async () => {
    h.read.mockResolvedValue('header\n');
    expect(await hasLocalPeerUid(connection(), [uid])).toBe(false);
    expect(h.read).toHaveBeenCalledTimes(3);
  });

  it('immediately refuses a known wrong UID without trying a later allowed result', async () => {
    h.read.mockResolvedValueOnce(table(uid + 1)).mockResolvedValueOnce(table());
    expect(await hasLocalPeerUid(connection(), [uid])).toBe(false);
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it('fails closed on a kernel-table read error', async () => {
    h.read.mockRejectedValueOnce(new Error('Kernel table unavailable'));
    expect(await hasLocalPeerUid(connection(), [uid])).toBe(false);
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it('does not authenticate a destroyed connection', async () => {
    const socket = connection();
    socket.destroyed = true;
    expect(await hasLocalPeerUid(socket, [uid])).toBe(false);
    expect(h.read).not.toHaveBeenCalled();
  });

  it('refuses a connection destroyed while reading its peer metadata', async () => {
    const socket = connection();
    h.read.mockImplementationOnce(async () => {
      socket.destroyed = true;
      return table();
    });
    expect(await hasLocalPeerUid(socket, [uid])).toBe(false);
  });

  it('refuses a changed connection tuple instead of trusting an earlier snapshot', async () => {
    const socket = connection();
    h.read.mockImplementationOnce(async () => {
      Object.defineProperty(socket, 'remotePort', { value: 54322 });
      return table();
    });
    expect(await hasLocalPeerUid(socket, [uid])).toBe(false);
  });

  it('never caches an earlier successful peer lookup', async () => {
    const socket = connection();
    h.read.mockResolvedValueOnce(table()).mockResolvedValueOnce(table(uid + 1));
    expect(await hasLocalPeerUid(socket, [uid])).toBe(true);
    expect(await hasLocalPeerUid(socket, [uid])).toBe(false);
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it.each([{ allowed: [] }, { allowed: [NaN] }, { allowed: [-1] }])('refuses invalid UID policy %# without reading kernel metadata', async ({ allowed }) => {
    expect(await hasLocalPeerUid(connection(), allowed)).toBe(false);
    expect(h.read).not.toHaveBeenCalled();
  });
});
