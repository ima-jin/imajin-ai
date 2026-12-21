import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createGithubTlsServer, passthroughPath, passthroughOrigin, configuredAgentUid } from '../../deploy/github-box/github-tls.mjs';

let upstream;
let tls;
let cert;
const calls = [];
let status = 200;
async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}
beforeAll(async () => {
  const directory = mkdtempSync(join(tmpdir(), 'github-box-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
    '-subj', '/CN=loopback', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', join(directory, 'key'), '-out', join(directory, 'cert')], { stdio: 'ignore' });
  cert = readFileSync(join(directory, 'cert'));
  upstream = createServer((req, res) => {
    calls.push({ path: req.url, headers: req.headers, method: req.method });
    res.writeHead(status, { 'content-type': 'application/json', location: 'https://github.com/escape',
      'set-cookie': 'discard', 'www-authenticate': 'discard' });
    req.pipe(res);
  });
  tls = createGithubTlsServer({ cert, key: readFileSync(join(directory, 'key')) }, await listen(upstream));
  await listen(tls);
});
it.each(['', ' ', '-1', '1.5', '1000x', '9007199254740992', undefined])('rejects malformed stored agent UID %#', value => {
  expect(() => configuredAgentUid(value)).toThrow('agent UID unavailable');
});
it.each(['0', '1000\n'])('accepts the numeric stored agent UID %s', value => {
  expect(configuredAgentUid(value)).toBe(Number(value));
});
afterAll(async () => {
  for (const server of [tls, upstream]) {
    server?.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
function send(path, headers = {}, ca = cert) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: tls.address().port, path,
      method: 'POST', headers: { host: `127.0.0.1:${tls.address().port}`, ...headers }, setHost: false,
      ca, checkServerIdentity: (_hostname, peer) => checkServerIdentity('127.0.0.1', peer) }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end('{"query":"fixture"}');
  });
}
it.each([
  ['/repos/ima-jin/imajin-ai/pulls?state=open', '/api/v3/repos/ima-jin/imajin-ai/pulls?state=open'],
  ['/graphql', '/api/graphql'], ['/graphql?fixture=1', '/api/graphql?fixture=1'],
  ['/api/graphql', '/api/graphql'], ['/api/v3/search/issues', '/api/v3/search/issues'],
  ['/repos/ima-jin/imajin-ai/branches/topic%2Fbranch?per_page=10', '/api/v3/repos/ima-jin/imajin-ai/branches/topic%2Fbranch?per_page=10'],
  ['/github/git/ima-jin/imajin-ai.git/info/refs?service=git-upload-pack', '/github/git/ima-jin/imajin-ai.git/info/refs?service=git-upload-pack'],
])('maps stock gh and legacy route %s without changing the request', async (path, mapped) => {
  const response = await send(path);
  expect(response.status).toBe(200);
  expect(response.body).toBe('{"query":"fixture"}');
  expect(calls.at(-1)).toMatchObject({ path: mapped, method: 'POST' });
  for (const name of ['location', 'set-cookie', 'www-authenticate']) expect(response.headers[name]).toBeUndefined();
});
it.each(['did:imajin:personal', 'did:imajin:org'])('preserves the verified acting selector %s, never deriving an owner', async actingAs => {
  await send('/graphql', { 'x-acting-as': actingAs, 'x-acting-for': actingAs,
    'x-imajin-grant-id': 'selected-grant', cookie: 'discard', 'proxy-authorization': 'discard' });
  expect(calls.at(-1).headers).toMatchObject({ 'x-acting-as': actingAs, 'x-acting-for': actingAs, 'x-imajin-grant-id': 'selected-grant' });
  expect(calls.at(-1).headers.cookie).toBeUndefined();
  expect(calls.at(-1).headers['proxy-authorization']).toBeUndefined();
});
it.each([401, 403, 409, 502])('preserves closed authority/transport refusal %s with no retry', async code => {
  status = code;
  const before = calls.length;
  expect((await send('/graphql')).status).toBe(code);
  expect(calls).toHaveLength(before + 1);
  status = 200;
});
it('refuses redirects rather than following github.com', async () => {
  status = 302;
  const before = calls.length;
  const response = await send('/graphql');
  expect(response.status).toBe(502);
  expect(response.body).toContain('direct fallback is disabled');
  expect(calls).toHaveLength(before + 1);
  status = 200;
});
it.each([
  'https://github.com/escape', '//github.com/escape', '/\\escape',
  'http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8787/health',
  'http://127.0.0.1.evil.test/api/v3/user', '//127.0.0.1@evil.test/api/v3/user',
  '/%2f%2f169.254.169.254/latest/meta-data/', '/%5cescape',
  '/api/v3/../../health', '/api/v3/%2e%2e/%2e%2e/health',
  '/api/v3/a%2f..%2f..%2fhealth',
  '/repos/%00owner/repo', '/repos/%0d%0aHost:evil/repo', '/repos/%GG/repo', '/graphql#fragment',
])('refuses non-origin or invalid target %s before transfer', async path => {
  const before = calls.length;
  expect(passthroughPath(path)).toBeNull();
  const response = await send(path);
  expect(response.status).toBe(400);
  expect(response.body).toContain('host and path must match the loopback allowlist');
  expect(calls).toHaveLength(before);
});
it.each(['api.github.com', 'example.invalid', '169.254.169.254', '127.0.0.1:1', '127.0.0.1@evil.test', '127.0.0.1.evil.test', ''])(
  'rejects Host outside the listening authority: %s', async host => {
    const before = calls.length;
    const response = await send('/graphql', { host });
    expect(response.status).toBe(400);
    expect(response.body).toContain('host and path must match the loopback allowlist');
    expect(calls).toHaveLength(before);
  },
);
it.each([undefined, null, '', '/repos/a b', '/graphql\n', '/graphql\t'])('rejects malformed path %#', path => {
  expect(passthroughPath(path)).toBeNull();
});
it.each([0, -1, 65536, 8787.5, '8787', NaN])('rejects an invalid configured loopback port %#', port => {
  expect(() => createGithubTlsServer({}, port)).toThrow('Invalid loopback passthrough port');
});
it.each([
  [80, 'http://127.0.0.1'], [8787, 'http://127.0.0.1:8787'], [65535, 'http://127.0.0.1:65535'],
])('canonicalizes the fixed loopback origin for configured port %s', (port, expected) => {
  expect(passthroughOrigin(port)).toBe(expected);
});
it('keeps URL-shaped query values on the fixed passthrough origin', async () => {
  const path = '/repos/ima-jin/imajin-ai?url=http://169.254.169.254/latest/meta-data/';
  const before = calls.length;
  expect((await send(path)).status).toBe(200);
  expect(calls).toHaveLength(before + 1);
  const forwarded = new URL(calls.at(-1).path, 'http://127.0.0.1');
  expect(forwarded.pathname).toBe('/api/v3/repos/ima-jin/imajin-ai');
  expect(forwarded.searchParams.get('url')).toBe('http://169.254.169.254/latest/meta-data/');
});
it('preserves duplicate query keys, plus, spaces and reserved characters as data', async () => {
  const path = '/search/issues?q=repo%3Aima-jin%2Fimajin-ai+label%3Afoo&q=a%26b%2Bc%23d';
  expect((await send(path)).status).toBe(200);
  const forwarded = new URL(calls.at(-1).path, 'http://127.0.0.1');
  expect(forwarded.pathname).toBe('/api/v3/search/issues');
  expect(forwarded.searchParams.getAll('q')).toEqual(['repo:ima-jin/imajin-ai label:foo', 'a&b+c#d']);
});
it('requires a trusted per-box certificate, not insecure TLS', async () => {
  await expect(send('/graphql', {}, [])).rejects.toThrow();
});
it('refuses a TLS caller outside the configured agent UID before reaching 8787', async () => {
  const existing = tls;
  const before = calls.length;
  const directory = mkdtempSync(join(tmpdir(), 'github-box-uid-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
    '-subj', '/CN=loopback', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', join(directory, 'key'), '-out', join(directory, 'cert')], { stdio: 'ignore' });
  const otherCert = readFileSync(join(directory, 'cert'));
  tls = createGithubTlsServer({ cert: otherCert, key: readFileSync(join(directory, 'key')) },
    upstream.address().port, process.getuid() + 1);
  await listen(tls);
  try {
    const response = await send('/graphql', { 'x-agent-uid': String(process.getuid() + 1) }, otherCert);
    expect(response.status).toBe(403);
    expect(response.body).toContain('local user refused');
    expect(calls).toHaveLength(before);
  } finally {
    tls.closeAllConnections();
    await new Promise(resolve => tls.close(resolve));
    tls = existing;
  }
});
it('keeps the separate TLS unit outside both passthrough updater replacement sets', () => {
  const setup = readFileSync(new URL('../../deploy/github-box/setup.sh', import.meta.url), 'utf8');
  expect(setup).toContain('gh config set api_host 127.0.0.2 --host github.com');
  expect(setup).toContain('CAP_NET_BIND_SERVICE');
  expect(setup).toContain("credential.'https://127.0.0.2'.helper ''");
  expect(setup).toContain('-checkend 2592000');
  for (const path of ['../../deploy/agent-passthrough/update.mjs', '../../deploy/infer-passthrough/update.sh']) {
    expect(readFileSync(new URL(path, import.meta.url), 'utf8')).not.toContain('imajin-github-box');
  }
  const doc = readFileSync(new URL('../../docs/agents/github-git-read-proxy.md', import.meta.url), 'utf8');
  for (const text of ['setup.sh AGENT_UNIX_USER', 'Jin', 'ryan-artifact-jin', 'workflow', 'fine-grained PAT']) expect(doc).toContain(text);
  const boxSetup = doc.split('## One-time box setup for stock gh and git')[1].split('## Runtime credentials')[0];
  for (const text of ['atomically writes root-owned', '/etc/imajin/github-box/channel.json',
    '/usr/share/imajin/docs/github-git-read-proxy.md', 'mode 0644', '--bridge-uid UID', '--replace',
    'pluginUid = agentUid', 'does not restart or modify inference']) expect(boxSetup).toContain(text);
});
it('documents the bounded minter and messenger-only ordinary-turn delivery', () => {
  const doc = readFileSync(new URL('../../docs/agents/github-git-read-proxy.md', import.meta.url), 'utf8');
  for (const text of ['github-agent-token:v1', 'github_grant_revoked', 'github_consent_narrowed',
    'github_pin_mismatch', 'github_installation_read_only', '60 seconds before expiry',
    'AgentGithubAuth', 'never rewrites a live consent', 'messenger, never a principal',
    'githubLocalChannel', '/proc/net/tcp', 'The kernel is the system of record',
    'oauth_token: default', 'outcome', 'src/agent-plugin.test.ts',
    'github-ordinary-cli.test.ts', 'before any wake event']) {
    expect(doc).toContain(text);
  }
  expect(doc).not.toContain('export GH_TOKEN=');
  expect(doc).not.toContain('export GIT_CONFIG_VALUE_0=');
});
it('keeps the package runbook free of the retired GitHub environment delivery instructions', () => {
  const readme = readFileSync(new URL('../../packages/openclaw-infer-passthrough/README.md', import.meta.url), 'utf8');
  expect(readme).toContain('messenger, never a principal');
  expect(readme).toContain('gh/git receive no JWT');
  expect(readme).toContain('including unsolicited replies');
  expect(readme).not.toContain('process-only header injection');
  expect(readme).not.toContain('process memory/environment');
});
it('fails closed when the loopback passthrough is stopped', async () => {
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  const before = calls.length;
  const response = await send('/repos/ima-jin/imajin-ai');
  expect(response.status).toBe(502);
  expect(response.body).toContain('direct fallback is disabled');
  expect(calls).toHaveLength(before);
});
