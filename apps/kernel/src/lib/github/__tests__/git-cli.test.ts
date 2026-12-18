import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createProxyServer } from '../../../../../../packages/openclaw-infer-passthrough/src/server.js';
import { loadConfig } from '../../../../../../packages/openclaw-infer-passthrough/src/config.js';

const runtime = vi.hoisted(() => ({ allowed: true, writeAllowed: false, token: '', audit: vi.fn(), upstream: vi.fn() }));
vi.mock('../git-authority', () => ({
  gitAuthority: async (req: Request) =>
    runtime.allowed && (!req.url.includes('git-receive-pack') || runtime.writeAllowed)
      ? { actorDid: 'did:imajin:agent', ownerDid: 'did:imajin:owner', grantId: 'fixture', patLabel: 'writer' } : 403,
}));
vi.mock('../connector', async () => {
  const { fetchGitRead } = await import('../git-http');
  const forward = (_authority: unknown, req: Request, target: Parameters<typeof fetchGitRead>[1]) => fetchGitRead(req, target, runtime.token);
  return { proxyGitRepository: forward };
});
vi.mock('@/src/db', () => ({ db: { insert: () => ({ values: runtime.audit }) }, attestations: {} }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: async (value: unknown) => value }));
import { githubGitRoute } from '../git-route';

let directory: string;
let repository: string;
let checkout: string;
let kernel: Server;
let proxy: Server;
let plugin: Server;
let localUrl: string;
let jwt: string;
const realFetch = globalThis.fetch;

function git(args: string[], env: NodeJS.ProcessEnv = process.env, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const process = execFile('git', args, { env, encoding: 'buffer', timeout: 15_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.toString()));
      else resolve(stdout);
    });
    process.stdin?.end(input);
  });
}
async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function boxEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `url.${localUrl}/github/git/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
  };
}
async function commitFixture(): Promise<void> {
  await git(['-C', repository, 'add', 'content.txt']);
  const tree = (await git(['-C', repository, 'write-tree'])).toString().trim();
  const parent = await git(['-C', repository, 'rev-parse', '--verify', 'refs/heads/main'])
    .then(value => value.toString().trim(), () => undefined);
  // Synthetic protocol data in a temporary repo, not a run-identity configuration.
  const object = Buffer.from([
    `tree ${tree}`,
    ...(parent ? [`parent ${parent}`] : []),
    'author Fixture <fixture@example.test> 1700000000 +0000',
    'committer Fixture <fixture@example.test> 1700000000 +0000',
    '', 'test fixture', '',
  ].join('\n'));
  const commit = (await git(['-C', repository, 'hash-object', '-t', 'commit', '-w', '--stdin'],
    process.env, object)).toString().trim();
  await git(['-C', repository, 'update-ref', 'refs/heads/main', commit]);
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'imajin-git-3405-'));
  repository = join(directory, 'origin');
  checkout = join(directory, 'box-checkout');
  runtime.token = randomBytes(32).toString('hex');
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ typ: 'app+jwt', alg: 'EdDSA' })}.${encode({
    azp: 'did:imajin:agent', sub: 'did:imajin:owner', exp: Date.now() / 1000 + 600,
  })}`;
  jwt = `${unsigned}.${sign(null, Buffer.from(unsigned), generateKeyPairSync('ed25519').privateKey).toString('base64url')}`;
  await git(['init', '--initial-branch=main', repository]);
  await writeFile(join(repository, 'content.txt'), 'first\n');
  await commitFixture();
  kernel = createServer((req, res) => {
    void (async () => {
      const response = await githubGitRoute(new Request(`http://kernel.test${req.url}`, {
        method: req.method, headers: req.headers as Record<string, string>,
        body: req.method === 'POST' ? Readable.toWeb(req) : undefined, duplex: 'half',
      } as RequestInit));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), res);
      else res.end();
    })().catch(() => res.destroy());
  });
  const kernelUrl = await listen(kernel);
  plugin = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: jwt, expiresAt: Date.now() + 600_000 }));
  });
  await listen(plugin);
  const uid = process.getuid!();
  proxy = createProxyServer({ ...loadConfig({ KERNEL_BASE_URL: kernelUrl }),
    githubChannel: { port: (plugin.address() as AddressInfo).port, agentUid: uid, bridgeUid: uid, pluginUid: uid } });
  localUrl = await listen(proxy);
  runtime.upstream.mockImplementation(async (url: string, init: RequestInit) => {
    expect(url.startsWith('https://github.com/ima-jin/private.git/')).toBe(true);
    expect(new Headers(init.headers).get('authorization'))
      .toBe(`Basic ${Buffer.from(`x-access-token:${runtime.token}`).toString('base64')}`);
    const service = url.includes('git-receive-pack') ? 'receive-pack' : 'upload-pack';
    if (url.includes('info/refs?service=')) {
      const refs = await git([service, '--stateless-rpc', '--advertise-refs', repository]);
      const banner = `# service=git-${service}\n`;
      const packet = `${(Buffer.byteLength(banner) + 4).toString(16).padStart(4, '0')}${banner}0000`;
      return new Response(Buffer.concat([Buffer.from(packet), refs]), {
        headers: { 'Content-Type': `application/x-git-${service}-advertisement` },
      });
    }
    expect(url.endsWith(`/git-${service}`)).toBe(true);
    const input = Buffer.from(await new Response(init.body).arrayBuffer());
    return new Response(await git([service, '--stateless-rpc', repository], process.env, input), {
      headers: { 'Content-Type': `application/x-git-${service}-result` },
    });
  });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('https://github.com/')
    ? runtime.upstream(url, init) : realFetch(url, init));
}, 30_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const server of [proxy, kernel, plugin]) {
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }
  if (directory) await rm(directory, { recursive: true, force: true });
});

