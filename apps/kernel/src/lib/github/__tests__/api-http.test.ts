import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchGithubApi, githubApiTarget } from '../api-http';
import { apiAuditTarget } from '../api-audit';
import { patBinding } from '../pat-binding';

afterEach(() => vi.unstubAllGlobals());
const request = (path = 'repos/ima-jin/imajin-ai/pulls', method = 'POST', body = '{}') =>
  new Request(`https://kernel.test/github/proxy/${path}`, {
    method, ...(method === 'GET' ? {} : { body }),
    headers: { 'Content-Type': 'application/json', Cookie: 'not-forwarded' },
  });
function target(req: Request) {
  const result = githubApiTarget(req);
  if (result instanceof Response) throw new Error('bad fixture');
  return result;
}

describe('PAT binding shape', () => {
  it.each([
    null, {}, { type: 'all' }, { type: 'dids', values: [] },
    { type: 'dids', values: ['did:imajin:github-connector'] },
    { type: 'dids', values: ['did:imajin:github-pat:a', 'did:imajin:github-pat:b'] },
    { type: 'dids', values: ['did:imajin:github-pat:../other'] },
    { type: 'dids', values: ['did:imajin:github-pat:UPPER'] },
    { type: 'dids', values: ['did:imajin:github-pat:'] },
    { type: 'dids', values: [1] },
  ])('refuses missing, multiple or malformed PAT binding %#', value => {
    expect(patBinding(value)).toBeNull();
  });
  it('accepts one labelled PAT, without repositories or operation permissions', () => {
    expect(patBinding({ type: 'dids', values: ['did:imajin:github-pat:agent-two'] }))
      .toEqual({ label: 'agent-two', targetDid: 'did:imajin:github-pat:agent-two' });
  });
});

describe('generic GitHub API transport', () => {
  it.each([
    ['repos/ima-jin/imajin-ai/pulls', 'POST'],
    ['repos/ima-jin/imajin-ai/environments/production', 'PUT'],
    ['repos/ima-jin/imajin-ai/deployments', 'POST'],
    ['repos/ima-jin/imajin-ai/actions/secrets/test', 'PUT'],
    ['repos/ima-jin/imajin-ai', 'DELETE'],
    ['graphql', 'POST'],
    ['user', 'GET'],
  ])('defers permissions to GitHub for %s %s', async (path, method) => {
    const token = randomBytes(32).toString('hex');
    const upstream = vi.fn().mockResolvedValue(Response.json({ message: 'Resource not accessible by personal access token' }, {
      status: 403, headers: { Location: token, 'Set-Cookie': token, 'WWW-Authenticate': token },
    }));
    vi.stubGlobal('fetch', upstream);
    const req = request(path, method);
    const response = await fetchGithubApi(req, target(req), token);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ message: 'Resource not accessible by personal access token' });
    expect(upstream.mock.calls[0][0]).toBe(`https://api.github.com/${path}`);
    const init = upstream.mock.calls[0][1];
    expect(init.redirect).toBe('manual');
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${token}`);
    expect(new Headers(init.headers).has('cookie')).toBe(false);
    expect(JSON.stringify([...response.headers])).not.toContain(token);
  });
  it.each(['', '/evil.test/path', '\\evil.test', '../outside'])('refuses invalid proxy route %s', path => {
    expect(githubApiTarget(request(path))).toBeInstanceOf(Response);
  });
  it.each([302, 307])('does not follow upstream redirects (%s)', async status => {
    const token = randomBytes(32).toString('hex');
    const fetcher = vi.fn().mockResolvedValue(new Response(token, { status, headers: { Location: `https://elsewhere.test/${token}` } }));
    vi.stubGlobal('fetch', fetcher);
    const req = request();
    const response = await fetchGithubApi(req, target(req), token);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(token);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(['raw', 'base64', 'basic'])('refuses %s credential reflections in response bodies', async form => {
    const token = randomBytes(32).toString('hex');
    const reflected = { raw: token, base64: Buffer.from(token).toString('base64'), basic: Buffer.from(`x-access-token:${token}`).toString('base64') }[form]!;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ reflected })));
    const req = request();
    const response = await fetchGithubApi(req, target(req), token);
    await expect(response.text()).rejects.toThrow('Git upstream stream rejected');
  });
  it('sanitizes transport errors and supports empty successful responses', async () => {
    const token = randomBytes(32).toString('hex');
    const logger = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(token)));
    const req = request();
    expect(await (await fetchGithubApi(req, target(req), token)).text()).not.toContain(token);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    expect((await fetchGithubApi(req, target(req), token)).status).toBe(204);
    expect(logger).not.toHaveBeenCalled();
    logger.mockRestore();
  });
  it('streams a fragmented short REST response without waiting for the guard tail to fill', async () => {
    const token = randomBytes(32).toString('hex');
    const chunks = ['{"number":', '1', '}'];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk === undefined) controller.close();
        else controller.enqueue(Buffer.from(chunk));
      },
    }), { headers: { 'Content-Type': 'application/json' } })));
    const req = request();
    expect(await (await fetchGithubApi(req, target(req), token)).json()).toEqual({ number: 1 });
  });
});

