import { execFile, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createProxyServer } from '../../../../../../packages/openclaw-infer-passthrough/src/server.js';
import { loadConfig } from '../../../../../../packages/openclaw-infer-passthrough/src/config.js';

const state = vi.hoisted(() => ({
  employee: false, org: true, revoked: false, jwt: '', employeeToken: '', orgToken: '',
  records: vi.fn(), upstream: vi.fn(),
}));
vi.mock('../git-authority', () => ({
  gitAuthority: async (req: Request) => {
    if (state.revoked || req.headers.get('authorization') !== `Bearer ${state.jwt}`) return 403;
    const pin = req.headers.get('x-imajin-grant-id');
    const org = { actorDid: 'agent', ownerDid: 'org', grantId: 'org-grant',
      patLabel: 'work', credential: 'installation', layer: 'org-installation' };
    const employee = { actorDid: 'agent', ownerDid: 'employee', grantId: 'employee-grant',
      patLabel: 'primary', credential: 'oauth', layer: 'employee-connection' };
    if (pin) {
      if (pin === org.grantId && state.org) return org;
      if (pin === employee.grantId && state.employee) return employee;
      return 403;
    }
    if (state.employee) return { ...employee, ...(state.org ? { fallback: org } : {}) };
    return state.org ? org : 403;
  },
}));
vi.mock('../connector', async () => {
  const { fetchGithubApi } = await import('../api-http');
  return {
    proxyGithubApi: async (authority: { layer: string }, request: Request,
      target: Parameters<typeof fetchGithubApi>[1], audit: (metadata: unknown) => Promise<void>) => {
      await audit(target);
      const token = authority.layer === 'org-installation' ? state.orgToken : state.employeeToken;
      return fetchGithubApi(request, target, token);
    },
  };
});
vi.mock('@/src/db', () => ({ db: { insert: () => ({ values: state.records }) }, attestations: {} }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({
  prepareMechanicalAttestation: async (value: unknown) => value,
}));
import { githubApiRoute } from '../api-route';

let kernel: Server;
let proxy: Server;
let plugin: Server;
let origin: string;
let directory: string;
const realFetch = globalThis.fetch;
const hasGh = spawnSync('gh', ['--version']).status === 0;
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function gh(path: string, pin?: string) {
  const args = ['api', `${origin}/api/v3/repos/fixture/${path}`, '--jq', '.servedBy'];
  if (pin) args.push('-H', `X-Imajin-Grant-Id: ${pin}`);
  return new Promise<{ status: number; output: string }>(resolve => {
    execFile('gh', args, {
      timeout: 15_000,
      env: { PATH: process.env.PATH, HOME: directory, GH_CONFIG_DIR: join(directory, 'gh'),
        GH_HOST: '127.0.0.1', GH_ENTERPRISE_TOKEN: 'default', GH_PROMPT_DISABLED: '1' },
    }, (error, stdout) => resolve({ status: error ? 1 : 0, output: stdout.trim() }));
  });
}
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'github-org-layers-'));
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ typ: 'app+jwt', alg: 'EdDSA' })}.${encode({
    azp: 'did:imajin:agent', sub: 'did:imajin:org', exp: Date.now() / 1000 + 600,
  })}`;
  state.jwt = `${unsigned}.${sign(null, Buffer.from(unsigned), generateKeyPairSync('ed25519').privateKey).toString('base64url')}`;
  state.employeeToken = randomBytes(32).toString('hex');
  state.orgToken = randomBytes(32).toString('hex');
  kernel = createServer((req, res) => {
    void (async () => {
      const response = await githubApiRoute(new Request(`http://kernel.test${req.url}`, {
        method: req.method, headers: req.headers as Record<string, string>,
        body: ['GET', 'HEAD'].includes(req.method ?? '') ? undefined : Readable.toWeb(req), duplex: 'half',
      } as RequestInit));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    })().catch(() => res.destroy());
  });
  const kernelUrl = await listen(kernel);
  plugin = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: state.jwt, expiresAt: Date.now() + 600_000 }));
  });
  await listen(plugin);
  const uid = process.getuid!();
  proxy = createProxyServer({ ...loadConfig({ KERNEL_BASE_URL: kernelUrl }),
    githubChannel: { port: (plugin.address() as AddressInfo).port, agentUid: uid, bridgeUid: uid, pluginUid: uid } });
  origin = await listen(proxy);
  state.upstream.mockImplementation(async (url: string, init: RequestInit) => {
    const employee = new Headers(init.headers).get('authorization') === `Bearer ${state.employeeToken}`;
    if (init.body) await new Response(init.body).arrayBuffer();
    if (url.endsWith('/graphql')) return Response.json(employee
      ? { data: null, errors: [{ type: 'FORBIDDEN' }] } : { data: { viewer: { login: 'installation' } } });
    const allowed = employee ? url.endsWith('/employee-only') : url.endsWith('/org-only');
    return Response.json({ servedBy: allowed ? (employee ? 'employee-connection' : 'org-installation') : 'denied' },
      { status: allowed ? 200 : 403 });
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

it.skipIf(!hasGh)('prints credential-free CLI evidence for org-only, employee-first, fallback, pin and revoke', async () => {
  const orgOnly = await gh('org-only');
  expect(orgOnly).toEqual({ status: 0, output: 'org-installation' });
  console.info('$ gh api "$PASSTHROUGH/api/v3/repos/fixture/org-only" --jq .servedBy\norg-installation (employee connection absent; exit 0)');
  state.employee = true;
  state.upstream.mockClear();
  const employee = await gh('employee-only');
  expect(employee).toEqual({ status: 0, output: 'employee-connection' });
  expect(state.upstream).toHaveBeenCalledTimes(1);
  console.info('$ gh api "$PASSTHROUGH/api/v3/repos/fixture/employee-only" --jq .servedBy\nemployee-connection (one upstream attempt; exit 0)');
  const fallback = await gh('org-only');
  expect(fallback).toEqual({ status: 0, output: 'org-installation' });
  console.info('$ gh api "$PASSTHROUGH/api/v3/repos/fixture/org-only" --jq .servedBy\norg-installation (employee GitHub 403, then org 200; exit 0)');
  expect((await gh('employee-only', 'org-grant')).status).toBe(1);
  console.info('$ gh api "$PASSTHROUGH/api/v3/repos/fixture/employee-only" -H "X-Imajin-Grant-Id: org-grant"\nHTTP 403 (pinned org; no employee fallback; exit 1)');
  expect((await gh('neither')).status).toBe(1);
  console.info('$ gh api "$PASSTHROUGH/api/v3/repos/fixture/neither"\nHTTP 403 (neither layer permits; exit 1)');
  const graphql = await realFetch(`${origin}/api/graphql`, {
    method: 'POST', headers: { Authorization: `Bearer ${state.jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'query { viewer { login } }' }),
  });
  expect(await graphql.json()).toEqual({ data: { viewer: { login: 'installation' } } });
  expect(state.records).toHaveBeenCalledWith(expect.objectContaining({
    payload: expect.objectContaining({ layer: 'org-installation', fallback: 'replayed-org' }),
  }));
  console.info('POST $PASSTHROUGH/api/graphql (read-only query; employee HTTP 200 FORBIDDEN)\norg replay returned data; signed fallback=replayed-org');
  const oversized = await realFetch(`${origin}/api/v3/repos/fixture/employee-only`, {
    method: 'POST', headers: { Authorization: `Bearer ${state.jwt}` }, body: new Uint8Array(8 * 1024 * 1024 + 1),
  });
  expect(oversized.status).toBe(200);
  expect(oversized.headers.get('X-Imajin-Fallback')).toBe('skipped-size');
  expect(state.records).toHaveBeenCalledWith(expect.objectContaining({
    payload: expect.objectContaining({ layer: 'employee-connection', fallback: 'skipped-size' }),
  }));
  console.info('POST $PASSTHROUGH/api/v3/repos/fixture/employee-only (8 MiB + 1 byte)\nemployee HTTP 200; X-Imajin-Fallback: skipped-size; signed fallback=skipped-size');
  state.revoked = true;
  const before = state.upstream.mock.calls.length;
  expect((await gh('org-only')).status).toBe(1);
  expect(state.upstream).toHaveBeenCalledTimes(before);
  console.info('$ gh api "$PASSTHROUGH/api/v3/repos/fixture/org-only"\nHTTP 403 (employee removal/revoke; zero upstream calls; exit 1)');
  const records = JSON.stringify(state.records.mock.calls);
  for (const secret of [state.jwt, state.employeeToken, state.orgToken]) {
    expect(records).not.toContain(secret);
    expect(orgOnly.output + employee.output + fallback.output).not.toContain(secret);
  }
  expect(state.records).toHaveBeenCalledWith(expect.objectContaining({
    type: 'github.read', payload: expect.objectContaining({ layer: 'org-installation' }),
  }));
  expect(state.records).toHaveBeenCalledWith(expect.objectContaining({
    type: 'github.read', payload: expect.objectContaining({ layer: 'employee-connection' }),
  }));
}, 30_000);
