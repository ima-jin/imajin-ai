// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getConnector } from '@/src/lib/kernel/connector-registry';
import { GOOGLE_SETUP_STEPS, GOOGLE_SETUP_VERSION } from '@/src/lib/google/setup-content';
import { ConnectorDetail } from '../ConnectorDetail';
import { ConnectionSlots, slotRoute } from '../ConnectionSlots';
import type { SlotGrantReference } from '@/src/lib/kernel/slot-grant-reference';

const navigation = vi.hoisted(() => ({ query: '' }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navigation.query),
}));

const primary = { slot: 'primary', label: 'Personal', accountEmail: 'me@example.com', connected: true };
const work = { slot: 'work', label: 'Company', accountEmail: 'work@example.com', connected: true };
const status = { manifestAssetId: null, activeScopes: [], validScopes: [], configSealed: true, tokenSealed: true, flow: 'authorization_code' };

function setup(id = 'google', options: {
  connected?: boolean; configured?: boolean; failWrite?: boolean; failList?: boolean;
  flow?: string; deviceSuccess?: boolean; disconnectedWork?: boolean;
  sources?: Record<string, unknown>[]; failCorpus?: boolean; malformedCorpus?: boolean; failRemoval?: boolean; ownerDid?: string | null;
  grants?: SlotGrantReference[]; failGrants?: boolean; wrongGrantOwner?: boolean;
} = {}) {
  const entry = getConnector(id)!;
  const endpoint = `/connections/api/connectors/${id}/connections`;
  function deviceStart() {
    return options.deviceSuccess
      ? Response.json({ ticket: 'test-ticket', userCode: 'TEST-1234', verificationUri: 'https://github.com/login/device', interval: 1 })
      : Response.json({ error: 'Device test stopped' }, { status: 400 });
  }
  function connectionStatus(url: string) {
    const disconnected = options.disconnectedWork && url.includes('slot=work');
    return {
      ...status,
      activeScopes: options.disconnectedWork && !disconnected ? ['google:gmail:read'] : [],
      tokenSealed: disconnected ? false : options.connected ?? true,
      configSealed: disconnected ? false : options.configured ?? true,
      ...(options.flow ? { flow: options.flow } : {}),
    };
  }
  function corpusStatusResponse() {
    if (options.malformedCorpus) return Response.json({ sources: null });
    return options.failCorpus
      ? Response.json({ error: 'Unavailable' }, { status: 503 })
      : Response.json({ sources: options.sources ?? [] });
  }
  function removalResponse() {
    return options.failRemoval
      ? Response.json({ error: 'Removal unavailable' }, { status: 503 })
      : Response.json({ removed: true, connected: false });
  }
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/auth/api/grants/slot-references')) return Response.json({
      ownerDid: options.wrongGrantOwner ? 'did:foreign' : 'did:imajin:owner', grants: options.grants ?? [],
    }, { status: options.failGrants ? 503 : 200 });
    if (url === '/auth/corpus/api/status') return corpusStatusResponse();
    if (url.includes('remove=true')) return removalResponse();
    if (url.startsWith(endpoint)) {
      if (init?.method && options.failWrite) return Response.json({ error: 'Label was rejected' }, { status: 400 });
      if (!init?.method && options.failList) return Response.json({ error: 'Connections unavailable' }, { status: 503 });
      const connections = id === 'github'
        ? [{ ...primary, accountLogin: 'personal-login' }, { ...work, accountLogin: 'company-login' }]
        : [primary, work];
      return Response.json({ ownerDid: options.ownerDid === undefined ? 'did:imajin:owner' : options.ownerDid, connections });
    }
    if (url.includes('/device/start')) return deviceStart();
    if (url.includes('/device/poll')) return Response.json({ status: 'authorized' });
    const selectedStatus = connectionStatus(url);
    if (new URL(url, 'https://kernel.test').pathname === '/google/api/setup') {
      return Response.json({
        version: GOOGLE_SETUP_VERSION,
        slot: new URL(url, 'https://kernel.test').searchParams.get('slot') ?? 'primary',
        steps: Object.fromEntries(GOOGLE_SETUP_STEPS.map(({ id: step }) => [
          step, { status: 'not_started', updatedAt: null, pendingSince: null },
        ])),
        businessProfileEnabled: false,
        businessProfileApproved: false,
        businessProfileAvailable: false,
        configSealed: selectedStatus.configSealed,
        tokenSealed: selectedStatus.tokenSealed,
        credentialPending: false,
      });
    }
    return Response.json(selectedStatus);
  });
  vi.stubGlobal('fetch', fetch);
  render(<ConnectorDetail entry={entry} />);
  return { fetch, endpoint, entry };
}

