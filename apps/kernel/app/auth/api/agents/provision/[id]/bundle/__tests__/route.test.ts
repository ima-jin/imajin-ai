/**
 * Tests for GET /auth/api/agents/provision/[id]/bundle (#1933) — the
 * local-placement-only full file bundle download.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';

const { requireAuthMock, getProvisionMock, renderEnvelopeForRowMock } = vi.hoisted(() => ({
  requireAuthMock: vi.fn(),
  getProvisionMock: vi.fn(),
  renderEnvelopeForRowMock: vi.fn(),
}));
const { addBundleMock } = vi.hoisted(() => ({ addBundleMock: vi.fn() }));
vi.mock('@/src/lib/auth/passthrough-bundle', () => ({ addPassthroughBundle: addBundleMock }));
const { prepareWakeMock } = vi.hoisted(() => ({ prepareWakeMock: vi.fn() }));
vi.mock('@/src/lib/auth/provision-wake-hook', () => ({
  needsProvisionWakeHook: (row: { harness: string }) => row.harness === 'openclaw',
  prepareProvisionWakeHook: prepareWakeMock,
}));

vi.mock('@imajin/auth', () => ({
  requireAuth: requireAuthMock,
  authErrorResponse: (authError: { error: string; status: number }) =>
    new Response(JSON.stringify({ error: authError.error }), { status: authError.status }),
}));

const { ProvisionErrorMock } = vi.hoisted(() => {
  class ProvisionErrorMock extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }
  return { ProvisionErrorMock };
});
vi.mock('@/src/lib/auth/agent-provisioner', () => ({
  getProvision: getProvisionMock,
  renderEnvelopeForRow: renderEnvelopeForRowMock,
  ProvisionError: ProvisionErrorMock,
}));

import { GET, POST } from '../route';

const OWNER = 'did:imajin:ryan';
const ENDPOINT = 'http://localhost:3000/auth/api/agents/provision/prov_1/bundle';

type RouteRequest = Parameters<typeof GET>[0];

function makeRequest(): RouteRequest {
  return new Request(ENDPOINT) as unknown as RouteRequest;
}

function ctx(id = 'prov_1') {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  addBundleMock.mockImplementation(async rendered => rendered);
});

describe('POST bundle wake preparation', () => {
  it.each([OWNER, 'did:imajin:org'])('prepares only for the verified effective owner %s', async servingDid => {
      requireAuthMock.mockResolvedValue({ identity: { id: OWNER, ...(servingDid === OWNER ? {}
        : { actingAs: servingDid, actingAsRole: 'admin' }) } });
      getProvisionMock.mockResolvedValue({ servingDid, placement: 'local', harness: 'openclaw', agentDid: 'did:imajin:staff' });
      prepareWakeMock.mockResolvedValueOnce({ grantId: 'vdg_fake_ref' });
      const response = await POST(makeRequest(), ctx());
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ grantId: 'vdg_fake_ref', status: 'sealed' });
      expect(prepareWakeMock).toHaveBeenCalledWith('prov_1', servingDid);
  });
  it.each([
    { id: OWNER, actingFor: OWNER },
    { id: OWNER, actingAs: 'did:imajin:org', actingAsRole: 'member' },
    { id: OWNER, subtype: 'agent' },
  ])('refuses delegated or non-admin grant management %#', async identity => {
    requireAuthMock.mockResolvedValue({ identity });
    expect((await POST(makeRequest(), ctx())).status).toBe(403);
    expect(prepareWakeMock).not.toHaveBeenCalled();
  });
  it.each([
    [null, 404],
    [{ servingDid: 'did:imajin:other' }, 403],
    [{ servingDid: OWNER, status: 'revoked' }, 403],
    [{ servingDid: OWNER, harness: 'nanoclaw', agentDid: 'did:imajin:staff' }, 400],
    [{ servingDid: OWNER, harness: 'openclaw', placement: 'local' }, 400],
  ])('refuses missing, revoked, foreign or unsupported provisions %#', async (row, status) => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    getProvisionMock.mockResolvedValue(row);
    expect((await POST(makeRequest(), ctx())).status).toBe(status);
    expect(prepareWakeMock).not.toHaveBeenCalled();
  });
  it('propagates unauthenticated requests and redacts vault failure details', async () => {
    requireAuthMock.mockResolvedValueOnce({ error: 'Unauthorized', status: 401 });
    expect((await POST(makeRequest(), ctx())).status).toBe(401);
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    getProvisionMock.mockResolvedValue({ servingDid: OWNER, placement: 'local', harness: 'openclaw', agentDid: 'did:imajin:staff' });
    prepareWakeMock.mockRejectedValueOnce(new Error('vault private failure detail'));
    const response = await POST(makeRequest(), ctx());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Unable to prepare sealed wake hook' });
  });
});

describe('GET /auth/api/agents/provision/[id]/bundle', () => {
  it('serves the bundle through curl (local HTTP adapter, mocked owner auth and release)', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    getProvisionMock.mockResolvedValue({ servingDid: OWNER, placement: 'local', harness: 'openclaw' });
    renderEnvelopeForRowMock.mockReturnValue({ harness: 'openclaw', files: [], manualSteps: [] });
    addBundleMock.mockResolvedValueOnce({
      harness: 'openclaw', files: [{ relativePath: 'passthrough/release.json', content: '{"sha":"approved-fixture"}' }], manualSteps: [],
    });
    const server = createServer(async (_request, response) => {
      const result = await GET(makeRequest(), ctx());
      response.writeHead(result.status, { 'Content-Type': 'application/json' });
      response.end(await result.text());
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture listener');
      const { stdout } = await promisify(execFile)('curl', [
        '--silent', '--show-error', '--fail', '--max-time', '10',
        `http://127.0.0.1:${address.port}/auth/api/agents/provision/prov_1/bundle`,
      ], { encoding: 'utf8' });
      expect(JSON.parse(stdout)).toMatchObject({
        harness: 'openclaw', files: [{ relativePath: 'passthrough/release.json' }],
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it('refuses revoked provisions', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    getProvisionMock.mockResolvedValue({ servingDid: OWNER, placement: 'local', status: 'revoked' });
    expect((await GET(makeRequest(), ctx())).status).toBe(403);
    expect(addBundleMock).not.toHaveBeenCalled();
  });

  it('adds passthrough files for an organization-owned local OpenClaw provision', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER, actingAs: 'did:imajin:org' } });
    getProvisionMock.mockResolvedValue({ servingDid: 'did:imajin:org', placement: 'local', harness: 'openclaw' });
    renderEnvelopeForRowMock.mockReturnValue({ harness: 'openclaw', files: [], manualSteps: [] });
    addBundleMock.mockResolvedValueOnce({ harness: 'openclaw', files: [{ relativePath: 'passthrough/install.mjs', content: 'installer' }], manualSteps: [] });
    const response = await GET(makeRequest(), ctx());
    expect(response.status).toBe(200);
    expect((await response.json()).files[0].relativePath).toBe('passthrough/install.mjs');
    expect(addBundleMock).toHaveBeenCalledOnce();
  });
  it('propagates an unauthenticated caller', async () => {
    requireAuthMock.mockResolvedValue({ error: 'Not authenticated', status: 401 });

    const res = await GET(makeRequest(), ctx());
    expect(res.status).toBe(401);
    expect(getProvisionMock).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown provision', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    getProvisionMock.mockResolvedValue(null);

    const res = await GET(makeRequest(), ctx());
    expect(res.status).toBe(404);
  });

  it('returns 403 when the caller is not the owning serving DID', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: 'did:imajin:stranger' } });
    getProvisionMock.mockResolvedValue({ id: 'prov_1', servingDid: OWNER, placement: 'local' });

    const res = await GET(makeRequest(), ctx());
    expect(res.status).toBe(403);
    expect(renderEnvelopeForRowMock).not.toHaveBeenCalled();
  });

  it('allows the owning org to download its configured pinned hosted staff bundle', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER, actingAs: 'did:imajin:org' } });
    getProvisionMock.mockResolvedValue({ servingDid: 'did:imajin:org', placement: 'hosted',
      harness: 'openclaw', model: { workspace: { source: { commit: 'a'.repeat(40) } } } });
    renderEnvelopeForRowMock.mockResolvedValue({ harness: 'openclaw', files: [], manualSteps: [] });
    expect((await GET(makeRequest(), ctx())).status).toBe(200);
  });

  it('does not download a personal bundle while acting as another organization', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER, actingAs: 'did:imajin:other-org' } });
    getProvisionMock.mockResolvedValue({ servingDid: OWNER, placement: 'local' });
    expect((await GET(makeRequest(), ctx())).status).toBe(403);
    expect(renderEnvelopeForRowMock).not.toHaveBeenCalled();
  });

  it('returns 400 for a hosted-placement provision', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    getProvisionMock.mockResolvedValue({ id: 'prov_1', servingDid: OWNER, placement: 'hosted' });

    const res = await GET(makeRequest(), ctx());
    expect(res.status).toBe(400);
    expect(renderEnvelopeForRowMock).not.toHaveBeenCalled();
  });

  it('returns the full rendered bundle for a local-placement provision owned by the caller', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    getProvisionMock.mockResolvedValue({ id: 'prov_1', servingDid: OWNER, placement: 'local' });
    renderEnvelopeForRowMock.mockReturnValue({
      harness: 'nanoclaw',
      files: [{ relativePath: 'envelope/SOUL.md', content: 'hello' }],
      manualSteps: ['Copy the channel adapter'],
    });

    const res = await GET(makeRequest(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      harness: 'nanoclaw',
      files: [{ relativePath: 'envelope/SOUL.md', content: 'hello' }],
      manualSteps: ['Copy the channel adapter'],
    });
  });

  it('surfaces a lib-level ProvisionError with its own status code', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    getProvisionMock.mockResolvedValue({ id: 'prov_1', servingDid: OWNER, placement: 'local', harness: 'openclaw' });
    renderEnvelopeForRowMock.mockImplementation(() => {
      throw new ProvisionErrorMock("harness 'openclaw' is not yet implemented", 501);
    });

    const res = await GET(makeRequest(), ctx());
    expect(res.status).toBe(501);
  });

  it('returns 500 for an unexpected error', async () => {
    requireAuthMock.mockResolvedValue({ identity: { id: OWNER } });
    getProvisionMock.mockRejectedValue(new Error('db exploded'));

    const res = await GET(makeRequest(), ctx());
    expect(res.status).toBe(500);
  });
});
