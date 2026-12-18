import { execFile, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createProxyServer } from '../../../../../../packages/openclaw-infer-passthrough/src/server.js';
import { loadConfig } from '../../../../../../packages/openclaw-infer-passthrough/src/config.js';

const state = vi.hoisted(() => ({
  allowed: true, pluginAvailable: true, jwt: '', token: '', sign: vi.fn(), insert: vi.fn(), upstream: vi.fn(),
}));
vi.mock('../git-authority', () => ({
  gitAuthority: async (req: Request) => state.allowed && req.headers.get('authorization') === `Bearer ${state.jwt}`
    ? { actorDid: 'did:imajin:writer-agent', ownerDid: req.headers.get('x-acting-as') ?? 'did:imajin:owner', grantId: 'bound-grant', patLabel: 'writer' } : 403,
}));
vi.mock('../connector', async () => {
  const { fetchGithubApi } = await import('../api-http');
  const { apiAuditTarget } = await import('../api-audit');
  return {
    proxyGithubApi: async (_authority: unknown, req: Request, target: Parameters<typeof fetchGithubApi>[1], audit: (metadata: unknown) => Promise<void>) => {
      const metadata = ['GET', 'HEAD', 'OPTIONS'].includes(req.method)
        ? target : await apiAuditTarget(req, target, state.token);
      await audit(metadata);
      return fetchGithubApi(req, target, state.token);
    },
  };
});
vi.mock('@/src/db', () => ({ db: { insert: () => ({ values: state.insert }) }, attestations: {} }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: state.sign }));
import { githubApiRoute } from '../api-route';