afterEach(() => {
  cleanup();
  navigation.query = '';
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(['quickbooks', 'mcp', 'warp', 'gemini'])('%s shared card slots', id => {
  it('mounts exactly one selected card and remounts it when the picker changes', async () => {
    navigation.query = 'slot=work';
    const { fetch, entry } = setup(id);
    const selector = await screen.findByRole('combobox', { name: 'Selected connection' });
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === `${entry.statusEndpoint}?slot=work`)).toBe(true));
    expect(screen.getAllByRole('heading', { name: entry.name, exact: true })).toHaveLength(1);
    expect(fetch.mock.calls.some(([url]) => url === entry.statusEndpoint)).toBe(false);
    fireEvent.change(selector, { target: { value: 'primary' } });
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === entry.statusEndpoint)).toBe(true));
    expect(screen.getAllByRole('heading', { name: entry.name, exact: true })).toHaveLength(1);
    expect(window.location.search).toBe('?slot=primary');
  });

  it('renames and removes only the selected slot, then reuses its freed name', async () => {
    navigation.query = 'slot=work';
    const { fetch, endpoint } = setup(id);
    vi.stubGlobal('confirm', vi.fn(() => true));
    const label = await screen.findByRole('textbox', { name: 'Connection label' });
    fireEvent.change(label, { target: { value: 'Renamed' } });
    fireEvent.submit(label.closest('form')!);
    await screen.findByRole('option', { name: /Renamed/ });
    expect(fetch).toHaveBeenCalledWith(`${endpoint}?slot=work`, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ label: 'Renamed' }),
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Renamed (work)' }));
    await screen.findByRole('status');
    expect(fetch).toHaveBeenCalledWith(`/${id}/api/disconnect?slot=work&remove=true`, { method: 'POST' });
    expect(screen.queryByRole('heading', { name: getConnector(id)!.name, exact: true })).toBeNull();
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('work');
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }));
    fireEvent.change(screen.getByLabelText('New connection slot'), { target: { value: 'work' } });
    fireEvent.change(screen.getByLabelText('New connection label'), { target: { value: 'Reused name' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Add connection' }));
    await screen.findByRole('option', { name: /Reused name/ });
    expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ slot: 'work', label: 'Reused name' }),
    }));
    expect(screen.getAllByRole('heading', { name: getConnector(id)!.name, exact: true })).toHaveLength(1);
  });

  it.each(['missing', '../invalid'])('does not mount primary controls for selector %s', async slot => {
    navigation.query = new URLSearchParams({ slot }).toString();
    const { fetch, entry } = setup(id);
    await screen.findByRole('alert');
    expect(fetch.mock.calls.some(([url]) => String(url).startsWith(entry.statusEndpoint!))).toBe(false);
    expect(screen.queryByRole('heading', { name: entry.name, exact: true })).toBeNull();
  });

  it('does not mount the card when listing fails', async () => {
    const { fetch, entry } = setup(id, { failList: true });
    await screen.findByRole('alert');
    expect(fetch.mock.calls.some(([url]) => String(url).startsWith(entry.statusEndpoint!))).toBe(false);
  });
});

