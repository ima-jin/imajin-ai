// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import ConnectionsPage from '../page';

vi.mock('@imajin/ui/server', () => ({
  getActingAs: () => localStorage.getItem('imajin:acting-as'),
  getActingAsHeaders: () => {
    const did = localStorage.getItem('imajin:acting-as');
    return did ? { 'X-Acting-As': did } : {};
  },
}));

const orgDid = 'did:imajin:org';
const agentListPath = '/infer/v1/self?agents=1';
const orgError = 'Unable to load organization service keys.';
const agentError = 'Agent list unavailable.';

function deferred() {
  let resolve!: (response: Response) => void;
  const response = new Promise<Response>(done => { resolve = done; });
  return { response, resolve };
}

function install(agents: Promise<Response>, group: Promise<Response> = Promise.resolve(Response.json({}))) {
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/auth/api/session') return Response.json({ scope: 'actor', subtype: 'human' });
    if (url === agentListPath) return agents;
    if (url.startsWith('/auth/api/identity/')) {
      const did = decodeURIComponent(url.slice('/auth/api/identity/'.length));
      return Response.json({ did, scope: did === orgDid ? 'business' : 'actor' });
    }
    if (url.startsWith('/auth/api/groups/')) return group;
    return Response.json({ routes: [], activeScopes: [], connections: [], grants: [] });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('independent connector error regions', () => {
  it.each(['agent', 'personal'])('keeps an agent-list failure local when acting as %s', async kind => {
    localStorage.setItem('imajin:acting-as', `did:imajin:${kind}`);
    const fetch = install(Promise.resolve(Response.json({}, { status: 503 })));
    await act(async () => { render(<ConnectionsPage />); });
    const region = screen.getByRole('region', { name: 'Agent keys' });
    expect(within(region).getByRole('status').textContent).toBe(agentError);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Org service keys' })).toBeNull();
    expect(fetch.mock.calls.some(([url]) => /\/groups\/|\/org-held/.test(String(url)))).toBe(false);
  });

  it.each(['agents-first', 'org-first'])('preserves both failure messages independently: %s', async order => {
    localStorage.setItem('imajin:acting-as', orgDid);
    const agents = deferred();
    const group = deferred();
    const fetch = install(agents.response, group.response);
    render(<ConnectionsPage />);
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).startsWith('/auth/api/groups/'))).toBe(true));
    const failAgents = () => agents.resolve(Response.json({}, { status: 503 }));
    const failOrg = () => group.resolve(Response.json({}, { status: 503 }));
    if (order === 'agents-first') {
      await act(async () => { failAgents(); });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(within(screen.getByRole('region', { name: 'Agent keys' })).getByRole('status').textContent).toBe(agentError);
      await act(async () => { failOrg(); });
    } else {
      await act(async () => { failOrg(); });
      expect((await screen.findByRole('alert')).textContent).toBe(orgError);
      await act(async () => { failAgents(); });
    }
    const orgRegion = screen.getByRole('region', { name: 'Org service keys' });
    const agentRegion = screen.getByRole('region', { name: 'Agent keys' });
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(within(orgRegion).getByRole('alert').textContent).toBe(orgError);
    expect(within(agentRegion).queryByRole('alert')).toBeNull();
    expect(within(agentRegion).getByRole('status').textContent).toBe(agentError);
    expect(orgRegion.contains(screen.getByText(agentError))).toBe(false);
  });

  it('clears the local failure after switching identity to an empty, valid agent list', async () => {
    localStorage.setItem('imajin:acting-as', 'did:imajin:agent');
    const fetch = install(Promise.resolve(Response.json({}, { status: 503 })));
    render(<ConnectionsPage />);
    const region = await screen.findByRole('region', { name: 'Agent keys' });
    expect(within(region).getByRole('status').textContent).toBe(agentError);
    fetch.mockImplementation(async () => Response.json({ principalDid: 'did:imajin:personal', cards: [] }));
    await act(async () => {
      localStorage.removeItem('imajin:acting-as');
      globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
    });
    expect(screen.queryByRole('region', { name: 'Agent keys' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