let directory: string;
let kernel: Server;
let proxy: Server;
let plugin: Server;
let base: string;
const realFetch = globalThis.fetch;
const hasGh = spawnSync('gh', ['--version']).status === 0;
async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function gh(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('gh', args, {
      timeout: 15_000,
      env: {
        PATH: process.env.PATH, HOME: directory, GH_CONFIG_DIR: join(directory, 'gh'),
        GH_HOST: '127.0.0.1', GH_ENTERPRISE_TOKEN: 'default', GH_PROMPT_DISABLED: '1',
      },
    }, (error, stdout, stderr) => error ? reject(new Error(stderr)) : resolve(stdout));
    child.stdin?.end(input);
  });
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'imajin-gh-proxy-'));
  state.token = randomBytes(32).toString('hex');
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ typ: 'app+jwt', alg: 'EdDSA' })}.${encode({
    azp: 'did:imajin:writer-agent', sub: 'did:imajin:owner', exp: Date.now() / 1000 + 600,
  })}`;
  state.jwt = `${unsigned}.${sign(null, Buffer.from(unsigned), generateKeyPairSync('ed25519').privateKey).toString('base64url')}`;
  state.sign.mockImplementation(async value => ({ ...value, signature: 'test-node-signature' }));
  kernel = createServer((req, res) => {
    void (async () => {
      const response = await githubApiRoute(new Request(`http://kernel.test${req.url}`, {
        method: req.method, headers: req.headers as Record<string, string>,
        body: ['GET', 'HEAD'].includes(req.method ?? '') ? undefined : Readable.toWeb(req), duplex: 'half',
      } as RequestInit));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), res);
      else res.end();
    })().catch(() => res.destroy());
  });
  const kernelUrl = await listen(kernel);
  plugin = createServer((_req, res) => {
    res.writeHead(state.pluginAvailable ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.pluginAvailable ? { token: state.jwt, expiresAt: Date.now() + 600_000 } : {}));
  });
  await listen(plugin);
  const uid = process.getuid!();
  proxy = createProxyServer({ ...loadConfig({ KERNEL_BASE_URL: kernelUrl }),
    githubChannel: { port: (plugin.address() as AddressInfo).port, agentUid: uid, bridgeUid: uid, pluginUid: uid } });
  base = await listen(proxy);
  state.upstream.mockImplementation(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${state.token}`);
    if (url.endsWith('/graphql')) {
      const body = JSON.parse(await new Response(init.body).text());
      if (body.query.includes('ProxyRepository')) return Response.json({ data: { node: { repository: { nameWithOwner: 'ima-jin/imajin-ai' } } } });
      return Response.json({ data: { enqueuePullRequest: { clientMutationId: 'fixture' } } });
    }
    return Response.json({ number: 1, id: 1, html_url: 'https://github.com/ima-jin/imajin-ai/pull/1' }, { status: 201 });
  });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.startsWith('https://api.github.com/')
    ? state.upstream(url, init) : realFetch(url, init));
});
afterAll(async () => {
  vi.unstubAllGlobals();
  for (const server of [proxy, kernel, plugin]) {
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('REST PR creation and comment carry a signed PAT-labelled record and no credential in output', async () => {
  for (const path of ['repos/ima-jin/imajin-ai/pulls', 'repos/ima-jin/imajin-ai/issues/1/comments']) {
    const response = await fetch(`${base}/api/v3/${path}`, {
      method: 'POST', headers: { Authorization: `token ${state.jwt}`, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(response.status).toBe(201);
    expect(await response.text()).not.toContain(state.token);
    expect(state.insert).toHaveBeenCalledWith(expect.objectContaining({
      type: 'github.write', signature: 'test-node-signature',
      payload: expect.objectContaining({
        actorDid: 'did:imajin:writer-agent', grantId: 'bound-grant', patLabel: 'writer',
        repo: 'ima-jin/imajin-ai', operation: `POST /${path}`,
      }),
    }));
  }
});
it.skipIf(!hasGh)('real gh opens a PR, comments and enqueues against protocol fixtures with plugin-only JWT delivery', async () => {
  const created = await gh(['api', `${base}/api/v3/repos/ima-jin/imajin-ai/pulls`, '-X', 'POST', '-f', 'title=Fixture', '-f', 'head=fixture', '-f', 'base=main']);
  expect(JSON.parse(created).number).toBe(1);
  await gh(['api', `${base}/api/v3/repos/ima-jin/imajin-ai/issues/1/comments`, '-X', 'POST', '-f', 'body=Fixture']);
  const enqueued = await gh(['api', `${base}/api/graphql`, '-X', 'POST', '--input', '-'], JSON.stringify({
    query: 'mutation($input: EnqueuePullRequestInput!) { enqueuePullRequest(input:$input) { clientMutationId } }',
    variables: { input: { pullRequestId: 'fixture-id' } },
  }));
  expect(JSON.parse(enqueued).data.enqueuePullRequest.clientMutationId).toBe('fixture');
  expect(state.insert).toHaveBeenCalledWith(expect.objectContaining({
    payload: expect.objectContaining({ patLabel: 'writer', repo: 'ima-jin/imajin-ai', operation: 'POST /graphql' }),
  }));
  expect(created + enqueued).not.toContain(state.token);
}, 30_000);
it('refuses a write before GitHub if its signature or durable audit fails', async () => {
  for (const stage of [state.sign, state.insert]) {
    const before = state.upstream.mock.calls.length;
    stage.mockRejectedValueOnce(new Error('audit unavailable'));
    expect((await fetch(`${base}/api/v3/repos/ima-jin/imajin-ai/pulls`, {
      method: 'POST', headers: { Authorization: `Bearer ${state.jwt}` }, body: '{}',
    })).status).toBe(403);
    expect(state.upstream).toHaveBeenCalledTimes(before);
  }
});
it.each(['did:imajin:owner', 'did:imajin:org'])('attests REST intent and outcome for the verified owner %s', async owner => {
  const before = state.insert.mock.calls.length;
  const response = await fetch(`${base}/api/v3/repos/ima-jin/imajin-ai/actions/runs`, {
    headers: { Authorization: `Bearer ${state.jwt}`, 'X-Acting-As': owner },
  });
  expect(response.status).toBe(201);
  await response.text();
  expect(state.insert.mock.calls).toHaveLength(before + 2);
  expect(state.insert).toHaveBeenLastCalledWith(expect.objectContaining({
    subjectDid: owner, type: 'github.read',
    payload: expect.objectContaining({ ownerDid: owner, repo: 'ima-jin/imajin-ai', operation: 'GET /repos/ima-jin/imajin-ai/actions/runs' }),
  }));
});
it('refuses a REST read when its durable attestation fails', async () => {
  const before = state.upstream.mock.calls.length;
  state.insert.mockRejectedValueOnce(new Error('audit unavailable'));
  expect((await fetch(`${base}/api/v3/repos/ima-jin/imajin-ai`, {
    headers: { Authorization: `Bearer ${state.jwt}` },
  })).status).toBe(403);
  expect(state.upstream).toHaveBeenCalledTimes(before);
});
it('refuses missing and revoked grants before any GitHub call', async () => {
  const before = state.upstream.mock.calls.length;
  state.pluginAvailable = false;
  expect((await fetch(`${base}/api/v3/repos/ima-jin/imajin-ai/pulls`, { method: 'POST', body: '{}' })).status).toBe(401);
  state.pluginAvailable = true;
  state.allowed = false;
  expect((await fetch(`${base}/api/v3/repos/ima-jin/imajin-ai/pulls`, {
    method: 'POST', headers: { Authorization: `Bearer ${state.jwt}` }, body: '{}',
  })).status).toBe(403);
  expect(state.upstream).toHaveBeenCalledTimes(before);
});
