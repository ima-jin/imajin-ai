// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GithubInstallationConnection } from '../GithubInstallationConnection';
const navigation = vi.hoisted(() => ({ query: '' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(navigation.query) }));
const org = 'did:imajin:fixture-org';
function setup(options: { denied?: boolean; failure?: boolean; pending?: boolean; wrongOwner?: boolean; wrongListOwner?: boolean; failScopes?: boolean; failDisconnect?: boolean; statusPatch?: Record<string, unknown>; liveGrant?: boolean; failGrants?: boolean } = {}) {
  let connected = false;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://kernel.test');
    const slot = url.searchParams.get('slot') ?? 'primary';
    if (url.pathname === '/auth/corpus/api/status') return Response.json({ sources: [] });
    if (url.pathname === '/auth/api/grants/slot-references') return Response.json({
      ownerDid: org, grants: options.liveGrant ? [{
        grantId: 'grant_org', agentDid: 'did:org-agent', agentName: 'Org Jin', capabilities: ['github:read'],
        expiresAt: '2099-01-01T00:00:00.000Z', audience: { type: 'all' }, slots: ['work'],
      }] : [],
    }, { status: options.failGrants ? 503 : 200 });
    if (url.pathname === '/connections/api/connectors/github/connections') return Response.json({
      ownerDid: options.wrongListOwner ? 'personal' : org, connections: [
        { slot: 'primary', label: 'Primary', connected: false },
        { slot: 'work', label: 'Artifact org', connected, accountEmail: null },
      ],
    });
    if (url.pathname === '/github/api/disconnect') {
      if (options.failDisconnect) return Response.json({}, { status: 503 });
      connected = false; return Response.json({ connected: false });
    }
    if (init?.method === 'POST') {
      if (options.failScopes && url.pathname === '/github/api/scope-manifest') return Response.json({}, { status: 503 });
      if (options.failure) return Response.json({ error: 'untrusted provider details' }, { status: 400 });
      connected = true;
      return Response.json({ slot: 'work', audienceDid: 'did:imajin:github-installation:work' }, { status: 201 });
    }
    if (options.denied) return Response.json({ error: 'denied' }, { status: 403 });
    return Response.json({ ownerDid: options.wrongOwner ? 'personal' : org, slot, canManage: true,
      credentialStatus: options.pending ? 'pending-grant' : connected ? 'ready' : 'absent', activeScopes: [], ...options.statusPatch });
  });
  vi.stubGlobal('fetch', fetch);
  render(<GithubInstallationConnection orgDid={org} humanSession />);
  return fetch;
}
afterEach(() => { cleanup(); navigation.query = ''; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function fill() {
  await screen.findByText(/Installation: (Not connected|Awaiting custody approval)/);
  fireEvent.change(screen.getByLabelText('App ID'), { target: { value: '123' } });
  fireEvent.change(screen.getByLabelText('Installation ID'), { target: { value: '456' } });
  fireEvent.change(screen.getByLabelText('App private key (PEM)'), { target: { value: 'synthetic-operator-fixture' } });
}
it('connects only the selected org slot, clears write-only fields, then enables scopes', async () => {
  navigation.query = 'slot=work';
  const fetch = setup();
  await fill();
  fireEvent.submit(screen.getByRole('form', { name: 'Connect organization installation' }));
  await screen.findByText(/Installation stored in the kernel/);
  const call = fetch.mock.calls.find(([url, init]) => String(url) === '/github/api/installations' && init?.method === 'POST')!;
  expect(new Headers(call[1]?.headers).get('X-Acting-As')).toBe(org);
  expect(JSON.parse(String(call[1]?.body))).toEqual({ slot: 'work', appId: '123', installationId: '456', privateKeyPem: 'synthetic-operator-fixture' });
  expect((screen.getByLabelText('App private key (PEM)') as HTMLTextAreaElement).value).toBe('');
  expect(screen.getByText('Installation: Connected')).toBeDefined();
  fireEvent.click(screen.getByRole('checkbox', { name: 'github:read' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'github:write' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save connector scopes' }));
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/github/api/scope-manifest?slot=work', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ scopes: ['github:read', 'github:write'] }),
  })));
  for (const [, init] of fetch.mock.calls) expect(new Headers(init?.headers).get('X-Acting-As')).toBe(org);
});
it.each([{ slot: 'other' }, { canManage: false }, { activeScopes: null }, { credentialStatus: 'unknown' }])(
  'does not mount credential controls after malformed status %#', async statusPatch => {
    setup({ statusPatch });
    await screen.findByRole('alert');
    expect(screen.queryByLabelText('App private key (PEM)')).toBeNull();
  },
);
it('never mounts custody controls from another owner slot listing', async () => {
  setup({ wrongListOwner: true });
  await screen.findByText('Connection owner mismatch.');
  expect(screen.queryByLabelText('App private key (PEM)')).toBeNull();
});
it('keeps unverifiable custody disconnected with scopes disabled and withdrawal available', async () => {
  setup({ statusPatch: { credentialStatus: 'unverifiable' } });
  await screen.findByText('Installation: Credential verification unavailable');
  expect((screen.getByRole('button', { name: 'Save connector scopes' }) as HTMLButtonElement).closest('fieldset')?.disabled).toBe(true);
  expect(screen.getByRole('button', { name: 'Disconnect installation' })).toBeDefined();
});
it('clears a rejected key and never displays raw provider errors', async () => {
  setup({ failure: true }); await fill();
  fireEvent.submit(screen.getByRole('form', { name: 'Connect organization installation' }));
  await screen.findByRole('alert');
  expect((screen.getByLabelText('App private key (PEM)') as HTMLTextAreaElement).value).toBe('');
  expect(document.body.textContent).not.toContain('untrusted provider details');
});
it.each([{ denied: true }, { wrongOwner: true }])('never mounts custody or slot controls after failed org authorization %#', async options => {
  setup(options);
  await screen.findByRole('alert');
  expect(screen.queryByLabelText('App private key (PEM)')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add connection' })).toBeNull();
});
it('never asks to load credentials for an agent or unauthenticated session', () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  render(<GithubInstallationConnection orgDid={org} humanSession={false} />);
  expect(screen.queryByLabelText('App ID')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
it('does not carry a typed key across connection slot changes', async () => {
  setup(); await fill();
  fireEvent.change(screen.getByRole('combobox', { name: 'Selected connection' }), { target: { value: 'work' } });
  await screen.findByText(/Organization:.*Slot: work/);
  expect((screen.getByLabelText('App private key (PEM)') as HTMLTextAreaElement).value).toBe('');
});
it('shows pending custody distinctly without reading back a key', async () => {
  setup({ pending: true });
  await screen.findByText('Installation: Awaiting custody approval');
  expect((screen.getByLabelText('App private key (PEM)') as HTMLTextAreaElement).value).toBe('');
});
it.each([true, false])('reports scope persistence result without losing installation state, failure=%s', async failScopes => {
  setup({ pending: true, failScopes });
  await screen.findByText('Installation: Awaiting custody approval');
  fireEvent.click(screen.getByRole('button', { name: 'Save connector scopes' }));
  if (failScopes) await screen.findByText('Connector scopes could not be saved. The installation remains stored.');
  else await screen.findByText('Connector scopes saved for this organization connection.');
});
it.each([true, false])('disconnects only the selected org installation, failure=%s', async failDisconnect => {
  navigation.query = 'slot=work';
  const fetch = setup({ pending: true, failDisconnect });
  vi.stubGlobal('confirm', vi.fn(() => true));
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect installation' }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/github/api/disconnect?slot=work', expect.objectContaining({ method: 'POST' })));
  if (failDisconnect) await screen.findByText('Installation could not be disconnected. Try again.');
  else await screen.findByText('Organization installation disconnected.');
});
it('does not disconnect when confirmation is cancelled', async () => {
  const fetch = setup({ pending: true });
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect installation' }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(fetch.mock.calls.some(([url]) => String(url).includes('/disconnect'))).toBe(false);
});
it('lists and names org agent grants before installation disconnect, with acting headers on every reference read', async () => {
  navigation.query = 'slot=work';
  const fetch = setup({ pending: true, liveGrant: true });
  await screen.findByText('Org Jin');
  const confirm = vi.fn(() => false); vi.stubGlobal('confirm', confirm);
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect installation' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Org Jin (did:org-agent) — grant_org')));
  for (const [url, init] of fetch.mock.calls) {
    if (String(url).includes('slot-references')) expect(new Headers(init?.headers).get('X-Acting-As')).toBe(org);
  }
  expect(fetch.mock.calls.some(([url]) => String(url).includes('/disconnect'))).toBe(false);
});
it('blocks org installation disconnect when grants cannot be checked', async () => {
  const fetch = setup({ pending: true, failGrants: true });
  const confirm = vi.fn(); vi.stubGlobal('confirm', confirm);
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect installation' }));
  await screen.findByText('Installation could not be disconnected. Try again.');
  expect(confirm).not.toHaveBeenCalled();
  expect(fetch.mock.calls.some(([url]) => String(url).includes('/disconnect'))).toBe(false);
});
it('names org grant dependencies before removing an installation slot', async () => {
  const fetch = setup({ liveGrant: true });
  const confirm = vi.fn(() => false); vi.stubGlobal('confirm', confirm);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Artifact org (work)' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Org Jin (did:org-agent) — grant_org')));
  expect(fetch.mock.calls.some(([url]) => String(url).includes('remove=true'))).toBe(false);
  for (const [, init] of fetch.mock.calls) expect(new Headers(init?.headers).get('X-Acting-As')).toBe(org);
});
it('asks for and saves the new connection label under the acting org before mounting its controls', async () => {
  const fetch = setup();
  fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }));
  fireEvent.change(screen.getByLabelText('New connection slot'), { target: { value: 'second' } });
  expect((screen.getByRole('button', { name: 'Create connection' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('New connection label'), { target: { value: 'Org automation' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Add connection' }));
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/connections/api/connectors/github/connections', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ slot: 'second', label: 'Org automation' }),
  })));
  await screen.findByText(/Organization:.*Slot: second/);
  for (const [, init] of fetch.mock.calls) expect(new Headers(init?.headers).get('X-Acting-As')).toBe(org);
});
