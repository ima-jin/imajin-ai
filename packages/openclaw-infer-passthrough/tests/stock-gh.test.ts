/**
 * Opt-in protocol proof with the unmodified gh binary, not a gh wrapper.
 * Run as root only to bind 127.0.0.2:443, with STOCK_GH_BINARY pointing to 2.107.0.
 * All GitHub responses are local fixtures; no external write/merge is possible.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProxyServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
// @ts-expect-error Standalone deployment module has no TypeScript declaration.
import { createGithubTlsServer } from '../../../deploy/github-box/github-tls.mjs';

const binary = process.env.STOCK_GH_BINARY;
const enabled = !!binary && process.platform === 'linux' && process.getuid?.() === 0;
const records: { method: string; path: string; query: string }[] = [];
const directory = mkdtempSync(join(tmpdir(), 'stock-gh-'));
let kernel: Server;
let proxy: Server;
let tls: Server;
let jwt: string;
let denied = false;
const repoName = 'ima-jin/box-fixture';
const pr = {
  id: 'PR_fixture', number: 1, title: 'Fixture PR', state: 'OPEN', url: `https://github.com/${repoName}/pull/1`,
  body: '', baseRefName: 'main', headRefName: 'fixture', headRefOid: 'a'.repeat(40),
  isDraft: false, maintainerCanModify: true, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  viewerCanUpdate: true, viewerDidAuthor: true, isCrossRepository: false,
  author: { login: 'fixture' }, headRepositoryOwner: { login: 'ima-jin' },
  headRepository: { id: 'R_fixture', name: 'box-fixture', nameWithOwner: repoName, owner: { login: 'ima-jin' } },
  commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: { contexts: {
    nodes: [{ __typename: 'CheckRun', name: 'fixture-check', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: `https://github.com/${repoName}/actions/runs/1`, startedAt: '2026-12-16T00:00:00Z',
      completedAt: '2026-12-16T00:01:00Z', checkSuite: { workflowRun: { workflow: { name: 'Fixture' } } } }],
    pageInfo: { hasNextPage: false },
  } } } }] },
};
const issue = { id: 'I_fixture', number: 1, title: 'Fixture issue', state: 'OPEN',
  url: `https://github.com/${repoName}/issues/1`, body: '', author: { login: 'fixture' } };
const repository = {
  id: 'R_fixture', name: 'box-fixture', nameWithOwner: repoName, owner: { login: 'ima-jin', __typename: 'Organization' },
  url: `https://github.com/${repoName}`, viewerPermission: 'ADMIN', isPrivate: true, isFork: false, hasIssuesEnabled: true,
  defaultBranchRef: { name: 'main' }, parent: null, mergeCommitAllowed: true, rebaseMergeAllowed: true, squashMergeAllowed: true,
  pullRequest: pr, issue, issueOrPullRequest: { ...issue, __typename: 'Issue' },
  pullRequests: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } },
  issues: { nodes: [issue], totalCount: 1, pageInfo: { hasNextPage: false } },
  refs: { nodes: [{ name: 'main' }, { name: 'fixture' }] },
};
async function listen(server: Server, port = 0, host = '127.0.0.1') {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return (server.address() as AddressInfo).port;
}
function command(executable: string, args: string[], input?: string, extraEnv = {}): Promise<{ code: number; output: string }> {
  return new Promise(resolve => {
    const child = execFile(executable, args, {
      cwd: directory, timeout: 20_000,
      env: { PATH: process.env.PATH, HOME: directory, GH_CONFIG_DIR: join(directory, 'gh'),
        GH_HOST: 'github.com', GH_TOKEN: jwt, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
        SSL_CERT_FILE: join(directory, 'cert'), GIT_SSL_CAINFO: join(directory, 'cert'),
        GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...extraEnv },
    }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) || 1 : 0, output: stdout + stderr }));
    child.stdin?.end(input);
  });
}

describe.skipIf(!enabled)('stock gh 2.107.0 through the box (local protocol fixtures)', () => {
  beforeAll(async () => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
      '-subj', '/CN=box-fixture', '-addext', 'subjectAltName=IP:127.0.0.2',
      '-keyout', join(directory, 'key'), '-out', join(directory, 'cert')], { stdio: 'ignore' });
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ typ: 'app+jwt', alg: 'EdDSA' })}.${encode({
      sub: 'did:imajin:agent', azp: 'did:imajin:agent', exp: Date.now() / 1000 + 600,
    })}`;
    jwt = `${unsigned}.${sign(null, Buffer.from(unsigned), generateKeyPairSync('ed25519').privateKey).toString('base64url')}`;
    kernel = createServer((req, res) => {
      void (async () => {
        const parts: Buffer[] = [];
        for await (const chunk of req) parts.push(chunk);
        expect(req.headers.authorization).toBe(`Bearer ${jwt}`);
        const body = Buffer.concat(parts).toString();
        const query = req.url === '/github/proxy/graphql' ? JSON.parse(body).query as string : '';
        records.push({ method: req.method!, path: req.url!, query });
        if (denied) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'GitHub grant bound to a stored PAT required' }));
          return;
        }
        if (req.url?.startsWith('/github/git/')) {
          const path = req.url.slice('/github/git'.length).split('?')[0];
          const child = spawn('git', ['http-backend'], { env: {
            PATH: process.env.PATH, GIT_PROJECT_ROOT: directory, GIT_HTTP_EXPORT_ALL: '1',
            PATH_INFO: path, QUERY_STRING: req.url.split('?')[1] ?? '',
            REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers['content-type'] ?? '', REMOTE_USER: 'fixture',
          } });
          const chunks: Buffer[] = [];
          child.stdout.on('data', chunk => chunks.push(chunk));
          child.on('close', () => {
            const response = Buffer.concat(chunks);
            const split = response.indexOf('\r\n\r\n');
            const headers = response.subarray(0, split).toString();
            const type = /^Content-Type: (.+)$/im.exec(headers)?.[1].trim() ?? 'text/plain';
            res.writeHead(200, { 'content-type': type });
            res.end(response.subarray(split + 4));
          });
          child.stdin.end(Buffer.concat(parts));
          return;
        }
        let result: unknown = {};
        if (query) result = { data: {
          viewer: { login: 'fixture' }, repository, node: pr,
          createPullRequest: { pullRequest: pr }, createIssue: { issue },
          addComment: { subject: issue, commentEdge: { node: { url: `${issue.url}#issuecomment-1` } } },
          mergePullRequest: { pullRequest: { ...pr, state: 'MERGED' } },
        } };
        else if (req.url?.includes('/search/issues')) result = { total_count: 1, items: [{ number: 1, title: 'Fixture issue' }] };
        else if (req.url?.endsWith('/actions/runs/1/jobs')) result = { total_count: 0, jobs: [] };
        else if (req.url?.includes('/actions/runs')) {
          const run = { id: 1, name: 'Fixture', display_title: 'Fixture', status: 'completed', conclusion: 'success',
            workflow_id: 1, run_number: 1, event: 'push', head_branch: 'fixture', head_sha: 'a'.repeat(40),
            html_url: `https://github.com/${repoName}/actions/runs/1`, created_at: '2026-12-16T00:00:00Z',
            updated_at: '2026-12-16T00:01:00Z', run_started_at: '2026-12-16T00:00:00Z' };
          result = req.url.includes('/runs/1') ? run : { total_count: 1, workflow_runs: [run] };
        } else if (req.url?.includes('/actions/workflows')) result = { id: 1, name: 'Fixture' };
        else if (req.url?.includes('/comments')) result = { html_url: `${issue.url}#issuecomment-1` };
        else result = { full_name: repoName, login: 'fixture' };
        if (query.includes('__type(')) {
          const data: Record<string, unknown> = {};
          for (const match of query.matchAll(/(\w+): __type\(name: "([^"]+)"\)/g)) {
            data[match[1]] = query.includes('enumValues') ? { enumValues: [{ name: 'ISSUE' }] } : { fields: [] };
          }
          result = { data };
        } else if (query.includes('query PullRequestStatusChecks')) {
          result = { data: { node: { statusCheckRollup: pr.commits } } };
        } else if (query.includes('mutation PullRequestMerge')) {
          result = { data: { mergePullRequest: { clientMutationId: null } } };
        } else if (query.includes('mutation CommentCreate')) {
          result = { data: { addComment: { commentEdge: { node: { url: `${issue.url}#issuecomment-1` } } } } };
        } else if (query === '{viewer{login}}') result = { data: { viewer: { login: 'fixture' } } };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      })().catch(() => res.destroy());
    });
    proxy = createProxyServer(loadConfig({ KERNEL_BASE_URL: `http://127.0.0.1:${await listen(kernel)}` }));
    await listen(proxy, 8787);
    tls = createGithubTlsServer({ cert: readFileSync(join(directory, 'cert')), key: readFileSync(join(directory, 'key')) });
    await listen(tls, 443, '127.0.0.2');
    expect((await command(binary!, ['config', 'set', 'api_host', '127.0.0.2', '--host', 'github.com'])).code).toBe(0);
    execFileSync('git', ['init', '--bare', join(directory, 'ima-jin', 'box-fixture.git')], { stdio: 'ignore' });
    execFileSync('git', ['--git-dir', join(directory, 'ima-jin', 'box-fixture.git'), 'config', 'http.receivepack', 'true']);
    writeFileSync(join(directory, '.gitconfig'), `[url "https://127.0.0.2/github/git/"]\n insteadOf = https://github.com/\n[credential]\n helper =\n`);
    console.log((await command(binary!, ['--version'])).output.trim());
  });
  afterAll(async () => {
    for (const server of [tls, proxy, kernel]) {
      server?.closeAllConnections();
      if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  const commands = [
    ['pr', 'list', '--json', 'number'], ['pr', 'view', '1', '--json', 'number'],
    ['pr', 'create', '--head', 'fixture', '--base', 'main', '--title', 'Fixture', '--body', 'Fixture'],
    ['pr', 'checks', '1'], ['pr', 'merge', '1', '--squash'],
    ['issue', 'list', '--json', 'number'], ['issue', 'view', '1', '--json', 'number,title'],
    ['issue', 'create', '--title', 'Fixture', '--body', 'Fixture'], ['issue', 'comment', '1', '--body', 'Fixture'],
    ['run', 'list', '--json', 'databaseId'], ['run', 'view', '1', '--json', 'databaseId'],
  ];
  it.each(commands)('stock gh %s %s reaches only the loopback fixture', async (...args) => {
    const before = records.length;
    const result = await command(binary!, [...args, '-R', repoName]);
    console.log(`$ gh ${[...args, '-R', repoName].join(' ')}\n${result.output.trim()}\nexit ${result.code}`);
    expect(result.code).toBe(0);
    expect(records.length).toBeGreaterThan(before);
    expect(result.output).not.toContain(jwt);
  }, 30_000);
  it.each([
    ['search', 'issues', '--repo', repoName, '--json', 'number'],
    ['api', `repos/${repoName}`], ['api', 'graphql', '-f', 'query={viewer{login}}'],
    ['api', 'http://127.0.0.1:8787/api/v3/repos/ima-jin/box-fixture'],
  ])('stock gh %s %s routes API calls', async (...args) => {
    const before = records.length;
    const legacy = args.some(value => value.startsWith('http:'));
    const result = await command(binary!, args, undefined, legacy ? { GH_HOST: '127.0.0.1', GH_TOKEN: '', GH_ENTERPRISE_TOKEN: jwt } : {});
    console.log(`$ gh ${args.join(' ')}\n${result.output.trim()}\nexit ${result.code}`);
    if (result.code) console.log('LAST QUERY', records.at(-1)?.query);
    expect(result.code).toBe(0);
    expect(records.length).toBeGreaterThan(before);
  });
  it('git clone/fetch/push use the same passthrough without a credential helper', async () => {
    const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://127.0.0.2/github/git/.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${jwt}` };
    for (const args of [
      ['clone', `https://github.com/${repoName}.git`, 'checkout'],
      ['-C', 'checkout', 'fetch', 'origin'],
      ['-C', 'checkout', 'push', 'origin', 'HEAD:refs/heads/fixture'],
    ]) {
      // Seed a local commit with the configured run identity, never override author/committer.
      if (args.includes('push')) {
        writeFileSync(join(directory, 'checkout', 'fixture.txt'), 'fixture\n');
        execFileSync('git', ['-C', join(directory, 'checkout'), 'add', 'fixture.txt']);
        execFileSync('git', ['-C', join(directory, 'checkout'), 'commit', '-m', 'test: local box fixture'], { stdio: 'ignore' });
      }
      const result = await command('git', args, undefined, env);
      console.log(`$ git ${args.join(' ')}\n${result.output.trim()}\nexit ${result.code}`);
      expect(result.code).toBe(0);
    }
    expect(records.some(record => record.path.includes('git-receive-pack'))).toBe(true);
  }, 30_000);
  it('missing grant/binding refuses the next gh request with no direct fallback', async () => {
    denied = true;
    const before = records.length;
    const result = await command(binary!, ['api', `repos/${repoName}`]);
    console.log(`$ gh api repos/${repoName} # grant unavailable\n${result.output.trim()}\nexit ${result.code}`);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('stored PAT required');
    expect(records).toHaveLength(before + 1);
    denied = false;
    console.log(`All ${records.length} recorded requests used the local kernel fixture; no GitHub credential, keyring, wrapper, login, or external write.`);
  });
});
