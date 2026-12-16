// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MyAgentsPanel } from '../my-agents-panel';
import { EmployeeRebind } from '@/app/auth/agents/employee-rebind';

const acting = vi.hoisted(() => ({ headers: {} as Record<string, string> }));
vi.mock('@imajin/ui/server', () => ({ getActingAsHeaders: () => acting.headers }));
const agent = { id: 'prov_employee', agentDid: 'did:imajin:agent', handle: 'employee-org-jin',
  orgDid: 'did:imajin:org', orgName: 'First Org', orgHandle: 'first-org',
  bindingStatus: 'pending', status: 'pending', version: 3 };
const body = { employeeDid: 'did:imajin:human', agents: [agent] };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); acting.headers = {}; });

describe('My agents', () => {
  it.each([false, true])('shows bindings across orgs without deriving employee identity from acting-as (org=%s)', async org => {
    acting.headers = org ? { 'X-Acting-As': agent.orgDid } : {};
    const mock = vi.fn().mockResolvedValue(Response.json({ ...body, agents: [agent,
      { ...agent, id: 'second', handle: 'employee-other-jin', orgName: 'Second Org', bindingStatus: 'accepted', status: 'booted' },
    ] }));
    vi.stubGlobal('fetch', mock);
    render(<MyAgentsPanel />);
    await screen.findByRole('button', { name: 'Accept' });
    expect(screen.getByText('Organization: First Org')).toBeDefined();
    expect(screen.getByText('Organization: Second Org')).toBeDefined();
    expect(screen.getByText('Employee: did:imajin:human')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Revoke my binding' })).toBeDefined();
    expect(mock).toHaveBeenCalledWith('/auth/api/agents/mine', expect.objectContaining({
      credentials: 'include', cache: 'no-store', headers: acting.headers,
    }));
  });
  it.each(['Accept', 'Decline', 'Revoke my binding'])('posts only the versioned %s decision and refreshes', async label => {
    const accepted = label.startsWith('Revoke');
    const mock = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
      ? Response.json({ ok: true }) : Response.json({ ...body, agents: [{ ...agent, bindingStatus: accepted ? 'accepted' : 'pending' }] }));
    vi.stubGlobal('fetch', mock);
    render(<MyAgentsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: label }));
    await screen.findByRole('status');
    const action = accepted ? 'revoke' : label.toLowerCase();
    expect(mock).toHaveBeenCalledWith('/auth/api/agents/provision/prov_employee/binding', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ action, version: 3 }),
    }));
    await waitFor(() => expect(mock.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2));
  });
  it.each([401, 403])('hides all bindings and controls on HTTP %s', async status => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
    const { container } = render(<MyAgentsPanel />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
  it.each([null, {}, { employeeDid: 'human', agents: [{ ...agent, version: '3' }] }])('refuses malformed projection %j', async value => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(value)));
    render(<MyAgentsPanel />);
    await screen.findByRole('alert');
    expect(screen.queryByRole('article')).toBeNull();
  });
  it('shows the empty state and leaves inactive assignments without consent controls', async () => {
    const mock = vi.fn().mockResolvedValueOnce(Response.json({ ...body, agents: [] }))
      .mockResolvedValue(Response.json({ ...body, agents: [{ ...agent, bindingStatus: 'suspended', status: 'suspended' }] }));
    vi.stubGlobal('fetch', mock);
    render(<MyAgentsPanel />);
    await screen.findByText('No agents bound to you.');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh my agents' }));
    const article = await screen.findByRole('article');
    expect(within(article).queryByRole('button')).toBeNull();
  });
  it('keeps failures actionable without showing server error details', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
      ? new Response('private details', { status: 409 }) : Response.json(body)));
    render(<MyAgentsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect((await screen.findByRole('status')).textContent).toContain('Refresh and retry');
    expect(screen.queryByText('private details')).toBeNull();
  });
  it('clears stale personal metadata on a session change and ignores the old response', async () => {
    let finish!: (value: Response) => void;
    const mock = vi.fn().mockResolvedValueOnce(Response.json(body))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
      .mockResolvedValue(Response.json({ employeeDid: 'did:imajin:other', agents: [] }));
    vi.stubGlobal('fetch', mock);
    render(<MyAgentsPanel />);
    await screen.findByRole('article');
    fireEvent(globalThis, new Event('imajin:session-changed'));
    expect(screen.queryByRole('article')).toBeNull();
    fireEvent(globalThis, new Event('imajin:session-changed'));
    await screen.findByText('No agents bound to you.');
    finish(Response.json(body));
    await waitFor(() => expect(screen.queryByRole('article')).toBeNull());
  });
});

describe('admin rebind', () => {
  it('sends the acting org and assignment version, then refreshes', async () => {
    acting.headers = { 'X-Acting-As': agent.orgDid };
    const mock = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    const changed = vi.fn();
    vi.stubGlobal('fetch', mock);
    render(<EmployeeRebind id={agent.id} version={3} onChanged={changed} />);
    fireEvent.change(screen.getByLabelText('Rebind to employee DID'), { target: { value: 'did:imajin:next' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rebind employee' }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(mock).toHaveBeenCalledWith('/auth/api/agents/provision/prov_employee/binding', expect.objectContaining({
      headers: { 'X-Acting-As': agent.orgDid, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'rebind', version: 3, employeeDid: 'did:imajin:next' }),
    }));
  });
  it('reports refusal without claiming the assignment changed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const changed = vi.fn();
    render(<EmployeeRebind id={agent.id} version={3} onChanged={changed} />);
    fireEvent.change(screen.getByLabelText('Rebind to employee DID'), { target: { value: 'did:imajin:next' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rebind employee' }));
    await screen.findByRole('alert');
    expect(changed).not.toHaveBeenCalled();
  });
});