describe('labelled OAuth connections', () => {
  it('preserves the existing OAuth card markup', async () => {
    setup('quickbooks');
    await screen.findByRole('link', { name: 'Reconnect' });
    await waitFor(() => expect(screen.getAllByText('No live grants use this slot.')).toHaveLength(2));
    expect(document.body.innerHTML).toMatchSnapshot();
  });

  it.each(['github', 'google', 'quickbooks'])('removes only the confirmed %s slot and never selects primary implicitly', async id => {
    navigation.query = 'slot=work';
    const { fetch } = setup(id);
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Company (work)' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining('"Company" (slot: work)')));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Other connections are not affected.')));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`/${id}/api/disconnect?slot=work&remove=true`, { method: 'POST' }));
    expect(await screen.findByRole('status')).toHaveProperty('textContent', expect.stringContaining('Connection removed: Company'));
    expect(screen.queryByRole('button', { name: 'Remove Company (work)' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Reconnect' })).toBeNull();
    expect((screen.getByRole('combobox', { name: 'Selected connection' }) as HTMLSelectElement).value).toBe('work');
    expect((screen.getByRole('button', { name: 'Remove Personal (primary)' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('does not call removal when its confirmation is cancelled', async () => {
    const { fetch } = setup('github');
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Company (work)' }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    expect(screen.getByRole('button', { name: 'Remove Company (work)' })).toBeDefined();
  });

  it('names and counts only corpus sources bound to this owner and exact GitHub slot, without other metadata', async () => {
    const { fetch } = setup('github', { sources: [
      { source: 'github:org/beta', credentialRef: 'github:work', ownerDid: 'did:imajin:owner', error: 'not-for-confirm', threadCount: 99 },
      { source: 'github:org/alpha', credentialRef: 'github:work', ownerDid: 'did:imajin:owner' },
      { source: 'github:org/alpha', credentialRef: 'github:work', ownerDid: 'did:imajin:owner' },
      { source: 'github:org/primary', credentialRef: 'github:primary', ownerDid: 'did:imajin:owner' },
      { source: 'github:other/private', credentialRef: 'github:work', ownerDid: 'did:imajin:other' },
      { source: 42, credentialRef: 'github:work', ownerDid: 'did:imajin:owner' },
    ] });
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Company (work)' }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    const text = confirm.mock.calls[0][0] as string;
    expect(text).toContain('2 corpus sources depend on this connection.');
    expect(text).toContain('- github:org/alpha\n- github:org/beta');
    for (const excluded of ['github:org/primary', 'github:other/private', 'not-for-confirm', 'threadCount', '99']) expect(text).not.toContain(excluded);
    expect(fetch).toHaveBeenCalledWith('/auth/corpus/api/status', { credentials: 'include', cache: 'no-store' });
    expect(fetch.mock.calls.some(([url]) => String(url).includes('remove=true'))).toBe(false);
  });

  it.each([0, 1])('reports the dependency count (%i) accurately', async count => {
    setup('github', { sources: count ? [{ source: 'github:org/one', credentialRef: 'github:work', ownerDid: 'did:imajin:owner' }] : [] });
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Company (work)' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining(count ? '1 corpus source depends' : '0 corpus sources depend')));
  });

  it.each([{ failCorpus: true }, { ownerDid: null }, { malformedCorpus: true }])('does not destroy a slot when dependency metadata is unavailable: %j', async options => {
    const { fetch } = setup('github', options);
    const confirm = vi.fn();
    vi.stubGlobal('confirm', confirm);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Company (work)' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Could not load dependent corpus sources. Try again before removing this connection.');
    expect(confirm).not.toHaveBeenCalled();
    expect(fetch.mock.calls.some(([url]) => String(url).includes('remove=true'))).toBe(false);
    expect(screen.getByRole('button', { name: 'Remove Company (work)' })).toBeDefined();
  });

  it('keeps a failed removal visible and reports the safe server error', async () => {
    setup('github', { failRemoval: true });
    vi.stubGlobal('confirm', vi.fn(() => true));
    const remove = await screen.findByRole('button', { name: 'Remove Company (work)' });
    fireEvent.click(remove);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Removal unavailable');
    expect(screen.getByRole('button', { name: 'Remove Company (work)' })).toBeDefined();
  });
  it.each(['google', 'github', 'quickbooks'])('shows both %s account labels and emails without opening the selector', async (id) => {
    const { fetch, entry } = setup(id);
    const list = await screen.findByRole('list', { name: 'Connection accounts' });
    expect(within(list).getByText('Personal')).toBeDefined();
    expect(within(list).getByText(id === 'github' ? '@personal-login' : 'me@example.com')).toBeDefined();
    expect(within(list).getByText('Company')).toBeDefined();
    expect(within(list).getByText(id === 'github' ? '@company-login' : 'work@example.com')).toBeDefined();
    const primaryButton = within(list).getByRole('button', { name: /^Personal/ });
    const workButton = within(list).getByRole('button', { name: /^Company/ });
    expect(primaryButton.getAttribute('aria-pressed')).toBe('true');
    expect(workButton.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(workButton);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`${entry.statusEndpoint}?slot=work`));
    expect(primaryButton.getAttribute('aria-pressed')).toBe('false');
    expect(workButton.getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByRole('combobox', { name: 'Selected connection' }) as HTMLSelectElement).value).toBe('work');
  });
  it.each(['google', 'github', 'quickbooks'])('lists labels and account emails for %s and defaults to primary', async (id) => {
    const { fetch, entry } = setup(id);
    const selector = await screen.findByRole('combobox', { name: 'Selected connection' });
    expect((selector as HTMLSelectElement).value).toBe('primary');
    expect(screen.getByRole('option', { name: id === 'github' ? /Personal.*@personal-login/ : /Personal.*me@example.com/ })).toBeDefined();
    expect(screen.getByRole('option', { name: id === 'github' ? /Company.*@company-login/ : /Company.*work@example.com/ })).toBeDefined();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(entry.statusEndpoint));
  });

  it.each(['google', 'github', 'quickbooks'])('threads selected %s slot through status, reconnect, scopes and disconnect', async (id) => {
    navigation.query = 'slot=work';
    const { fetch, entry } = setup(id);
    vi.stubGlobal('confirm', vi.fn(() => true));
    const link = await screen.findByRole('link', { name: 'Reconnect' });
    const href = new URL(link.getAttribute('href')!, 'http://localhost');
    expect(href.searchParams.get('slot')).toBe('work');
    expect(href.searchParams.get('returnTo')).toBe(`/auth/connectors/${id}?slot=work`);
    expect(fetch).toHaveBeenCalledWith(`${entry.statusEndpoint}?slot=work`);
    const checkbox = screen.getAllByRole('checkbox').find((input) => !(input as HTMLInputElement).disabled)!;
    fireEvent.click(checkbox);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`${entry.statusEndpoint}?slot=work`, expect.objectContaining({ method: 'POST' })));
    fireEvent.click(screen.getByRole('button', { name: /^Disconnect/ }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`${entry.disconnectRoute}?slot=work`, { method: 'POST' }));
  });

  it.each(['google', 'github', 'quickbooks'])('posts BYO %s configuration to the selected slot', async (id) => {
    navigation.query = 'slot=work';
    const { fetch } = setup(id, { connected: false, configured: false });
    const clientId = await screen.findByPlaceholderText(id === 'github' ? 'OAuth App Client ID' : 'Client ID');
    fireEvent.change(clientId, { target: { value: 'client-id' } });
    const secret = screen.queryByPlaceholderText('Client Secret');
    if (secret) fireEvent.change(secret, { target: { value: 'test-client-secret' } });
    fireEvent.submit(clientId.closest('form')!);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`/${id}/api/configure?slot=work`, expect.objectContaining({ method: 'POST' })));
  });

  it('switches connections without showing the old connection grants', async () => {
    const { fetch } = setup('google', { disconnectedWork: true });
    await screen.findByRole('link', { name: 'Reconnect' });
    expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Selected connection' }), { target: { value: 'work' } });
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/google/api/scope-manifest?slot=work'));
    await screen.findByPlaceholderText('Client ID');
    expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).checked).toBe(false);
    // Google scopes must be selectable before the first OAuth consent; this
    // unconfigured slot still must not inherit the previous slot's grants.
    expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).disabled).toBe(false);
    expect(window.location.search).toBe('?slot=work');
    expect((screen.getByRole('textbox', { name: 'Connection label' }) as HTMLInputElement).value).toBe('Company');
  });

  it('creates a labelled connection through the API before selecting it', async () => {
    const { fetch, endpoint } = setup();
    await screen.findByRole('combobox', { name: 'Selected connection' });
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'New connection slot' }), { target: { value: 'second' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'New connection label' }), { target: { value: 'Second account' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Add connection' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ slot: 'second', label: 'Second account' }),
    })));
    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Selected connection' }) as HTMLSelectElement).value).toBe('second'));
    expect(fetch).toHaveBeenCalledWith('/google/api/scope-manifest?slot=second');
    expect(window.location.search).toBe('?slot=second');
  });

  it('persists a renamed label for only the selected slot', async () => {
    navigation.query = 'slot=work';
    const { fetch, endpoint } = setup();
    const label = await screen.findByRole('textbox', { name: 'Connection label' });
    fireEvent.change(label, { target: { value: 'New company name' } });
    fireEvent.submit(label.closest('form')!);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(`${endpoint}?slot=work`, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ label: 'New company name' }),
    })));
    expect(await screen.findByRole('option', { name: /New company name/ })).toBeDefined();
  });

  it('makes Google disconnect confirmation specific to the selected slot', async () => {
    navigation.query = 'slot=work';
    const { fetch } = setup();
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect Google Workspace' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Other connections are not affected.')));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Connection slot: work.'));
    expect(confirm).not.toHaveBeenCalledWith(expect.stringContaining('stops every google_* tool'));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/google/api/disconnect?slot=work', { method: 'POST' }));
  });

  it('keeps the previous selection and label when a write fails', async () => {
    const { endpoint, fetch } = setup('google', { failWrite: true });
    const label = await screen.findByRole('textbox', { name: 'Connection label' });
    fireEvent.change(label, { target: { value: 'Rejected' } });
    fireEvent.submit(label.closest('form')!);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Label was rejected');
    expect(screen.getByRole('option', { name: /Personal.*me@example.com/ })).toBeDefined();
    expect(fetch).toHaveBeenCalledWith(`${endpoint}?slot=primary`, expect.objectContaining({ method: 'PATCH' }));
  });

  it('does not borrow primary status for an unknown slot', async () => {
    navigation.query = 'slot=missing';
    const { fetch, entry } = setup();
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Connection not found. Choose a connection or add one.');
    expect(fetch).not.toHaveBeenCalledWith(entry.statusEndpoint);
    expect(screen.queryByRole('link', { name: 'Reconnect' })).toBeNull();
  });

  it('fails closed when the connection list fails', async () => {
    const { fetch, entry } = setup('google', { failList: true });
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Connections unavailable');
    expect(fetch).not.toHaveBeenCalledWith(entry.statusEndpoint);
  });

  it('rejects invalid slots rather than displaying primary controls', async () => {
    navigation.query = 'slot=../other';
    const { fetch, entry } = setup();
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Invalid connection slot. Choose a valid connection.');
    expect(fetch).not.toHaveBeenCalledWith(entry.statusEndpoint);
  });

  it('uses the selected slot to start the GitHub device flow', async () => {
    navigation.query = 'slot=work';
    const { fetch } = setup('github', { connected: false, flow: 'device' });
    fireEvent.click(await screen.findByRole('button', { name: 'Connect with device flow →' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/github/api/device/start?slot=work', expect.objectContaining({ method: 'POST' })));
  });
  it('polls the device ticket in the same selected slot', async () => {
    navigation.query = 'slot=work';
    const { fetch } = setup('github', { connected: false, flow: 'device', deviceSuccess: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Connect with device flow →' }));
    expect(await screen.findByText('TEST-1234')).toBeDefined();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/github/api/device/poll?slot=work', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ ticket: 'test-ticket' }),
    })), { timeout: 2000 });
    await waitFor(() => expect(fetch.mock.calls.filter(([url]) =>
      url === '/connections/api/connectors/github/connections')).toHaveLength(2));
  });

  it('preserves existing query and hash when adding a slot', () => {
    expect(slotRoute('/google/api/connect?app=shared#auth', 'work')).toBe('/google/api/connect?app=shared&slot=work#auth');
    expect(slotRoute('/google/api/connect', 'primary')).toBe('/google/api/connect');
  });

  const reference: SlotGrantReference = {
    grantId: 'grant_work', agentDid: 'did:agent:jin', agentName: 'Work Jin',
    capabilities: ['github:read'], expiresAt: '2099-01-01T00:00:00.000Z',
    audience: { type: 'dids', values: ['did:imajin:github-connection:work'] }, slots: ['work'],
  };
  it('lists grant details under only the matching slot and links to its agent grant card', async () => {
    setup('github', { grants: [reference] });
    const region = await screen.findByRole('region', { name: 'Live grants for work' });
    await within(region).findByText('Work Jin');
    expect(within(region).getByText('did:agent:jin')).toBeDefined();
    expect(within(region).getByText('Capabilities: github:read')).toBeDefined();
    expect(region.querySelector('time')?.dateTime).toBe(reference.expiresAt);
    expect(within(region).getByRole('link', { name: 'Grant grant_work' }).getAttribute('href')).toBe('/auth/agents#grant-grant_work');
    expect(within(region).getByText(/Audience: did:imajin:github-connection:work/)).toBeDefined();
    expect(within(screen.getByRole('region', { name: 'Live grants for primary' })).queryByText('Work Jin')).toBeNull();
  });
  it.each(['remove', 'disconnect'])('freshly checks and names affected grants before %s, cancellation prevents mutation', async action => {
    navigation.query = 'slot=work';
    const { fetch } = setup('github', { grants: [reference] });
    await screen.findByText('Work Jin');
    const reads = fetch.mock.calls.filter(([url]) => String(url).startsWith('/auth/api/grants/slot-references')).length;
    const confirm = vi.fn(() => false); vi.stubGlobal('confirm', confirm);
    fireEvent.click(await screen.findByRole('button', { name: action === 'remove' ? 'Remove Company (work)' : 'Disconnect GitHub' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Work Jin (did:agent:jin) — grant_work')));
    expect(fetch.mock.calls.filter(([url]) => String(url).startsWith('/auth/api/grants/slot-references'))).toHaveLength(reads + 1);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/disconnect'))).toBe(false);
  });
  it.each([{ failGrants: true }, { wrongGrantOwner: true }])('never disconnects or removes when grant dependencies cannot be read: %j', async options => {
    navigation.query = 'slot=work';
    const { fetch } = setup('github', options);
    const confirm = vi.fn(() => true); vi.stubGlobal('confirm', confirm);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Company (work)' }));
    await screen.findByRole('alert');
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect GitHub' }));
    await waitFor(() => expect(fetch.mock.calls.filter(([url]) => String(url).startsWith('/auth/api/grants/slot-references')).length).toBeGreaterThan(3));
    expect(confirm).not.toHaveBeenCalled();
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/disconnect'))).toBe(false);
  });
  it('requires a meaningful label before creating a connection and rejects whitespace-only input', async () => {
    const { fetch } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Add connection' }));
    fireEvent.change(screen.getByLabelText('New connection slot'), { target: { value: 'second' } });
    expect((screen.getByRole('button', { name: 'Create connection' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('New connection label'), { target: { value: '   ' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Add connection' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Enter a connection label.');
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });
  it.each([false, true])('prefills an unlabeled slot from its own account login in personal/org context, org=%s', async org => {
    const ownerDid = org ? 'did:org' : 'did:human';
    vi.stubGlobal('fetch', vi.fn(async (input: string) => Response.json(
      input.includes('slot-references') ? { ownerDid, grants: [] } : {
        ownerDid, connections: [
          { slot: 'primary', label: 'primary', accountLogin: 'this-account', connected: true },
          { slot: 'work', label: 'Keep my label', accountLogin: 'other-account', connected: true },
        ],
      },
    )));
    render(<ConnectionSlots connectorId="github" actingDid={org ? ownerDid : undefined}>{() => null}</ConnectionSlots>);
    const label = await screen.findByLabelText('Connection label') as HTMLInputElement;
    expect(label.value).toBe('this-account');
    fireEvent.change(screen.getByLabelText('Selected connection'), { target: { value: 'work' } });
    expect(label.value).toBe('Keep my label');
  });
});
