import { it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { MemoryRelayStore } from '@metalabel/dfos-web-relay';
import expected from '../../../../../../../scripts/relay-conformance-expected.json';
import { createConformanceProxy } from '../../../../../../../scripts/relay-conformance-proxy.mjs';

const state = vi.hoisted(() => ({ store: null as unknown as MemoryRelayStore }));
vi.mock('@/src/lib/registry/relay/postgres-store', () => ({
  PostgresRelayStore: class { constructor() { return state.store; } },
}));
vi.mock('@/src/db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => [] }) }) },
}));
vi.mock('@imajin/auth', () => ({
  requireAuth: async () => ({ error: 'Not authenticated', status: 401 }),
  resolveActingDid: () => { throw new Error('No Imajin session in protocol conformance'); },
}));
vi.mock('@/src/lib/registry/relay/peer-attestations', () => ({
  isRelayPeerAttested: async () => false,
}));
vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

// Opt-in: point at the immutable source cloned by relay-conformance.yml.
// No suite edits. Known non-auth mismatches stay explicit; normal runs need no Go/network.
it.skipIf(!process.env.DFOS_CONFORMANCE_SOURCE)('has no unexpected failures in the unchanged DFOS 0.55 Go suite through the Next route', async () => {
  state.store = new MemoryRelayStore();
  vi.stubEnv('RELAY_STORE', 'postgres');
  vi.stubEnv('RELAY_AUTHORITY', 'dev-registry.imajin.ai');
  const { createCustomRelay } = await import('@/src/lib/registry/relay/create-relay');
  const relay = await createCustomRelay({ store: state.store, content: true });
  const advertisement = await (await relay.app.request('/.well-known/dfos-relay')).json();
  vi.stubEnv('RELAY_DID', relay.did);
  vi.stubEnv('RELAY_PROFILE_JWS', advertisement.profile);
  const route = await import('../route');
  const server = createServer(async (incoming, outgoing) => {
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const method = incoming.method ?? 'GET';
      const request = new Request(`http://localhost${incoming.url}`, {
        method, headers: incoming.headers as Record<string, string>,
        ...(method === 'GET' || method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }),
      });
      const handler = route[method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'];
      const response = await handler(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      outgoing.writeHead(500);
      outgoing.end('local conformance adapter error');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const proxy = createConformanceProxy(`http://127.0.0.1:${address.port}/registry/relay`);
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const proxyAddress = proxy.address() as { port: number };
  try {
    const result = await promisify(execFile)('go', ['test', '-v', '-count=1', './...'], {
      cwd: process.env.DFOS_CONFORMANCE_SOURCE, maxBuffer: 16 << 20,
      env: { ...process.env, RELAY_URL: `http://127.0.0.1:${proxyAddress.port}`, RELAY_AUTHORITY: 'dev-registry.imajin.ai' },
    });
    writeFileSync('/tmp/3689-go-conformance.log', result.stdout + result.stderr);
    expect(result.stdout).toContain('PASS');
  } catch (error) {
    const result = error as { stdout?: string; stderr?: string };
    writeFileSync('/tmp/3689-go-conformance.log', (result.stdout ?? '') + (result.stderr ?? ''));
    const output = result.stdout ?? '';
    const failures = [...output.matchAll(/^--- FAIL: (\S+)/gm)].map(match => match[1]);
    expect(failures.length, 'Go failed before reporting tests; see /tmp/3689-go-conformance.log').toBeGreaterThan(0);
    expect(failures.filter(name => !expected.tests.includes(name))).toEqual([]);
    expect([...output.matchAll(/^--- PASS:/gm)].length).toBeGreaterThanOrEqual(178);
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    vi.unstubAllEnvs();
  }
}, 300_000);
