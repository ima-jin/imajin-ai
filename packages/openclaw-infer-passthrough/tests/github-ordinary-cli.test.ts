import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createProxyServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { createGithubTlsServer } from '../../../deploy/github-box/github-tls.mjs';

const servers: Server[] = [];
const hasGh = spawnSync('gh', ['--version']).status === 0;
async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}
afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
function command(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number; output: string }> {
  return new Promise(resolve => {
    execFile(file, args, { env, timeout: 10_000 }, (error, stdout, stderr) =>
      resolve({ status: error ? 1 : 0, output: stdout + stderr }));
  });
}
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function credential() {
  // Synthetic transport fixture; the kernel mint/PoP contract has its own tests.
  return `${encode({ typ: 'app+jwt', alg: 'EdDSA' })}.${encode({
    sub: 'did:imajin:agent', azp: 'did:imajin:agent', aud: 'imajin:apps',
    scope: 'github:write', exp: Date.now() / 1000 + 600,
  })}.${randomBytes(64).toString('base64url')}`;
}
function packet(line: string): string {
  return `${(Buffer.byteLength(line) + 4).toString(16).padStart(4, '0')}${line}`;
}

it.skipIf(!hasGh)('ordinary gh api user, gh pr list and git ls-remote use only the private channel, never client credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'github-ordinary-turn-'));
  const ca = join(directory, 'cert.pem');
  const key = join(directory, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
    '-subj', '/CN=loopback', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', key, '-out', ca], { stdio: 'ignore' });
  const configDirectory = join(directory, 'gh');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: directory, GH_CONFIG_DIR: configDirectory,
    GH_ENTERPRISE_TOKEN: 'default', GH_PROMPT_DISABLED: '1', SSL_CERT_FILE: ca,
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_SSL_CAINFO: ca };
  let current = credential();
  const issued = [current];
  let pluginAvailable = true;
  let pluginCalls = 0;
  const kernelCalls: Array<{ path: string; authorized: boolean }> = [];
  const head = randomBytes(20).toString('hex');
  const kernelPort = await listen(createServer((req, res) => {
    kernelCalls.push({ path: req.url!, authorized: req.headers.authorization === `Bearer ${current}` });
    if (req.url?.includes('/github/git/')) {
      res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' });
      res.end(`${packet('# service=git-upload-pack\n')}0000${packet(`${head} HEAD\0symref=HEAD:refs/heads/main\n`)}${packet(`${head} refs/heads/main\n`)}0000`);
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url?.endsWith('/user') ? { login: 'fixture-employee' }
        : { data: { repository: { pullRequests: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } } } } }));
    }
  }));
  const pluginPort = await listen(createServer((req, res) => {
    pluginCalls++;
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/github-credential');
    expect(req.headers.authorization).toBeUndefined();
    res.writeHead(pluginAvailable ? 200 : 401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(pluginAvailable ? { token: current, expiresAt: Date.now() + 600_000 } : {}));
  }));
  const uid = process.getuid!();
  const proxyPort = await listen(createProxyServer({
    ...loadConfig({ KERNEL_BASE_URL: `http://127.0.0.1:${kernelPort}` }),
    githubChannel: { port: pluginPort, agentUid: uid, bridgeUid: uid, pluginUid: uid },
  }));
  const tlsPort = await listen(createGithubTlsServer({
    cert: await readFile(ca), key: await readFile(key),
  }, proxyPort, uid));
  env.GH_HOST = `127.0.0.1:${tlsPort}`;
  const run = (file: string, args: string[]) => command(file, args, env);
  const user = await run('gh', ['api', 'user', '--jq', '.login']);
  expect(user.status).toBe(0);
  expect(user.output.trim()).toBe('fixture-employee');
  const prs = await run('gh', ['pr', 'list', '--repo', `${env.GH_HOST}/fixture/repo`, '--json', 'number']);
  expect(prs.status).toBe(0);
  expect(prs.output.trim()).toBe('[]');
  const remote = `https://127.0.0.1:${tlsPort}/github/git/fixture/repo.git`;
  const refs = await run('git', ['-c', 'credential.helper=', 'ls-remote', remote, 'HEAD']);
  expect(refs.status).toBe(0);
  expect(refs.output).toContain(`${head}\tHEAD`);
  expect(kernelCalls.some(call => call.path.endsWith('/user'))).toBe(true);
  expect(kernelCalls.some(call => call.path.includes('/graphql'))).toBe(true);
  expect(kernelCalls.some(call => call.path.includes('git-upload-pack'))).toBe(true);
  expect(kernelCalls.every(call => call.authorized)).toBe(true);
  const beforeRotation = pluginCalls;
  current = credential();
  issued.push(current);
  expect((await run('gh', ['api', 'user', '--jq', '.login'])).status).toBe(0);
  expect(pluginCalls).toBe(beforeRotation + 1);
  expect(kernelCalls.at(-1)?.authorized).toBe(true);
  const beforeRefusal = kernelCalls.length;
  pluginAvailable = false;
  const denied = await run('gh', ['api', 'user', '--jq', '.login']);
  expect(denied.status).toBe(1);
  expect(kernelCalls).toHaveLength(beforeRefusal);
  const visible = JSON.stringify([env, user, prs, refs, denied]);
  expect(issued.some(token => visible.includes(token))).toBe(false);
  // No login or credential setup was necessary; disk writes are TLS fixture material only.
  const hosts = await readFile(join(configDirectory, 'hosts.yml'), 'utf8').catch(() => '');
  const gitConfig = await readFile(join(directory, '.gitconfig'), 'utf8').catch(() => '');
  expect(issued.some(token => hosts.includes(token) || gitConfig.includes(token))).toBe(false);
  expect(hosts).toBe('');
  expect(gitConfig).toBe('');
}, 30_000);
