// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getConnector } from '@/src/lib/kernel/connector-registry';
import { ActingConnectorDetail } from '../ActingConnectorDetail';

const state = vi.hoisted(() => ({ acting: null as string | null }));
vi.mock('@imajin/ui/server', () => ({ getActingAs: () => state.acting }));
vi.mock('../ConnectorDetail', () => ({
  ConnectorDetail: ({ entry, mode }: { entry: { id: string }; mode?: { orgDid: string; canManage: boolean } }) =>
    <p>{mode ? `Org ${mode.orgDid} ${entry.id} ${mode.canManage ? 'human' : 'read-only'}` : `Personal ${entry.id}`}</p>,
}));
vi.mock('../GithubInstallationConnection', () => ({
  GithubInstallationConnection: ({ orgDid, humanSession }: { orgDid: string; humanSession: boolean }) =>
    <p>GitHub installation {orgDid} {humanSession ? 'human' : 'read-only'}</p>,
}));
afterEach(() => { cleanup(); state.acting = null; vi.unstubAllGlobals(); });
const entry = getConnector('anthropic')!;

function transport(session: Record<string, unknown> = { scope: 'actor', subtype: 'human' }, status = 200, scope = 'business', groupStatus = 200) {
  const subtype = state.acting?.endsWith(':personal') ? 'human' : 'agent';
  const fetch = vi.fn(async (url: string) => {
    if (url === '/auth/api/session') return Response.json(session, { status });
    if (url.startsWith('/auth/api/identity/')) return Response.json({ did: state.acting, scope, subtype });
    if (url.startsWith('/auth/api/groups/')) return Response.json({
      groupDid: state.acting, scope, name: 'Artifact', viewerDid: 'did:imajin:human', viewerRole: 'admin',
      controllers: [{ controllerDid: 'did:imajin:human', scope: 'actor', subtype: 'human', role: 'admin', allowedServices: null }],
    }, { status: groupStatus });
    return Response.json({ connections: [], suspensions: [], events: [] });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('connector detail acting identity', () => {
  it.each(['agent', 'personal'])('hides org UI for an acting %s identity through the real shared gate', async kind => {
    state.acting = `did:imajin:${kind}`;
    const fetch = transport({ scope: 'actor', subtype: 'human' }, 200, 'actor');
    await act(async () => { render(<ActingConnectorDetail entry={entry} />); });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('region', { name: 'Org service keys' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetch.mock.calls.some(([url]) => url.includes('/groups/') || url.includes('/org-held'))).toBe(false);
  });
  it('keeps a real org read failure visible through the detail mount', async () => {
    state.acting = 'did:imajin:artifact';
    transport(undefined, 200, 'business', 503);
    render(<ActingConnectorDetail entry={entry} />);
    expect((await screen.findByRole('alert')).textContent).toBe('Unable to load organization service keys.');
  });
  it('preserves personal GitHub OAuth context', async () => {
    render(<ActingConnectorDetail entry={getConnector('github')!} />);
    expect(await screen.findByText('Personal github')).toBeDefined();
    expect(screen.queryByText(/GitHub installation/)).toBeNull();
  });
  it('routes GitHub to the acting org installation, not the raw session identity', async () => {
    state.acting = 'did:imajin:fixture-org';
    transport({
      id: 'did:imajin:personal', handle: 'personal-handle', scope: 'actor', subtype: 'human',
    });
    render(<ActingConnectorDetail entry={getConnector('github')!} />);
    await screen.findByText('GitHub installation did:imajin:fixture-org human');
    expect(document.body.textContent).not.toMatch(/personal-handle|did:imajin:personal|Personal github/);
  });
  it('mounts personal mode without deriving ownership from a raw session DID or handle', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    render(<ActingConnectorDetail entry={entry} />);
    expect(await screen.findByText('Personal anthropic')).toBeDefined();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(['business', 'community', 'family'])('uses selected %s org rather than session identity', async scope => {
    state.acting = `did:imajin:${scope}`;
    transport({
      id: 'did:imajin:personal', handle: 'personal-handle', scope: 'actor', subtype: 'human',
    }, 200, scope);
    render(<ActingConnectorDetail entry={entry} />);
    expect(await screen.findByText(`Org ${state.acting} anthropic human`)).toBeDefined();
    expect(document.body.textContent).not.toMatch(/personal-handle|did:imajin:personal/);
    expect(screen.queryByText('Personal anthropic')).toBeNull();
  });
  it('unmounts the old org card when acting identity changes and returns to personal mode', async () => {
    state.acting = 'did:imajin:artifact';
    transport();
    render(<ActingConnectorDetail entry={entry} />);
    await screen.findByText('Org did:imajin:artifact anthropic human');
    await act(async () => {
      state.acting = 'did:imajin:anotherorg';
      globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
    });
    await screen.findByText('Org did:imajin:anotherorg anthropic human');
    expect(document.body.textContent).not.toContain('artifact');
    await act(async () => {
      state.acting = null;
      globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
    });
    expect(await screen.findByText('Personal anthropic')).toBeDefined();
  });
  it.each([401, 503])('never enables org management after session read failure %i', async status => {
    state.acting = 'did:imajin:artifact';
    transport({}, status);
    render(<ActingConnectorDetail entry={entry} />);
    expect(await screen.findByText('Org did:imajin:artifact anthropic read-only')).toBeDefined();
  });
  it.each(['agent', 'presence'])('never enables management for a %s session', async subtype => {
    state.acting = 'did:imajin:artifact';
    transport({ scope: 'actor', subtype });
    render(<ActingConnectorDetail entry={entry} />);
    expect(await screen.findByText('Org did:imajin:artifact anthropic read-only')).toBeDefined();
  });
});
