import { randomBytes } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';

const { sign, insert } = vi.hoisted(() => ({ sign: vi.fn(), insert: vi.fn() }));
vi.mock('@/src/db', () => ({ db: { insert: () => ({ values: insert }) }, attestations: {} }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: sign }));
import { githubProxyAudit } from '../proxy-audit';
import { githubApiRoute } from '../api-route';
const { authority, proxy } = vi.hoisted(() => ({ authority: vi.fn(), proxy: vi.fn() }));
vi.mock('../git-authority', () => ({ gitAuthority: authority }));
vi.mock('../connector', () => ({ proxyGithubApi: proxy }));
const serving = { actorDid: 'did:imajin:agent', ownerDid: 'did:imajin:org', grantId: 'grant', patLabel: 'primary' };
beforeEach(() => {
  vi.resetAllMocks();
  sign.mockImplementation(async value => value);
  insert.mockResolvedValue(undefined);
  authority.mockResolvedValue(serving);
});
it.each(['GET', 'POST'])('attests API %s outcomes with agent, delegator, grant, repo, operation and request id', async method => {
  const requestId = '12345678-1234-1234-1234-123456789abc';
  const secret = randomBytes(32).toString('hex');
  proxy.mockImplementation(async (_authority, _request, target, requested) => {
    await requested(target);
    return Response.json({ ok: true }, { status: 200 });
  });
  const response = await githubApiRoute(new Request(`https://kernel.test/github/proxy/repos/o/r/issues?private=${secret}`, {
    method, headers: { Authorization: `Bearer ${secret}`, 'x-imajin-request-id': requestId },
  }));
  expect(response.status).toBe(200);
  expect(sign).toHaveBeenCalledTimes(2);
  expect(sign.mock.calls[1][0]).toMatchObject({
    type: method === 'GET' ? 'github.read' : 'github.write',
    payload: { actorDid: serving.actorDid, ownerDid: serving.ownerDid, grantId: serving.grantId,
      repo: 'o/r', operation: `${method} /repos/o/r/issues`, requestId, phase: 'outcome', outcome: 'succeeded', status: 200 },
  });
  expect(JSON.stringify(sign.mock.calls)).not.toContain(secret);
});
it.each([403, 502])('records HTTP %s and never retries an API attempt', async status => {
  proxy.mockImplementation(async (_authority, _request, target, requested) => {
    await requested(target);
    return new Response(null, { status });
  });
  expect((await githubApiRoute(new Request('https://kernel.test/github/proxy/user'))).status).toBe(status);
  expect(sign.mock.calls[1][0].payload).toMatchObject({ phase: 'outcome', status,
    outcome: status === 403 ? 'refused' : 'unavailable', repo: null });
  expect(proxy).toHaveBeenCalledTimes(1);
});
it('records value-free transport failure and generates a safe correlation id', async () => {
  const secret = randomBytes(32).toString('hex');
  const audit = githubProxyAudit(serving, { repo: 'o/r', operation: 'git-upload-pack' },
    'github.git.fetch', 'none', new Request('https://kernel.test', { headers: { 'x-imajin-request-id': secret } }));
  await audit.requested();
  await expect(audit.result(async () => { throw new Error(secret); })).rejects.toThrow();
  expect(sign.mock.calls[1][0].payload).toMatchObject({ phase: 'outcome', outcome: 'unavailable', status: null });
  expect(sign.mock.calls[0][0].payload.requestId).toBe(sign.mock.calls[1][0].payload.requestId);
  expect(JSON.stringify(sign.mock.calls)).not.toContain(secret);
});
it('records only allowlisted resolved GraphQL metadata and refuses outcome audit failure', async () => {
  proxy.mockImplementation(async (_authority, _request, target, requested) => {
    await requested({ ...target, repo: 'o/r', requestHash: 'a'.repeat(64) });
    insert.mockRejectedValueOnce(new Error('storage unavailable'));
    return new Response(null);
  });
  const response = await githubApiRoute(new Request('https://kernel.test/github/proxy/graphql', { method: 'POST' }));
  expect(response.status).toBe(403);
  expect(sign.mock.calls[1][0].payload).toMatchObject({ repo: 'o/r', requestHash: 'a'.repeat(64) });
  expect(proxy).toHaveBeenCalledTimes(1);
});
