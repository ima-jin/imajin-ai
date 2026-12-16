// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Page from '../upstreams/page';

const identity = { loading: false, isLoggedIn: true };
vi.mock('../context/IdentityContext', () => ({ useIdentity: () => identity }));
const selector = { appDid: 'did:imajin:fixtureapp', upstreamId: 'catalog' };
const query = new URLSearchParams(selector).toString();
const declaration = {
  id: 'catalog', origin: 'https://api.example.test', binding: 'a'.repeat(64),
  permissions: ['GET /items', 'HEAD /items', 'POST /items'],
  consentPermissions: ['GET /items', 'HEAD /items', 'POST /items'],
};
let status: { connected: boolean; reconnectNeeded: boolean; permissions: string[]; consentedPermissions: string[]; orgContextDid: string | null };
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  identity.loading = false;
  identity.isLoggedIn = true;
  status = { connected: false, reconnectNeeded: false, permissions: declaration.permissions, consentedPermissions: [], orgContextDid: null };
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      status = { ...status, connected: true, consentedPermissions: declaration.permissions };
      return Response.json({ connected: true }, { status: 201 });
    }
    if (init?.method === 'DELETE') return Response.json({ disconnected: true });
    return Response.json(url.includes('/connection?') ? status : declaration);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  globalThis.history.replaceState({}, '', '/connections/upstreams');
});
async function review() {
  render(<Page />);
  fireEvent.change(screen.getByLabelText('App DID'), { target: { value: selector.appDid } });
  fireEvent.change(screen.getByLabelText('Upstream ID'), { target: { value: selector.upstreamId } });
  fireEvent.click(screen.getByRole('button', { name: 'Review upstream' }));
  await screen.findByLabelText('Your upstream key');
}
function submitKey() {
  const input = screen.getByLabelText('Your upstream key') as HTMLInputElement;
  const synthetic = crypto.randomUUID();
  fireEvent.change(input, { target: { value: synthetic } });
  fireEvent.submit(input.closest('form')!);
  return { input, synthetic };
}