it('real git clones/pulls/pushes through both HTTP boundaries, denies missing grant/revoke, and leaves no credential on disk', async () => {
  const env = boxEnvironment();
  expect(JSON.stringify(env)).not.toContain(runtime.token);
  expect(JSON.stringify(env)).not.toContain(jwt);
  await git(['clone', 'https://github.com/ima-jin/private.git', checkout], env);
  expect((await readFile(join(checkout, 'content.txt'), 'utf8')).replaceAll('\r\n', '\n')).toBe('first\n');
  await writeFile(join(repository, 'content.txt'), 'second\n');
  await commitFixture();
  await git(['-C', checkout, 'pull', '--ff-only'], env);
  expect((await readFile(join(checkout, 'content.txt'), 'utf8')).replaceAll('\r\n', '\n')).toBe('second\n');
  const beforePush = runtime.upstream.mock.calls.length;
  await expect(git(['-C', checkout, 'push', '--dry-run'], env)).rejects.toThrow('403');
  expect(runtime.upstream).toHaveBeenCalledTimes(beforePush);
  runtime.writeAllowed = true;
  await git(['-C', checkout, 'push', 'origin', 'HEAD:refs/heads/proxy-write'], env);
  expect((await git(['-C', repository, 'rev-parse', 'refs/heads/proxy-write'])).toString())
    .toBe((await git(['-C', checkout, 'rev-parse', 'HEAD'])).toString());
  expect(runtime.audit).toHaveBeenCalledWith(expect.objectContaining({
    type: 'github.write', payload: expect.objectContaining({
      actorDid: 'did:imajin:agent', grantId: 'fixture', repo: 'ima-jin/private', operation: 'git-receive-pack',
    }),
  }));
  runtime.writeAllowed = false;
  const afterPush = runtime.upstream.mock.calls.length;
  await expect(git(['-C', checkout, 'push', 'origin', 'HEAD:refs/heads/refused'], env)).rejects.toThrow('403');
  expect(runtime.upstream).toHaveBeenCalledTimes(afterPush);
  runtime.allowed = false;
  await expect(git(['-C', checkout, 'fetch'], env)).rejects.toThrow('403');
  const config = await readFile(join(checkout, '.git', 'config'), 'utf8');
  expect(config).not.toContain(runtime.token);
  expect(config).not.toContain(jwt);
  expect(config).toContain('https://github.com/ima-jin/private.git');
  expect(runtime.audit).toHaveBeenCalledWith(expect.objectContaining({
    payload: expect.objectContaining({ actorDid: 'did:imajin:agent', ownerDid: 'did:imajin:owner' }),
  }));
}, 30_000);
