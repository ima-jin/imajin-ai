// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConnector } from '@/src/lib/kernel/connector-registry';
import { ActingConnectorDetail } from '../ActingConnectorDetail';

const state = vi.hoisted(() => ({ acting: null as string | null }));
vi.mock('@imajin/ui/server', () => ({ getActingAs: () => state.acting }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
const ORG = 'did:imajin:artifact';
const STATUS = '/mcp/api/scope-manifest';
const DISCONNECT = '/mcp/api/disconnect';
const entry = getConnector('mcp')!;
const toggle = () => screen.getByRole('checkbox', { name: /Read your media assets/ }) as HTMLInputElement;
const grants = new Map<string | null, string[]>();
const session = { scope: 'actor', subtype: 'human' };

function status(scopes: string[]) {
  return Response.json({ manifestAssetId: 'manifest', activeScopes: scopes, validScopes: ['media:read', 'discovery:read'] });
}
function transport() {
  return vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/auth/api/session') return Response.json(session);
    if (url.startsWith('/connections/api/connectors/')) return Response.json({
      ownerDid: 'did:personal', connections: [],
    });
    if (url.startsWith('/auth/api/grants/slot-references')) return Response.json({
      ownerDid: 'did:personal', grants: [],
    });
    const did = new Headers(options?.headers).get('x-acting-as');
    if (url === DISCONNECT) grants.set(did, []);
    else if (options?.method === 'POST') grants.set(did, JSON.parse(String(options.body)).scopes);
    return status(grants.get(did) ?? []);
  });
}
async function switchTo(did: string | null) {
  await act(async () => {
    state.acting = did;
    globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
  });
}
beforeEach(() => {
  state.acting = ORG;
  grants.clear();
  grants.set(null, ['discovery:read']);
  grants.set(ORG, ['media:read', 'discovery:read']);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('native MCP selected identity', () => {
  it.each([ORG, null])('binds status, toggles, revoke-all and refresh to %s', async did => {
    state.acting = did;
    const fetch = transport();
    vi.stubGlobal('fetch', fetch);
    render(<ActingConnectorDetail entry={entry} />);
    await screen.findByText('media:read');
    expect(toggle().checked).toBe(did === ORG);
    if (did) expect(screen.getByText(/Managing Imajin MCP for/).textContent).toContain(ORG);
    expect(screen.queryByRole('combobox', { name: 'Selected connection' }) !== null).toBe(!did);
    fireEvent.click(toggle());
    await waitFor(() => expect(toggle().checked).toBe(did !== ORG));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect Imajin MCP' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Disconnect Imajin MCP' })).toBeNull());
    const calls = fetch.mock.calls.filter(([url]) => url.startsWith('/mcp/api/'));
    expect(calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      [STATUS, 'GET'], [STATUS, 'POST'], [DISCONNECT, 'POST'], [STATUS, 'GET'],
    ]);
    for (const [, init] of calls) expect(new Headers(init?.headers).get('x-acting-as')).toBe(did);
    expect(grants.get(did)).toEqual([]);
    expect(grants.get(did ? null : ORG)).toEqual(did ? ['discovery:read'] : ['media:read', 'discovery:read']);
  });

  it.each(['agent', 'presence', 'unavailable', 'network'])('does not read grants or expose controls for %s session context', async subtype => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (subtype === 'network') throw new TypeError('Session unavailable');
      return subtype === 'unavailable' ? Response.json({}, { status: 503 }) : Response.json({ scope: 'actor', subtype });
    }));
    render(<ActingConnectorDetail entry={entry} />);
    expect((await screen.findByRole('alert')).textContent).toContain('direct human org-admin');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([403, 503])('does not fall back to personal grants when org status returns %s', async code => {
    const fetch = transport();
    fetch.mockImplementation(async url => url === '/auth/api/session'
      ? Response.json(session) : Response.json({ error: 'Unavailable' }, { status: code }));
    vi.stubGlobal('fetch', fetch);
    render(<ActingConnectorDetail entry={entry} />);
    await screen.findByText(/Could not load status/);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(fetch.mock.calls[1][1]).toMatchObject({ headers: { 'X-Acting-As': ORG } });
  });

  it('ignores an old status response after switching orgs and back to personal', async () => {
    let finish!: (response: Response) => void;
    const fetch = transport();
    fetch.mockImplementationOnce(async () => Response.json(session));
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    vi.stubGlobal('fetch', fetch);
    render(<ActingConnectorDetail entry={entry} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const oldSignal = fetch.mock.calls[1][1]?.signal;
    await switchTo('did:imajin:other-org');
    await screen.findByText('media:read');
    expect(toggle().checked).toBe(false);
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => finish(status(['media:read'])));
    expect(toggle().checked).toBe(false);
    await switchTo(null);
    await screen.findByText('media:read');
    expect(toggle().checked).toBe(false);
    expect(document.body.textContent).not.toContain(ORG);
  });

  it.each([
    ['toggle', ORG], ['disconnect', ORG], ['toggle', null], ['disconnect', null],
  ])('never refreshes or leaks a late %s from %s into the next identity', async (operation, from) => {
    state.acting = from;
    const to = from ? null : ORG;
    let finish!: (response: Response) => void;
    const fetch = transport();
    vi.stubGlobal('fetch', fetch);
    render(<ActingConnectorDetail entry={entry} />);
    await screen.findByText('media:read');
    const respond = transport();
    fetch.mockImplementation((url, init) => {
      if ((url === STATUS && init?.method === 'POST') || url === DISCONNECT) {
        return new Promise(resolve => { finish = resolve; });
      }
      return respond(url, init);
    });
    if (operation === 'toggle') fireEvent.click(toggle());
    else fireEvent.click(screen.getByRole('button', { name: 'Disconnect Imajin MCP' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    await switchTo(to);
    await screen.findByText('media:read');
    const count = fetch.mock.calls.length;
    await act(async () => finish(status(['media:read'])));
    expect(toggle().checked).toBe(to === ORG);
    expect(fetch).toHaveBeenCalledTimes(count);
    expect(grants.get(to)).toEqual(to ? ['media:read', 'discovery:read'] : ['discovery:read']);
  });
});