describe('GraphQL write provenance', () => {
  it('bounds audit parsing but leaves an oversized GraphQL request available for forwarding', async () => {
    const req = request('graphql', 'POST', 'x'.repeat(1024 * 1024 + 1));
    expect(await apiAuditTarget(req, target(req), randomBytes(32).toString('hex'))).toMatchObject({ repo: null });
    expect(await req.text()).toHaveLength(1024 * 1024 + 1);
  });
  it.each([
    new Response(null, { status: 403 }),
    Response.json({ data: { node: { nameWithOwner: 'ima-jin/imajin-ai' } } }),
    Response.json({ data: { node: {} } }),
  ])('handles repository lookup outcomes without introducing a permission gate %#', async upstream => {
    const req = request('graphql', 'POST', '{"variables":{"repositoryId":"test-id"}}');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream));
    expect((await apiAuditTarget(req, target(req), randomBytes(32).toString('hex'))).requestHash)
      .toMatch(/^[0-9a-f]{64}$/);
  });
  it('resolves a PR node to its repository and hashes the request without storing the body', async () => {
    const token = randomBytes(32).toString('hex');
    const req = request('graphql', 'POST', JSON.stringify({
      query: 'mutation($input: EnqueuePullRequestInput!) { enqueuePullRequest(input:$input) { clientMutationId } }',
      variables: { input: { pullRequestId: 'test-pr-id' } },
    }));
    const fetcher = vi.fn().mockResolvedValue(Response.json({ data: { node: { repository: { nameWithOwner: 'ima-jin/imajin-ai' } } } }));
    vi.stubGlobal('fetch', fetcher);
    const metadata = await apiAuditTarget(req, target(req), token);
    expect(metadata).toMatchObject({ repo: 'ima-jin/imajin-ai', operation: 'POST /graphql', requestHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(metadata)).not.toContain(token);
    expect(JSON.stringify(metadata)).not.toContain('test-pr-id');
    expect(fetcher.mock.calls[0][1].redirect).toBe('manual');
  });
  it.each([
    '{}', 'not-json', '{"variables":{"input":{}}}',
  ])('does not deny forwarding when non-repository metadata cannot be resolved %#', async body => {
    const req = request('graphql', 'POST', body);
    expect((await apiAuditTarget(req, target(req), randomBytes(32).toString('hex'))).repo).toBeNull();
  });
  it('does not record reflected credentials from a metadata lookup failure', async () => {
    const token = randomBytes(32).toString('hex');
    const req = request('graphql', 'POST', '{"variables":{"input":{"repositoryId":"test-id"}}}');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(token)));
    expect(JSON.stringify(await apiAuditTarget(req, target(req), token))).not.toContain(token);
  });
});
