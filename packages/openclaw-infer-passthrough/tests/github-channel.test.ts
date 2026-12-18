import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createTcpServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProxyServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { githubChannelConfig, loadGithubChannelFile, type GithubChannelConfig } from '../src/github-channel.js';
import { hasLocalPeerUid, peerUidFromTable } from '../src/local-peer.mjs';
import * as peerGate from '../src/local-peer.mjs';

const { log } = vi.hoisted(() => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../src/logger.js', () => ({ createLogger: () => log }));
const uid = process.getuid!();
const servers: Server[] = [];
const realFetch = globalThis.fetch;
const upstream = vi.fn();
let config: GithubChannelConfig;
let token: string;
let reply: unknown;
let pluginStatus: number;
let pluginCalls: number;

async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}
function jwt(exp = Date.now() / 1000 + 600) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ typ: 'app+jwt', alg: 'EdDSA' })}.${encode({
    azp: 'did:imajin:agent', sub: 'did:imajin:agent', exp,
  })}.${randomBytes(64).toString('base64url')}`;
}
beforeEach(async () => {
  vi.clearAllMocks();
  token = jwt();
  reply = { token, expiresAt: Date.now() + 600_000 };
  pluginStatus = 200;
  pluginCalls = 0;
  const port = await listen(createServer((req, res) => {
    pluginCalls++;
    expect(req.url).toBe('/github-credential');
    expect(req.method).toBe('POST');
    expect(req.headers.authorization).toBeUndefined();
    res.writeHead(pluginStatus, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  }));
  config = { port, agentUid: uid, bridgeUid: uid, pluginUid: uid };
  upstream.mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    url.startsWith('https://kernel.test') ? upstream(url, init) : realFetch(url, init));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map(server => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  }));
});
async function proxy(channel: GithubChannelConfig | undefined = config) {
  return `http://127.0.0.1:${await listen(createProxyServer({
    ...loadConfig({ KERNEL_BASE_URL: 'https://kernel.test' }), githubChannel: channel,
  }))}`;
}

describe('plugin-only Github messenger', () => {
  it.each(['/api/v3/user', '/api/graphql', '/github/git/o/r.git/info/refs?service=git-upload-pack',
    '/github/git/o/r.git/info/refs?service=git-receive-pack'])('attaches only the plugin token to %s', async path => {
    if (path.startsWith('/github/git/')) upstream.mockImplementation(async () => new Response('0000', {
      headers: { 'Content-Type': `application/x-${path.includes('receive') ? 'git-receive' : 'git-upload'}-pack-advertisement` },
    }));
    const response = await fetch(`${await proxy()}${path}`, {
      headers: { Authorization: `Bearer ${jwt()}`, Cookie: randomBytes(16).toString('hex') },
    });
    expect(response.status).toBe(200);
    await response.text();
    const headers = new Headers(upstream.mock.calls[0][1].headers);
    expect(headers.get('authorization')).toBe(`Bearer ${token}`);
    expect(headers.has('cookie')).toBe(false);
    expect(headers.get('x-imajin-request-id')).toBe(response.headers.get('x-imajin-request-id'));
    expect(pluginCalls).toBe(1);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith({
      requestId: expect.any(String), outcome: 200,
    }, 'GitHub messenger request');
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(token);
  });
  it('requires no incoming credential and asks the plugin again on every request', async () => {
    const base = await proxy();
    expect((await fetch(`${base}/api/v3/user`)).status).toBe(200);
    token = jwt();
    reply = { token, expiresAt: Date.now() + 600_000 };
    expect((await fetch(`${base}/api/v3/user`, { headers: { Authorization: 'token default' } })).status).toBe(200);
    expect(new Headers(upstream.mock.calls[1][1].headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(pluginCalls).toBe(2);
  });
  it.each(['missing', 'expired-envelope', 'expired-jwt', 'malformed', 'refused', 'redirect', 'oversized'])(
    'fails closed on %s without caller-token fallback', async mode => {
      if (mode === 'missing') reply = {};
      if (mode === 'expired-envelope') reply = { token, expiresAt: Date.now() - 1 };
      if (mode === 'expired-jwt') reply = { token: jwt(1), expiresAt: Date.now() + 600_000 };
      if (mode === 'malformed') reply = { token: randomBytes(32).toString('hex'), expiresAt: Date.now() + 600_000 };
      if (mode === 'refused') { pluginStatus = 403; reply = { error: token }; }
      if (mode === 'redirect') pluginStatus = 302;
      if (mode === 'oversized') reply = { token: token.repeat(100), expiresAt: Date.now() + 600_000 };
      const response = await fetch(`${await proxy()}/api/v3/user`, { headers: { Authorization: `Bearer ${jwt()}` } });
      expect(response.status).toBe(401);
      expect(await response.text()).toContain('plugin token unavailable');
      expect(upstream).not.toHaveBeenCalled();
      expect(pluginCalls).toBe(1);
      expect(JSON.stringify(log.info.mock.calls)).not.toContain(token);
    });
  it('refuses missing configuration even with a valid caller JWT', async () => {
    const port = await listen(createProxyServer(loadConfig({ KERNEL_BASE_URL: 'https://kernel.test' })));
    upstream.mockClear();
    pluginCalls = 0;
    expect((await fetch(`http://127.0.0.1:${port}/api/v3/user`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
    expect(pluginCalls).toBe(0);
  });
  it.each(['caller', 'plugin'])('refuses a wrong %s OS UID before credential forwarding', async boundary => {
    if (boundary === 'caller') { config.agentUid = uid + 1; config.bridgeUid = uid + 1; }
    else config.pluginUid = uid + 1;
    const response = await fetch(`${await proxy()}/api/v3/user`);
    expect(response.status).toBe(401);
    expect(pluginCalls).toBe(0);
    expect(upstream).not.toHaveBeenCalled();
  });
  it.skipIf(uid !== 0)('refuses a real different-UID process before contacting the plugin', async () => {
    const url = `${await proxy()}/api/v3/user`;
    const status = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ['-e',
        'fetch(process.argv[1]).then(r=>process.stdout.write(String(r.status))).catch(()=>process.exit(1))', url],
      { uid: 65534, gid: 65534, env: {}, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    expect(status).toBe('401');
    expect(pluginCalls).toBe(0);
    expect(upstream).not.toHaveBeenCalled();
  });
  it('refuses an unsolicited credential response that races the plugin UID check', async () => {
    const actualGate = peerGate.hasLocalPeerUid;
    let finishAuthentication!: (allowed: boolean) => void;
    const authentication = new Promise<boolean>(resolve => { finishAuthentication = resolve; });
    const gate = vi.spyOn(peerGate, 'hasLocalPeerUid').mockImplementation(async (socket, allowed) => {
      if (allowed.length === 1) return authentication;
      return actualGate(socket, allowed);
    });
    const eager = createTcpServer(socket => {
      const body = JSON.stringify({ token, expiresAt: Date.now() + 600_000 });
      socket.on('error', () => undefined);
      socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
    await new Promise<void>(resolve => eager.listen(0, '127.0.0.1', resolve));
    config.port = (eager.address() as AddressInfo).port;
    try {
      const response = await fetch(`${await proxy()}/api/v3/user`);
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain(token);
      expect(upstream).not.toHaveBeenCalled();
      expect(pluginCalls).toBe(0);
    } finally {
      finishAuthentication(false);
      gate.mockRestore();
      await new Promise<void>(resolve => eager.close(() => resolve()));
    }
  });
  it('loads only non-secret channel configuration and redacts parse/IO errors', () => {
    const directory = mkdtempSync(join(tmpdir(), 'github-channel-config-'));
    const path = join(directory, 'channel.json');
    writeFileSync(path, JSON.stringify(config));
    expect(loadGithubChannelFile(path)).toEqual(config);
    const marker = randomBytes(32).toString('hex');
    writeFileSync(path, marker);
    expect(() => loadGithubChannelFile(path)).toThrow('Invalid or unavailable GitHub local channel configuration');
    expect(() => loadGithubChannelFile(join(directory, marker))).toThrow('Invalid or unavailable GitHub local channel configuration');
    expect(loadConfig({ KERNEL_BASE_URL: 'https://kernel.test' }).githubChannel).toBeUndefined();
  });
  it('does not retry a kernel credential rejection or log a raw error', async () => {
    upstream.mockRejectedValueOnce(new Error(token));
    const base = await proxy();
    const failed = await fetch(`${base}/api/v3/user`);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain(token);
    upstream.mockResolvedValueOnce(Response.json({ error: 'refused' }, { status: 401 }));
    expect((await fetch(`${base}/api/v3/user`)).status).toBe(401);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(pluginCalls).toBe(2);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });
  it.each([{}, { port: 0 }, { port: 65536 }, { port: 1.5 }, { agentUid: -1 },
    { bridgeUid: '0' }, { pluginUid: uid + 1 }])('rejects malformed channel configuration %#', changes => {
      expect(() => githubChannelConfig({ ...config, ...changes, ...(Object.keys(changes).length ? {} : { port: null }) })).toThrow('Invalid GitHub');
    });
});

it('uses only the exact live reverse socket tuple from the kernel table', async () => {
  const socket = { localAddress: '127.0.0.2', localPort: 443, remoteAddress: '127.0.0.1', remotePort: 54321 };
  const entry = `0: 0100007F:D431 0200007F:01BB 01 0:0 0:0 0 ${uid} 0 1234`;
  expect(peerUidFromTable(socket, `header\n${entry}`)).toBe(uid);
  for (const table of ['', `header\n${entry}\n${entry}`, `header\n${entry.replace(' 01 ', ' 06 ')}`,
    `header\n${entry.replace('D431', 'D432')}`, `header\n${entry.replace('1234', '0')}`]) {
    expect(peerUidFromTable(socket, table)).toBeUndefined();
  }
  expect(peerUidFromTable({ ...socket, remoteAddress: '10.0.0.1' }, `header\n${entry}`)).toBeUndefined();
  expect(await hasLocalPeerUid({} as never, [uid])).toBe(false);
  expect(await hasLocalPeerUid({} as never, [NaN])).toBe(false);
});