describe('member upstream connection page', () => {
  it('shows full query/bound consent from the reviewed binding snapshot, not a later status snapshot', async () => {
    const consentPermissions = [
      'GET /campaigns/{id}', 'PARAM GET /campaigns/{id} {id} positive-integer maxDigits=20', 'QUERY page',
    ];
    fetchMock.mockImplementation(async (url: string) => Response.json(url.includes('/connection?') ? {
      ...status, permissions: ['GET /later-status-snapshot'],
    } : { ...declaration, permissions: ['GET /campaigns/{id}'], consentPermissions }));
    await review();
    const list = screen.getByRole('region', { name: /Declared permissions/ });
    expect(within(list).getAllByRole('listitem').map(item => item.textContent)).toEqual(consentPermissions);
    expect(screen.queryByText('GET /later-status-snapshot')).toBeNull();
    expect(screen.queryByText('GET /items')).toBeNull();
    expect(screen.getByLabelText('Your upstream key')).toBeDefined();
  });
  it('requires sign-in and shows session loading without requesting or displaying a key field', () => {
    identity.loading = true;
    const view = render(<Page />);
    expect(screen.getByRole('status').textContent).toBe('Loading session…');
    identity.loading = false;
    identity.isLoggedIn = false;
    view.rerender(<Page />);
    expect(screen.getByRole('alert').textContent).toContain('personal member session');
    expect(screen.queryByLabelText('Your upstream key')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('requires review before showing a key and renders the canonical destination and plain-text permissions', async () => {
    render(<Page />);
    expect(screen.queryByLabelText('Your upstream key')).toBeNull();
    expect((screen.getByLabelText('App DID') as HTMLInputElement).required).toBe(true);
    fireEvent.change(screen.getByLabelText('App DID'), { target: { value: selector.appDid } });
    fireEvent.change(screen.getByLabelText('Upstream ID'), { target: { value: selector.upstreamId } });
    fireEvent.click(screen.getByRole('button', { name: 'Review upstream' }));
    await screen.findByLabelText('Your upstream key');
    expect(screen.getByText(declaration.origin)).toBeDefined();
    const list = screen.getByRole('region', { name: /Declared permissions/ });
    expect(within(list).getAllByRole('listitem').map(item => item.textContent)).toEqual(declaration.permissions);
    expect(screen.getByText('Disconnected')).toBeDefined();
    expect(fetchMock).toHaveBeenCalledWith(`/connections/api/upstreams?${query}`, expect.objectContaining({ cache: 'no-store', credentials: 'same-origin' }));
    expect(fetchMock).toHaveBeenCalledWith(`/connections/api/upstreams/connection?${query}`, expect.anything());
  });
  it('populates deep-link selectors when the form mounts after session loading', async () => {
    identity.loading = true;
    globalThis.history.replaceState({}, '', `/connections/upstreams?${query}`);
    const view = render(<Page />);
    identity.loading = false;
    view.rerender(<Page />);
    await screen.findByLabelText('Your upstream key');
    expect((screen.getByLabelText('App DID') as HTMLInputElement).value).toBe(selector.appDid);
    expect((screen.getByLabelText('Upstream ID') as HTMLInputElement).value).toBe(selector.upstreamId);
  });
  it('supports app-supplied deep links containing only the app and upstream selectors', async () => {
    globalThis.history.replaceState({}, '', `/connections/upstreams?${query}`);
    render(<Page />);
    await screen.findByLabelText('Your upstream key');
    expect((screen.getByLabelText('App DID') as HTMLInputElement).value).toBe(selector.appDid);
  });
  it('posts once with the reviewed binding, clears the password before I/O completes, and never renders mutation output', async () => {
    await review();
    const input = screen.getByLabelText('Your upstream key') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.autocomplete).toBe('new-password');
    expect(input.maxLength).toBe(4096);
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    fetchMock.mockImplementationOnce(() => pending);
    const { synthetic } = submitKey();
    expect(input.value).toBe('');
    expect(input.disabled).toBe(true);
    expect(document.body.innerHTML).not.toContain(synthetic);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith('/connections/api/upstreams/connection', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ ...selector, origin: declaration.origin, binding: declaration.binding, secret: synthetic }),
    }));
    status = { ...status, connected: true, consentedPermissions: declaration.permissions };
    release(Response.json({ secret: synthetic }));
    await screen.findByText('Connected');
    expect((screen.getByLabelText('Your upstream key') as HTMLInputElement).value).toBe('');
    expect(document.body.innerHTML).not.toContain(synthetic);
    expect(screen.getByRole('region', { name: 'Consented permissions' }).textContent).toContain('GET /items');
  });
  it('includes an explicitly entered organization context without acting as that organization', async () => {
    status.orgContextDid = 'did:imajin:fixtureorg';
    await review();
    expect((screen.getByLabelText('Organization context DID (optional)') as HTMLInputElement).value).toBe(status.orgContextDid);
    submitKey();
    await screen.findByText('Connected');
    const [, init] = fetchMock.mock.calls.find(([, value]) => value?.method === 'POST')!;
    expect(JSON.parse(init.body).orgContextDid).toBe(status.orgContextDid);
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });
  it('shows reconnect needed and the old consent separately from the new declaration', async () => {
    status = { ...status, reconnectNeeded: true, consentedPermissions: ['GET /previous'] };
    await review();
    expect(screen.getByText('Disconnected — reconnect needed')).toBeDefined();
    expect(screen.getByRole('region', { name: 'Consented permissions' }).textContent).toContain('GET /previous');
    expect(screen.getByRole('region', { name: /Declared permissions/ }).textContent).not.toContain('GET /previous');
  });
  it('disconnects the selected connection, clears an unsubmitted key, and reports subsequent call refusal', async () => {
    await review();
    const input = screen.getByLabelText('Your upstream key') as HTMLInputElement;
    const synthetic = crypto.randomUUID();
    fireEvent.change(input, { target: { value: synthetic } });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await screen.findByText(/Disconnected. New app calls/);
    expect(fetchMock).toHaveBeenCalledWith('/connections/api/upstreams/connection', expect.objectContaining({
      method: 'DELETE', body: JSON.stringify(selector),
    }));
    expect(input.value).toBe('');
    expect(document.body.innerHTML).not.toContain(synthetic);
    expect(screen.queryByLabelText('Your upstream key')).toBeNull();
  });
  it.each([401, 403])('refuses the key field when the personal-member route returns %s', async code => {
    fetchMock.mockResolvedValue(Response.json({ error: 'untrusted' }, { status: code }));
    globalThis.history.replaceState({}, '', `/connections/upstreams?${query}`);
    render(<Page />);
    expect((await screen.findByRole('alert')).textContent).toContain('organization act-as, agent and delegated');
    expect(screen.queryByLabelText('Your upstream key')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
    expect(document.body.textContent).not.toContain('untrusted');
  });
  it.each([400, 409, 503, 'network'])('clears submitted keys and renders only fixed safe errors for %s', async code => {
    await review();
    const synthetic = crypto.randomUUID();
    fetchMock.mockImplementationOnce(async () => {
      if (code === 'network') throw new Error(synthetic);
      return Response.json({ error: synthetic }, { status: code as number });
    });
    const input = screen.getByLabelText('Your upstream key') as HTMLInputElement;
    fireEvent.change(input, { target: { value: synthetic } });
    fireEvent.submit(input.closest('form')!);
    await screen.findByRole('alert');
    expect(input.value).toBe('');
    expect(document.body.innerHTML).not.toContain(synthetic);
    expect(screen.queryByLabelText('Your upstream key')).toBeNull();
    expect(screen.queryByText('Connected')).toBeNull();
  });
  it('hides key controls if the session is refused during sealing', async () => {
    await review();
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    submitKey();
    await screen.findByRole('alert');
    expect(screen.queryByLabelText('Your upstream key')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
  });
  it('refreshes metadata without retaining a typed key', async () => {
    await review();
    const input = screen.getByLabelText('Your upstream key') as HTMLInputElement;
    fireEvent.change(input, { target: { value: crypto.randomUUID() } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh review and status' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(input.value).toBe('');
    expect((await screen.findByLabelText('Your upstream key') as HTMLInputElement).value).toBe('');
  });
  it('keeps disconnect available when review metadata is temporarily unavailable', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    globalThis.history.replaceState({}, '', `/connections/upstreams?${query}`);
    render(<Page />);
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect((await screen.findByText(/Disconnected. New app calls/)).textContent).toContain('refused');
    expect(fetchMock).toHaveBeenCalledWith('/connections/api/upstreams/connection', expect.objectContaining({
      method: 'DELETE', body: JSON.stringify(selector),
    }));
  });
  it('reports a disconnect refusal without claiming disconnection or rendering response content', async () => {
    await review();
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'untrusted' }, { status: 403 }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await screen.findByRole('alert');
    expect(screen.queryByText(/Disconnected. New app calls/)).toBeNull();
    expect(document.body.textContent).not.toContain('untrusted');
  });
  it('explains the independent Postman MCP provider and primary slot rather than claiming shared app custody', () => {
    render(<Page />);
    expect(screen.getByText(/Postman MCP uses a separate connection/).textContent).toContain('external-mcp-postman, primary slot');
  });
});
