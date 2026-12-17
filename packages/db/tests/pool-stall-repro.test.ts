import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import postgres from 'postgres';
import { expect, it } from 'vitest';
import { boundSql, getPoolHealth } from '../src/bounds';

// Protocol stub, not a database: accept startup, then withhold every query
// response (including ReadyForQuery). Cancellation cannot make this peer reply.
const READY = Buffer.from('5200000008000000004b0000000c00000001000000015a0000000549', 'hex');

it.each([true, false])('prepare:%s does not reclaim a driver slot after a caller deadline', async prepare => {
  const sockets = new Set<Socket>();
  let startup = 0;
  let queryMessages = 0;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let started = false;
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!started) {
        if (buffer.length < 8 || buffer.length < buffer.readInt32BE(0)) return;
        // A postgres.js CancelRequest uses a separate short-lived socket.
        if (buffer.readInt32BE(4) === 80877102) {
          socket.end();
          return;
        }
        startup++;
        buffer = buffer.subarray(buffer.readInt32BE(0));
        started = true;
        socket.write(READY);
      }
      if (buffer.length) {
        queryMessages++;
        buffer = Buffer.alloc(0);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const raw = postgres({
    host: '127.0.0.1', port: address.port, database: 'protocol_stub',
    username: 'protocol_stub', ssl: false, max: 1, prepare, fetch_types: false,
    connect_timeout: 1,
  });
  const sql = boundSql(raw, { acquireMs: 500, queryMs: 1000 });
  try {
    const first = sql`SELECT ${1}`;
    await expect(first).rejects.toMatchObject({ code: 'DB_QUERY_TIMEOUT' });
    expect(startup).toBe(1);
    expect(queryMessages).toBeGreaterThan(0);
    expect(getPoolHealth(sql)).toEqual({ max: 1, inFlight: 0, oldestCheckoutMs: 0 });
    const sent = queryMessages;
    // No ReadyForQuery/socket death: a reservation cannot obtain the busy slot.
    await expect(sql.reserve()).rejects.toMatchObject({ code: 'DB_ACQUIRE_TIMEOUT' });
    expect(queryMessages).toBe(sent);
    expect(startup).toBe(1);
    expect(getPoolHealth(sql).inFlight).toBe(0);
  } finally {
    for (const socket of sockets) socket.destroy();
    await raw.end({ timeout: 0 });
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 10_000);
