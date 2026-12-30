import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Storage, signature verification and signing are boundary doubles; the authority,
// grant selection, connector custody lookup, audit and HTTP transports are real.
const mocks = vi.hoisted(() => ({
  verify: vi.fn(), session: vi.fn(), introspect: vi.fn(), select: vi.fn(),
  load: vi.fn(), sign: vi.fn(), insert: vi.fn(),
}));
vi.mock('@imajin/auth', () => ({
  requireAuth: mocks.session,
  resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('@/src/lib/auth/jwt', () => ({
  verifyAppToken: mocks.verify, APP_TOKEN_DEFAULT_AUDIENCE: 'imajin:apps',
}));
vi.mock('@/src/lib/auth/grants', () => ({ introspectGrant: mocks.introspect }));
vi.mock('@/src/lib/mcp/agent-binding', () => ({ mcpOAuthContext: vi.fn() }));
vi.mock('@/src/lib/mcp/oauth-config', () => ({ getMcpResource: () => 'https://kernel.test/mcp' }));
vi.mock('../agent-layers', () => ({ githubAgentLayers: async () => null }));
vi.mock('@/src/lib/vault', () => ({ loadAndUnseal: mocks.load, sealAndStoreV2: vi.fn() }));
vi.mock('@/src/lib/auth/emit-mechanical-attestation', () => ({ prepareMechanicalAttestation: mocks.sign }));
vi.mock('@/src/lib/kernel/connector-oauth', () => ({
  createConnectorOAuth: () => ({}),
  ConnectorCredentialPendingError: class extends Error {},
}));
vi.mock('../installation', () => ({ connectionInstallationToken: vi.fn() }));
vi.mock('../allowlist', () => ({}));
vi.mock('@imajin/bus', () => ({ publish: vi.fn() }));
vi.mock('@/src/lib/notify/operator-approvals', () => ({ computeApprovalContentHash: vi.fn() }));
vi.mock('@/src/lib/notify/operator-approvals-service', () => ({
  recordApprovalRequested: vi.fn(), markApplied: vi.fn(),
}));
vi.mock('../approvals-execution', () => ({
  GITHUB_SOURCE: 'github', GITHUB_APPEND_KIND: 'github:append', GITHUB_MUTATE_KIND: 'github:mutate',
}));
vi.mock('@/src/db', () => ({
  db: {
    select: () => ({ from: () => ({
      where: () => {
        const rows = Promise.resolve(mocks.select());
        return Object.assign(rows, { limit: () => rows });
      },
    }) }),
    insert: () => ({ values: mocks.insert }),
  },
  attestations: { id: 'id' }, identities: { id: 'id', suspendedAt: 'suspendedAt' },
  delegationGrants: { agentDid: 'agentDid', status: 'status', expiresAt: 'expiresAt' },
  githubActionProposals: {}, operatorApprovals: {},
}));

import { GET as gitRoute } from '@/app/github/git/[...path]/route';
import { POST as apiRoute } from '@/app/github/proxy/[...path]/route';
import { vaultField } from '../connector';

const ownerDid = 'did:imajin:owner';
const repo = 'ima-jin/imajin-ai';
const bindings = ['writer', 'reader'].map(label => ({
  actorDid: `did:imajin:agent-${label}`, ownerDid, grantId: `grant-${label}`, patLabel: label,
}));
const operations = [
  { name: 'push discovery', path: `/github/git/${repo}.git/info/refs?service=git-receive-pack`,
    method: 'GET', type: 'application/x-git-receive-pack-advertisement', route: gitRoute },
  { name: 'push pack', path: `/github/git/${repo}.git/git-receive-pack`,
    method: 'POST', type: 'application/x-git-receive-pack-request', route: gitRoute },
  { name: 'REST PR', path: `/github/proxy/repos/${repo}/pulls`,
    method: 'POST', type: 'application/json', route: apiRoute },
  { name: 'REST comment', path: `/github/proxy/repos/${repo}/issues/1/comments`,
    method: 'POST', type: 'application/json', route: apiRoute },
  { name: 'GraphQL enqueue', path: '/github/proxy/graphql',
    method: 'POST', type: 'application/json', route: apiRoute },
];
type Operation = typeof operations[number];

function request(operation: Operation) {
  return new Request(`https://kernel.test${operation.path}`, {
    method: operation.method,
    headers: { Authorization: 'Bearer synthetic-agent-proof', 'Content-Type': operation.type },
    ...(operation.method === 'POST' ? {
      body: operation.name === 'GraphQL enqueue' ? JSON.stringify({
        query: 'mutation($input: EnqueuePullRequestInput!) { enqueuePullRequest(input:$input) { clientMutationId } }',
        variables: { input: { pullRequestId: 'fixture-pr' } },
      }) : '0000',
    } : {}),
  });
}
function caller(index: number, authorized = true) {
  const binding = bindings[index];
  mocks.verify.mockResolvedValue({
    sub: binding.actorDid, azp: binding.actorDid, scope: 'github:write',
    aud: 'imajin:apps', attestationId: 'consent',
    githubGrant: { grantId: binding.grantId, ownerDid, audienceDid: `did:imajin:github-pat:${binding.patLabel}` },
  });
  mocks.select.mockReset()
    .mockReturnValueOnce([{
      type: 'app.authorized', issuerDid: binding.actorDid, subjectDid: binding.actorDid,
      payload: { scopes: ['github:write'] },
    }])
    .mockReturnValueOnce([{ subtype: 'agent' }])
    .mockReturnValue([{
      ...binding, audience: { type: 'dids', values: [`did:imajin:github-pat:${binding.patLabel}`] },
      connectionPins: { github: binding.patLabel },
    }]);
  mocks.introspect.mockResolvedValue({ authorized });
  return binding;
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.sign.mockImplementation(async value => ({ ...value, signature: 'fixture-kernel-signature' }));
});
afterEach(() => vi.unstubAllGlobals());

describe.each(operations)('$name through the real authority and connector', operation => {
  it('isolates two agent PATs, preserves GitHub decisions and signs credential-free intent/outcome', async () => {
    const tokens = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
    mocks.load.mockImplementation(async field => {
      const index = bindings.findIndex(binding => vaultField(ownerDid, binding.patLabel) === field);
      return index < 0 ? undefined : tokens[index];
    });
    const upstream = vi.fn().mockImplementation(async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get('authorization');
      const writer = auth === `Bearer ${tokens[0]}`
        || auth === `Basic ${Buffer.from(`x-access-token:${tokens[0]}`).toString('base64')}`;
      if (url.endsWith('/graphql')) {
        const body = JSON.parse(await new Response(init.body).text());
        if (body.query.includes('ProxyRepository')) {
          return Response.json({ data: { node: { repository: { nameWithOwner: repo } } } });
        }
      }
      if (!writer) return Response.json({ message: 'PAT refused by GitHub' }, { status: 403 });
      if (operation.path.startsWith('/github/git/')) {
        return new Response('0000', { headers: {
          'Content-Type': operation.type.replace('-request', '-result'),
        } });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', upstream);
    for (const index of [0, 1]) {
      const binding = caller(index);
      const response = await operation.route(request(operation));
      expect(response.status).toBe(index === 0 ? 200 : 403);
      const output = await response.text();
      expect(mocks.introspect).toHaveBeenLastCalledWith({
        agentDid: binding.actorDid, delegatorDid: ownerDid, grantId: binding.grantId,
        capability: 'github:write', targetDid: `did:imajin:github-pat:${binding.patLabel}`,
      });
      expect(mocks.load).toHaveBeenLastCalledWith(vaultField(ownerDid, binding.patLabel));
      expect(mocks.insert).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'github.write', signature: 'fixture-kernel-signature',
        payload: expect.objectContaining({
          ...binding, repo, phase: 'outcome', status: response.status,
          operation: expect.any(String), outcome: index === 0 ? 'succeeded' : 'refused',
        }),
      }));
      for (const token of tokens) {
        expect(output + JSON.stringify([...response.headers]) + JSON.stringify(mocks.insert.mock.calls))
          .not.toContain(token);
      }
    }
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(mocks.insert).toHaveBeenCalledTimes(4);
    expect(mocks.insert.mock.calls[0][0].payload.phase).toBe('requested');
    expect(mocks.insert.mock.calls[2][0].payload.phase).toBe('requested');
    expect(mocks.load.mock.invocationCallOrder[0]).toBeLessThan(upstream.mock.invocationCallOrder[0]);
  });

  it('refuses a missing grant and rechecks revocation on the next call before custody or GitHub', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    caller(0);
    mocks.select.mockReturnValue([]);
    expect((await operation.route(request(operation))).status).toBe(403);
    expect(mocks.introspect).not.toHaveBeenCalled();
    caller(0, false);
    expect((await operation.route(request(operation))).status).toBe(403);
    expect(mocks.introspect).toHaveBeenCalledTimes(1);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('stops the next call after a previously successful grant is revoked', async () => {
    caller(0);
    mocks.load.mockResolvedValue(randomBytes(32).toString('hex'));
    const upstream = vi.fn().mockImplementation(async () =>
      operation.path.startsWith('/github/git/')
        ? new Response('0000', { headers: { 'Content-Type': operation.type.replace('-request', '-result') } })
        : Response.json({ data: { node: { repository: { nameWithOwner: repo } } } }));
    vi.stubGlobal('fetch', upstream);
    const response = await operation.route(request(operation));
    expect(response.status).toBe(200);
    await response.text();
    const calls = upstream.mock.calls.length;
    caller(0, false);
    expect((await operation.route(request(operation))).status).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(calls);
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.insert).toHaveBeenCalledTimes(2);
  });
});
