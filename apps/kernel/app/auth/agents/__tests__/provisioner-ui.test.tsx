// @vitest-environment jsdom
/**
 * Envelope provisioner UI additions on the Agent View pane (#1933):
 * provision badges, the "Provision agent" wizard, per-agent envelope/grant
 * detail, revoke, Open-in-chat, and local-bundle download. Mirrors
 * `page.test.tsx`'s fixture/fetch-mocking conventions for the pre-existing
 * grants view.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('@imajin/config', async original => ({
  ...await original<typeof import('@imajin/config')>(),
  buildPublicUrlAbsolute: () => 'https://kernel.test',
}));

import AgentsPage from '../page';

const OWNER = 'did:imajin:ryan';
const AGENT_DID = 'did:imajin:travel-agent';

interface ProvisionFixture {
  id: string;
  servingDid: string;
  agentDid: string | null;
  handle: string;
  displayName: string | null;
  harness: 'nanoclaw' | 'openclaw';
  placement: 'hosted' | 'local';
  model: { provider: string; via: string };
  scopes: string[];
  status: string;
  steps: { step: string; status: 'ok' | 'error'; at: string; error?: string }[];
  envelopeManifest: { files: { relativePath: string }[]; manualSteps: string[] } | null;
  grantId: string | null;
  createdAt: string;
  revokedAt: string | null;
}

function provision(overrides: Partial<ProvisionFixture> = {}): ProvisionFixture {
  return {
    id: 'prov_1',
    servingDid: OWNER,
    agentDid: AGENT_DID,
    handle: 'travel-agent-abc123',
    displayName: 'Travel Agent',
    harness: 'nanoclaw',
    placement: 'hosted',
    model: { provider: 'anthropic:claude', via: 'kernel-passthrough' },
    scopes: ['messages:write'],
    status: 'awaiting_boot',
    steps: [{ step: 'mint_identity', status: 'ok', at: '2026-08-01T00:00:00.000Z' }],
    envelopeManifest: { files: [{ relativePath: 'envelope/SOUL.md' }], manualSteps: ['Copy the channel adapter'] },
    grantId: 'grant_1',
    createdAt: '2026-08-01T00:00:00.000Z',
    revokedAt: null,
    ...overrides,
  };
}

interface AgentFixture {
  did: string;
  handle: string | null;
  displayName: string | null;
  name: string | null;
  createdAt: string | null;
  tier: string;
  status: 'online' | 'offline';
  role: string;
  isExternal: boolean;
  externalDid: string | null;
  grants: unknown[];
  hasLegacyMembership: boolean;
}

function agent(overrides: Partial<AgentFixture> = {}): AgentFixture {
  return {
    did: AGENT_DID,
    handle: 'travel-agent',
    displayName: 'Travel Agent',
    name: 'Travel Agent',
    createdAt: '2026-08-01T00:00:00.000Z',
    tier: 'preliminary',
    status: 'offline',
    role: 'owner',
    isExternal: false,
    externalDid: null,
    grants: [],
    hasLegacyMembership: false,
    ...overrides,
  };
}

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

function installFetch(agents: AgentFixture[], provisions: ProvisionFixture[], overrides: Partial<Record<string, FetchImpl>> = {}) {
  const spy = vi.fn(async (rawUrl: string, init?: RequestInit) => {
    const url = String(rawUrl);
    if (url === '/auth/api/agents/mine') return Response.json({ employeeDid: OWNER, agents: [] });
    const method = init?.method ?? 'GET';
    for (const [suffix, impl] of Object.entries(overrides)) {
      if (url.includes(suffix) && impl) return impl(url, init);
    }
    if (url.endsWith('/auth/api/agents') && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({
        agents, delegator: { did: OWNER, name: 'Ryan', handle: 'ryan', isOrganization: false, actorDid: OWNER },
      }) } as unknown as Response;
    }
    if (url.endsWith('/auth/api/session')) {
      return { ok: true, status: 200, json: async () => ({ did: OWNER, handle: 'ryan' }) } as unknown as Response;
    }
    if (url.endsWith('/auth/api/knock/pending')) {
      return { ok: true, status: 200, json: async () => ({ knocks: [] }) } as unknown as Response;
    }
    if (url.endsWith('/auth/api/agents/provision') && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ provisions }) } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

async function renderAgentsPage(agents: AgentFixture[], provisions: ProvisionFixture[] = [], overrides?: Parameters<typeof installFetch>[2]) {
  const spy = installFetch(agents, provisions, overrides);
  render(<AgentsPage />);
  await waitFor(() => expect(screen.queryByText('Loading agents…')).toBeNull());
  return spy;
}

beforeEach(() => {
  // jsdom does not implement native dialog methods or top-layer behavior.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); }),
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); }),
  });
  // jsdom does not implement createObjectURL/revokeObjectURL — stub them for the bundle-download path.
  if (!('createObjectURL' in URL)) {
    Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(), writable: true, configurable: true });
  }
  if (!('revokeObjectURL' in URL)) {
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), writable: true, configurable: true });
  }
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('provision badges on the agent card', () => {
  it('renders harness, placement, and status for a provisioned agent', async () => {
    await renderAgentsPage([agent()], [provision()]);

    expect(screen.getByText(/nanoclaw · hosted · awaiting boot/)).toBeDefined();
  });

  it('renders no provision badge for an agent without a provision record', async () => {
    await renderAgentsPage([agent()], []);

    expect(screen.queryByText(/awaiting boot/)).toBeNull();
  });
});

describe('per-agent provision detail panel', () => {
  it('shows envelope manifest files and manual steps once expanded', async () => {
    await renderAgentsPage([agent()], [provision()]);

    fireEvent.click(screen.getByRole('button', { name: 'Show detail' }));

    expect(screen.getByText('envelope/SOUL.md')).toBeDefined();
    expect(screen.getByText('Copy the channel adapter')).toBeDefined();
    expect(screen.getByText(/mint_identity/)).toBeDefined();
  });

  it('surfaces the failed step error inline for a failed provision', async () => {
    await renderAgentsPage([agent()], [
      provision({
        status: 'failed',
        steps: [
          { step: 'mint_identity', status: 'ok', at: '2026-08-01T00:00:00.000Z' },
          { step: 'issue_grants', status: 'error', at: '2026-08-01T00:01:00.000Z', error: 'Unknown capabilities: bogus' },
        ],
      }),
    ]);

    expect(screen.getByText(/issue_grants: Unknown capabilities: bogus/)).toBeDefined();
  });

  it('links Open in chat to /chat/start?did=<agentDid>', async () => {
    await renderAgentsPage([agent()], [provision()]);

    const link = screen.getByRole('link', { name: 'Open in chat' }) as HTMLAnchorElement;
    expect(link.href).toContain('/start?did=' + encodeURIComponent(AGENT_DID));
  });

  it('only shows a Download bundle button for local placements', async () => {
    await renderAgentsPage([agent()], [provision({ placement: 'local', status: 'envelope_rendered' })]);
    expect(screen.getByRole('button', { name: 'Download bundle' })).toBeDefined();
  });

  it('does not show a Download bundle button for hosted placements', async () => {
    await renderAgentsPage([agent()], [provision({ placement: 'hosted' })]);
    expect(screen.queryByRole('button', { name: 'Download bundle' })).toBeNull();
  });

  it('offers a Retrace action that pre-fills and runs the Retrace pane (#1962)', async () => {
    await renderAgentsPage([agent()], [provision()], {
      '/auth/api/retrace': async () =>
        ({ ok: true, status: 200, json: async () => ({ hops: [], terminal: { reached: true, ref: null, reason: 'origin' }, truncated: false }) } as unknown as Response),
    });

    fireEvent.click(screen.getByTitle(/Walk this provision's record backwards/));

    await waitFor(() => expect((screen.getByLabelText('Artifact id to retrace') as HTMLInputElement).value).toBe('prov_1'));
    await waitFor(() => expect(screen.getByText(/Reached the origin of this chain/)).toBeDefined());
  });

  it('hides Revoke/Open-in-chat/Download-bundle controls once the provision is revoked', async () => {
    await renderAgentsPage([agent()], [provision({ status: 'revoked', revokedAt: '2026-08-02T00:00:00.000Z', placement: 'local' })]);

    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open in chat' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download bundle' })).toBeNull();
  });
});

describe('revoking a provision', () => {
  it('calls DELETE /auth/api/agents/provision/:id and refreshes', async () => {
    const spy = await renderAgentsPage([agent()], [provision()], {
      '/auth/api/agents/provision/prov_1': async (_url, init) => {
        if (init?.method === 'DELETE') return { ok: true, status: 200, json: async () => ({ revoked: true }) } as unknown as Response;
        return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        expect.stringContaining('/auth/api/agents/provision/prov_1'),
        expect.objectContaining({ method: 'DELETE' }),
      ),
    );
    expect(await screen.findByText('Provision revoked.')).toBeDefined();
  });

  it('shows the server error message when revoke fails', async () => {
    await renderAgentsPage([agent()], [provision()], {
      '/auth/api/agents/provision/prov_1': async (_url, init) => {
        if (init?.method === 'DELETE') {
          return { ok: false, status: 403, json: async () => ({ error: 'Only the owning DID may revoke this provision' }) } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));

    expect(await screen.findByText('Only the owning DID may revoke this provision')).toBeDefined();
  });

  it('shows a network error message when the revoke fetch throws', async () => {
    await renderAgentsPage([agent()], [provision()], {
      '/auth/api/agents/provision/prov_1': async (_url, init) => {
        if (init?.method === 'DELETE') throw new Error('network down');
        return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));

    expect(await screen.findByText('Network error. Please try again.')).toBeDefined();
  });
});

describe('downloading a local-placement bundle', () => {
  it('fetches the bundle and triggers a blob download', async () => {
    const spy = await renderAgentsPage([agent()], [provision({ placement: 'local', status: 'envelope_rendered' })], {
      '/bundle': async () => ({
        ok: true,
        status: 200,
        json: async () => ({ harness: 'nanoclaw', files: [{ relativePath: 'envelope/SOUL.md', content: 'hi' }], manualSteps: [] }),
      } as unknown as Response),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Download bundle' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('/auth/api/agents/provision/prov_1/bundle'), expect.anything()),
    );
    expect(URL.createObjectURL).toHaveBeenCalled();
  });

  it('shows an error message when the bundle request fails', async () => {
    await renderAgentsPage([agent()], [provision({ placement: 'local', status: 'envelope_rendered' })], {
      '/bundle': async () => ({ ok: false, status: 400, json: async () => ({ error: "Only placement: 'local' provisions have a downloadable bundle" }) } as unknown as Response),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Download bundle' }));

    expect(await screen.findByText(/downloadable bundle/)).toBeDefined();
  });

  it('shows a network error message when the bundle fetch throws', async () => {
    await renderAgentsPage([agent()], [provision({ placement: 'local', status: 'envelope_rendered' })], {
      '/bundle': async () => {
        throw new Error('network down');
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Download bundle' }));

    expect(await screen.findByText('Network error. Please try again.')).toBeDefined();
  });
});

describe('Provision agent wizard', () => {
  it('explains both entry points before either is opened', async () => {
    await renderAgentsPage([], []);
    expect(screen.getByText('Identity, selected grants and a runtime bundle; Local includes a one-time keypair.')).toBeDefined();
    expect(screen.getByText('Bare identity and a one-time keypair, without a bundle or delegation grants. Personal identities only.')).toBeDefined();
  });

  it.each([
    [false, 'envelope_rendered'],
    [true, 'envelope_rendered'],
    [false, 'failed'],
  ] as const)('blocks local wizard completion until key download and acknowledgment (org=%s, status=%s)', async (org, status) => {
    const owner = { did: org ? 'did:imajin:artifact' : OWNER, name: org ? 'Artifact' : 'Ryan',
      handle: org ? 'artifact' : 'ryan', isOrganization: org, actorDid: OWNER };
    const row = provision({ placement: 'local', servingDid: owner.did, handle: `${owner.handle}-jin`, status });
    const keypair = { privateKey: crypto.randomUUID(), publicKey: crypto.randomUUID() };
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const spy = await renderAgentsPage([], [], {
      '/auth/api/agents': async (url, init) => {
        if (url.endsWith('/bundle')) return Response.json({ files: [], manualSteps: [] });
        if (url.endsWith('/provision')) return Response.json(init?.method === 'POST' ? { provision: row, keypair } : { provisions: [row] });
        return Response.json({ agents: [], delegator: owner });
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Local Jin' } });
    fireEvent.click(screen.getByRole('button', { name: 'Local (download bundle)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));
    const dialog = await screen.findByRole('dialog', { name: "Save your agent's keys" });
    expect(HTMLDialogElement.prototype.showModal).toHaveBeenCalled();
    expect(within(dialog).getByText(`Owned by @${owner.handle}`)).toBeDefined();
    expect(within(dialog).getByText(/they won't be shown again/)).toBeDefined();
    expect(within(dialog).getByText(`.agent-${row.handle}.json`)).toBeDefined();
    // The wizard must not close or trigger loadData while it holds the only copy.
    expect(screen.getByText('Provision new agent')).toBeDefined();
    const reads = () => spy.mock.calls.filter(([url, init]) => url === '/auth/api/agents' && !init?.method).length;
    expect(reads()).toBe(1);
    const finish = within(dialog).getByRole('button', { name: 'Finish provisioning' });
    const acknowledgment = within(dialog).getByRole('checkbox');
    expect(finish).toHaveProperty('disabled', true);
    expect(acknowledgment).toHaveProperty('disabled', true);
    fireEvent.click(finish);
    const cancel = new Event('cancel', { cancelable: true });
    fireEvent(dialog, cancel);
    expect(cancel.defaultPrevented).toBe(true);
    fireEvent.click(dialog);
    expect(dialog).toHaveProperty('open', true);
    expect(screen.queryByText(keypair.privateKey)).toBeNull();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Download Keypair JSON' }));
    expect(finish).toHaveProperty('disabled', true);
    fireEvent.click(acknowledgment);
    expect(finish).toHaveProperty('disabled', false);
    fireEvent.click(acknowledgment);
    expect(finish).toHaveProperty('disabled', true);
    fireEvent.click(acknowledgment);
    expect(click.mock.instances[0]).toHaveProperty('download', `.agent-${row.handle}.json`);
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
    const content = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob);
    });
    expect(JSON.parse(content)).toEqual({ did: AGENT_DID, handle: row.handle, ...keypair });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
    expect(storage).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledWith('/auth/api/agents/provision', expect.objectContaining({
      method: 'POST', body: expect.stringContaining(`"servingDid":"${owner.did}"`),
    }));
    fireEvent.click(finish);
    await waitFor(() => expect(screen.queryByText('Loading agents…')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Provision new agent')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download Keypair JSON' })).toBeNull();
    expect(reads()).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: 'Download bundle' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(
      '/auth/api/agents/provision/prov_1/bundle', expect.anything(),
    ));
    cleanup();
    render(<AgentsPage />);
    await waitFor(() => expect(screen.queryByText('Loading agents…')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Download Keypair JSON' })).toBeNull();
  });

  it('retains the direct Create keypair download and clears it on Done', async () => {
    const keypair = { privateKey: crypto.randomUUID(), publicKey: crypto.randomUUID() };
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    await renderAgentsPage([], [], {
      '/auth/api/agents': async (_url, init) => Response.json(init?.method === 'POST'
        ? { did: AGENT_DID, handle: 'ryan-jin', displayName: 'Jin', keypair }
        : { agents: [], delegator: { did: OWNER, handle: 'ryan', name: 'Ryan', actorDid: OWNER, isOrganization: false } }),
    });
    fireEvent.click(screen.getByRole('button', { name: '+ Create Agent' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Agent' }));
    await screen.findByText('Agent created!');
    expect(screen.queryByRole('dialog')).toBeNull();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Download Keypair JSON' }));
    expect(click.mock.instances[0]).toHaveProperty('download', '.agent-ryan-jin.json');
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
    const content = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob);
    });
    expect(JSON.parse(content)).toEqual({ did: AGENT_DID, handle: 'ryan-jin', ...keypair });
    expect(storage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('button', { name: 'Download Keypair JSON' })).toBeNull();
  });

  it.each(['hosted', 'local'] as const)('does not invent a key download for a keyless %s response or stored row', async placement => {
    await renderAgentsPage([agent()], [provision({ placement })], {
      '/auth/api/agents/provision': async (_url, init) => Response.json(init?.method === 'POST'
        ? { provision: provision({ placement }) } : { provisions: [provision({ placement })] }),
    });
    expect(screen.queryByRole('button', { name: 'Download Keypair JSON' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Keyless response' } });
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));
    await screen.findByText('Agent provisioned.');
    expect(screen.queryByRole('button', { name: 'Download Keypair JSON' })).toBeNull();
  });

  it.each(['ryan-jin', 'ryan-artifact-jin', 'ryan-jin-ryan-jin'])('uses an editable complete handle independently of the display name: %s', async handle => {
    const spy = await renderAgentsPage([], [], {
      '/auth/api/agents/provision': async (_url, init) => Response.json(init?.method === 'POST'
        ? { error: 'handle taken, add a suffix' } : { provisions: [] }, { status: init?.method === 'POST' ? 409 : 200 }),
    });
    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    const input = screen.getByLabelText('Handle');
    expect(input).toHaveProperty('value', 'ryan-jin');
    expect(screen.getByText('Owned by @ryan — Ryan')).toBeDefined();
    expect((input as HTMLInputElement).required).toBe(false);
    fireEvent.change(input, { target: { value: handle } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Free text, not a slug!' } });
    const expected = handle;
    expect(screen.getByText(`Handle: @${expected}`)).toBeDefined();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'A different display name' } });
    expect(screen.getByText(`Handle: @${expected}`)).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));
    expect(await screen.findByText('handle taken, add a suffix')).toBeDefined();
    expect(spy).toHaveBeenCalledWith('/auth/api/agents/provision', expect.objectContaining({
      method: 'POST', body: expect.stringContaining(`"handle":"${expected}"`),
    }));
    expect(screen.getByText('Provision new agent')).toBeDefined();
  });

  it('blocks provision when the validated owner is unavailable instead of using the personal session', async () => {
    const spy = await renderAgentsPage([], [], {
      '/auth/api/agents': async () => Response.json({ agents: [], delegator: null }),
    });
    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agent' } });
    fireEvent.change(screen.getByLabelText('Handle'), { target: { value: 'arbitrary' } });
    expect(screen.getByRole('button', { name: 'Provision' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));
    expect(spy).not.toHaveBeenCalledWith('/auth/api/agents/provision', expect.objectContaining({ method: 'POST' }));
  });

  it.each(['', 'ryan-jin-x', 'x'.repeat(65)])('disables provisioning for invalid complete handle %s', async handle => {
    await renderAgentsPage([], []);
    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agent' } });
    fireEvent.change(screen.getByLabelText('Handle'), { target: { value: handle } });
    expect(screen.getByRole('button', { name: 'Provision' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('alert').textContent).toBe(handle ? (handle.length > 64 ? 'Handle must be 3-64 characters' : 'Agent handle must end with -jin') : 'handle is required');
  });

  it('submits an org-selected custom handle using the org DID rather than the session DID', async () => {
    const spy = await renderAgentsPage([], [], {
      '/auth/api/agents': async (url, init) => {
        if (url.endsWith('/auth/api/agents/provision')) return { ok: true, json: async () => init?.method === 'POST' ? { provision: provision() } : { provisions: [] } } as Response;
        return { ok: true, json: async () => ({ agents: [], delegator: { did: 'did:imajin:artifact', name: 'Artifact', handle: 'artifact', isOrganization: true, actorDid: OWNER } }) } as Response;
      },
    });
    expect(screen.getByRole('region', { name: 'Adopt orphaned agent' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Artifact Jin' } });
    expect(screen.getByText('Handle: @artifact-jin')).toBeDefined();
    expect((screen.getByLabelText('Handle') as HTMLInputElement).value).toBe('artifact-jin');
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('/auth/api/agents/provision', expect.objectContaining({
      method: 'POST', body: expect.stringContaining('"servingDid":"did:imajin:artifact"'),
    })));
    const call = spy.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(call![1]!.body as string).handle).toBe('artifact-jin');
  });

  it('hides org adoption in personal context', async () => {
    await renderAgentsPage([], []);
    expect(screen.queryByRole('region', { name: 'Adopt orphaned agent' })).toBeNull();
  });
  it('opens and closes via the header button and Cancel', async () => {
    await renderAgentsPage([], []);

    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    expect(screen.getByText('Provision new agent')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Provision new agent')).toBeNull();
  });

  it('disables Provision until a name is entered', async () => {
    await renderAgentsPage([], []);
    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));

    expect(screen.getByRole('button', { name: 'Provision' })).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Travel Agent' } });
    expect(screen.getByRole('button', { name: 'Provision' })).toHaveProperty('disabled', false);
  });

  it('allows selecting the OpenClaw harness (imajin-ai#2186) and submits it to POST /auth/api/agents/provision', async () => {
    const spy = await renderAgentsPage([], [], {
      '/auth/api/agents/provision': async (url, init) => {
        if (init?.method === 'POST') {
          return { ok: true, status: 201, json: async () => ({ provision: provision({ harness: 'openclaw', status: 'awaiting_boot' }) }) } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({ provisions: [] }) } as unknown as Response;
      },
    });

    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'OpenClaw Agent' } });
    fireEvent.click(screen.getByRole('button', { name: 'OpenClaw' }));
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        expect.stringContaining('/auth/api/agents/provision'),
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"harness":"openclaw"'),
        }),
      ),
    );
    expect(await screen.findByText('Agent provisioned.')).toBeDefined();
  });

  it('submits the wizard selections to POST /auth/api/agents/provision', async () => {
    const spy = await renderAgentsPage([], [], {
      '/auth/api/agents/provision': async (url, init) => {
        if (init?.method === 'POST') {
          return { ok: true, status: 201, json: async () => ({ provision: provision({ status: 'awaiting_boot' }) }) } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({ provisions: [] }) } as unknown as Response;
      },
    });

    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Travel Agent' } });
    fireEvent.click(screen.getByRole('button', { name: 'Local (download bundle)' }));
    fireEvent.click(screen.getByRole('button', { name: 'messages:write' }));
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        expect.stringContaining('/auth/api/agents/provision'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            servingDid: OWNER,
            name: 'Travel Agent',
            handle: 'ryan-jin',
            harness: 'nanoclaw',
            placement: 'local',
            scopes: ['messages:write'],
            model: { provider: 'anthropic:claude' },
          }),
        }),
      ),
    );
    expect(await screen.findByText('Agent provisioned.')).toBeDefined();
  });

  it('shows a failure status message when the created provision itself failed', async () => {
    await renderAgentsPage([], [], {
      '/auth/api/agents/provision': async (_url, init) => {
        if (init?.method === 'POST') {
          return { ok: true, status: 201, json: async () => ({ provision: provision({ status: 'failed' }) }) } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({ provisions: [] }) } as unknown as Response;
      },
    });

    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Travel Agent' } });
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));

    expect(await screen.findByText('Provisioning failed — see step detail below.')).toBeDefined();
  });

  it('surfaces a server-side validation error from the provision endpoint', async () => {
    await renderAgentsPage([], [], {
      '/auth/api/agents/provision': async (_url, init) => {
        if (init?.method === 'POST') {
          return { ok: false, status: 400, json: async () => ({ error: 'Unknown grant capabilities requested: bogus:scope' }) } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({ provisions: [] }) } as unknown as Response;
      },
    });

    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Travel Agent' } });
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));

    expect(await screen.findByText('Unknown grant capabilities requested: bogus:scope')).toBeDefined();
  });

  it('shows a network error message when the provision-create fetch throws', async () => {
    await renderAgentsPage([], [], {
      '/auth/api/agents/provision': async (_url, init) => {
        if (init?.method === 'POST') throw new Error('network down');
        return { ok: true, status: 200, json: async () => ({ provisions: [] }) } as unknown as Response;
      },
    });

    fireEvent.click(screen.getByRole('button', { name: '+ Provision Agent' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Travel Agent' } });
    fireEvent.click(screen.getByRole('button', { name: 'Provision' }));

    expect(await screen.findByText('Network error. Please try again.')).toBeDefined();
  });
});
