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
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
afterEach(() => { cleanup(); state.acting = null; vi.unstubAllGlobals(); });
const entry = getConnector('anthropic')!;

function transport(session: Record<string, unknown> = { scope: 'actor', subtype: 'human' }, status = 200, scope = 'business', groupStatus = 200, installationStatus: number | 'network' = 200) {
  const subtype = state.acting?.endsWith(':personal') ? 'human' : state.acting?.split(':').at(-1);
  const fetch = vi.fn(async (url: string) => {
    if (url === '/auth/api/session') return Response.json(session, { status });
    if (url.startsWith('/auth/api/identity/')) return Response.json({ did: state.acting, scope, subtype });
    if (url === '/github/api/installations') {
      if (installationStatus === 'network') throw new TypeError('Network unavailable');
      return Response.json({ ownerDid: state.acting, slot: 'primary', credentialStatus: 'absent',
        activeScopes: [], canManage: true }, { status: installationStatus });
    }
    if (url === '/connections/api/connectors/github/connections') return Response.json({
      ownerDid: state.acting, connections: [{ slot: 'primary', label: 'Primary', connected: false }],
    });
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
  it('keeps the Tailscale structured form pinned to the acting org rather than generic service-key custody', async () => {
    state.acting = 'did:imajin:tailnet-org';
    const fetch = transport({ id: 'did:imajin:personal', handle: 'personal-handle', scope: 'actor', subtype: 'human' });
    render(<ActingConnectorDetail entry={getConnector('tailscale')!} />);
    await screen.findByText(`Org ${state.acting} tailscale human`);
    expect(document.body.textContent).not.toMatch(/personal-handle|did:imajin:personal/);
    expect(fetch.mock.calls.some(([url]) => url.includes('/org-held'))).toBe(false);
  });
  it('uses personal Tailscale mode only when no acting identity is selected', async () => {
    const fetch = transport();
    render(<ActingConnectorDetail entry={getConnector('tailscale')!} />);
    await screen.findByText('Personal tailscale');
    expect(fetch).not.toHaveBeenCalled();
  });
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
  it.each(['business', 'community', 'family'])('routes GitHub to the acting %s installation, not the raw session identity', async scope => {
    state.acting = 'did:imajin:fixture-org';
    const fetch = transport({
      id: 'did:imajin:personal', handle: 'personal-handle', scope: 'actor', subtype: 'human',
    }, 200, scope);
    render(<ActingConnectorDetail entry={getConnector('github')!} />);
    await screen.findByRole('region', { name: 'GitHub App installation' });
    await screen.findByText('Installation: Not connected');
    expect(fetch).toHaveBeenCalledWith('/auth/api/identity/did%3Aimajin%3Afixture-org', expect.objectContaining({ cache: 'no-store' }));
    expect(document.body.textContent).not.toMatch(/personal-handle|did:imajin:personal|Personal github/);
  });
  it.each(['agent', 'presence', 'personal'])('uses personal GitHub for an acting %s with no org-admin alert or installation read', async kind => {
    state.acting = `did:imajin:${kind}`;
    const fetch = transport(undefined, 200, 'actor');
    render(<ActingConnectorDetail entry={getConnector('github')!} />);
    await screen.findByText('Personal github');
    expect(screen.queryByRole('region', { name: 'GitHub App installation' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetch.mock.calls.some(([url]) => url.includes('/github/api/installations'))).toBe(false);
  });
  it.each([403, 503, 'network'] as const)('preserves the real org installation error through the detail mount: %s', async installationStatus => {
    state.acting = 'did:imajin:artifact';
    const fetch = transport(undefined, 200, 'business', 200, installationStatus);
    render(<ActingConnectorDetail entry={getConnector('github')!} />);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Only a current human organization owner or admin with GitHub-service access can connect an installation.');
    expect(screen.queryByText('Personal github')).toBeNull();
    expect(screen.queryByLabelText('App private key (PEM)')).toBeNull();
    expect(fetch).toHaveBeenCalledWith('/github/api/installations', expect.objectContaining({
      headers: expect.objectContaining({ 'X-Acting-As': state.acting }),
    }));
  });
  it.each(['denied', 'network', 'wrong-did', 'missing-scope'])('fails visibly without selecting either GitHub credential path on identity %s', async failure => {
    state.acting = 'did:imajin:artifact';
    const fetch = vi.fn(async (url: string) => {
      if (url === '/auth/api/session') return Response.json({ scope: 'actor', subtype: 'human' });
      if (failure === 'network') throw new TypeError('Network unavailable');
      return Response.json({ did: failure === 'wrong-did' ? 'did:imajin:other' : state.acting,
        scope: failure === 'missing-scope' ? null : 'business' }, { status: failure === 'denied' ? 503 : 200 });
    });
    vi.stubGlobal('fetch', fetch);
    render(<ActingConnectorDetail entry={getConnector('github')!} />);
    expect((await screen.findByRole('alert')).textContent).toBe('Unable to load GitHub connector identity.');
    expect(screen.queryByText('Personal github')).toBeNull();
    expect(fetch.mock.calls.some(([url]) => url.includes('/github/api/installations'))).toBe(false);
  });
  it('waits for identity type and ignores a late org result after switching to an agent', async () => {
    state.acting = 'did:imajin:artifact';
    let finishIdentity!: (response: Response) => void;
    const pendingIdentity = new Promise<Response>(resolve => { finishIdentity = resolve; });
    const fetch = vi.fn(async (url: string) => {
      if (url === '/auth/api/session') return Response.json({ scope: 'actor', subtype: 'human' });
      if (url.endsWith('artifact')) return pendingIdentity;
      return Response.json({ did: state.acting, scope: 'actor', subtype: 'agent' });
    });
    vi.stubGlobal('fetch', fetch);
    render(<ActingConnectorDetail entry={getConnector('github')!} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Loading connector context…')).toBeDefined();
    expect(screen.queryByText('Personal github')).toBeNull();
    await act(async () => {
      state.acting = 'did:imajin:agent';
      globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
    });
    await screen.findByText('Personal github');
    await act(async () => { finishIdentity(Response.json({ did: 'did:imajin:artifact', scope: 'business' })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetch.mock.calls.some(([url]) => url.includes('/github/api/installations'))).toBe(false);
  });
  it.each(['agent', 'presence', 'unauthenticated'])('keeps GitHub org management unavailable to a %s session', async subtype => {
    state.acting = 'did:imajin:artifact';
    const fetch = transport({ scope: 'actor', subtype }, subtype === 'unauthenticated' ? 401 : 200);
    render(<ActingConnectorDetail entry={getConnector('github')!} />);
    await screen.findByText('A direct human org-admin session is required to connect a GitHub App installation.');
    expect(fetch.mock.calls.some(([url]) => url.includes('/github/api/installations'))).toBe(false);
    expect(screen.queryByLabelText('App ID')).toBeNull();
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
