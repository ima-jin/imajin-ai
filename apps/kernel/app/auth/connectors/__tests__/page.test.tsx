// @vitest-environment jsdom
/**
 * Connections landing grid tests (#1604).
 *
 * `deriveConnected` read only `tokenSealed`, so Gemini (`keySealed`) and Warp
 * (`secretSealed`) rendered "Not connected" on this page with a credential
 * actually sealed — the same normalisation gap that made the detail view render
 * "Coming soon". These tests pin the per-connector flag names.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, within, act, waitFor } from '@testing-library/react';
import ConnectionsPage from '../page';

// next/link needs an app-router context that does not exist outside the Next
// runtime; the grid only uses it to navigate to the detail route.
vi.mock('next/link', () => ({
  default: ({ href, children }: Readonly<{ href: string; children: React.ReactNode }>) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock('@imajin/ui/server', () => ({
  getActingAs: () => localStorage.getItem('imajin:acting-as'),
  getActingAsHeaders: () => {
    const did = localStorage.getItem('imajin:acting-as');
    return did ? { 'X-Acting-As': did } : {};
  },
}));

type StatusBody = Record<string, unknown>;

function jsonResponse(body: StatusBody, ok = true): Response {
  return { ok, status: ok ? 200 : 401, json: async () => body } as unknown as Response;
}

/** Signed-in session plus a status body per connector endpoint. */
function installFetch(bodies: Record<string, StatusBody | Promise<StatusBody>>, sessionOk = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/auth/api/session') return jsonResponse({}, sessionOk);
      return jsonResponse(await (bodies[url] ?? {}), url in bodies);
    }),
  );
}

/** Wait for the settled pill inside a given connector's card, not just the card. */
async function pillFor(name: string, text: string): Promise<HTMLElement> {
  const heading = await screen.findByText(name);
  const card = heading.closest('a');
  if (!card) throw new Error(`no card found for ${name}`);
  return within(card).findByText(text);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('connector status pills', () => {
  it('uses a collapsed Anthropic summary with a directly reachable configure action', async () => {
    installFetch({ '/anthropic/api/scope-manifest': { keySealed: true } });
    render(<ConnectionsPage />);
    const card = await screen.findByRole('region', { name: 'Anthropic Claude' });
    await within(card).findByText('● Connected');
    expect(card.querySelector('details')?.open).toBe(false);
    expect(within(card).getByRole('link', { name: 'Configure' }).getAttribute('href')).toBe('/auth/connectors/anthropic');
  });

  it('opens the Anthropic summary when its status cannot be read', async () => {
    installFetch({});
    render(<ConnectionsPage />);
    const card = await screen.findByRole('region', { name: 'Anthropic Claude' });
    await within(card).findByText('Unavailable');
    await waitFor(() => expect(card.querySelector('details')?.open).toBe(true));
  });

  it('reports Gemini connected from `keySealed`', async () => {
    let resolveStatus!: (body: StatusBody) => void;
    const status = new Promise<StatusBody>((resolve) => { resolveStatus = resolve; });
    installFetch({ '/gemini/api/scope-manifest': status });

    render(<ConnectionsPage />);

    expect(await pillFor('Google Gemini', 'Checking…')).toBeDefined();
    resolveStatus({ activeScopes: [], keySealed: true });
    expect(await pillFor('Google Gemini', '● Connected')).toBeDefined();
  });

  it('reports Warp connected from `secretSealed`', async () => {
    installFetch({ '/warp/api/scope-manifest': { activeScopes: [], secretSealed: true } });

    render(<ConnectionsPage />);

    expect(await pillFor('Warp Cloud Agents', '● Connected')).toBeDefined();
  });

  it('reports Discord connected from `tokenSealed`', async () => {
    installFetch({ '/discord/api/scope-manifest': { activeScopes: [], tokenSealed: true } });

    render(<ConnectionsPage />);

    expect(await pillFor('Discord', '● Connected')).toBeDefined();
  });

  it('reports a native connector connected from its active scopes, not a credential', async () => {
    installFetch({ '/mcp/api/scope-manifest': { activeScopes: ['media:read'] } });

    render(<ConnectionsPage />);

    expect(await pillFor('Imajin MCP', '● Connected')).toBeDefined();
  });

  it('reports not connected when nothing is sealed', async () => {
    installFetch({ '/gemini/api/scope-manifest': { activeScopes: [], keySealed: false } });

    render(<ConnectionsPage />);

    expect(await pillFor('Google Gemini', '○ Not connected')).toBeDefined();
  });

  it('reports an unreachable status endpoint as unavailable', async () => {
    installFetch({});

    render(<ConnectionsPage />);

    expect(await pillFor('Google Gemini', 'Unavailable')).toBeDefined();
  });
});

describe('acting identity context', () => {
  const orgDid = 'did:imajin:artifact';
  const actorDid = 'did:imajin:admin';
  function orgFetch(subtype?: string, actingScope = 'business', groupOk = true) {
    const actingSubtype = localStorage.getItem('imajin:acting-as')?.endsWith(':personal') ? 'human' : 'agent';
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/auth/api/session') return jsonResponse({ scope: 'actor', subtype, name: 'Personal name', handle: 'personal' });
      if (url.startsWith('/auth/api/identity/')) return jsonResponse({
        did: localStorage.getItem('imajin:acting-as'), scope: actingScope, subtype: actingSubtype,
      });
      if (url === '/infer/v1/models/usable?explain=1') {
        const actingDid = localStorage.getItem('imajin:acting-as');
        return jsonResponse({ routes: [{
          kind: actingDid ? 'C' : 'own',
          billedPrincipal: { did: actingDid ?? actorDid, handle: actingDid ? 'artifact' : 'personal' },
          card: { provider: 'anthropic', id: 'discovery-card', label: 'Discovery account', loaded: true },
          selectedModels: ['fixture-model'], usable: true,
          selectors: actingDid ? { actingAs: actingDid } : {},
        }] });
      }
      if (url.startsWith('/auth/api/groups/')) return jsonResponse({
        groupDid: orgDid, scope: 'business', name: 'Artifact', viewerRole: 'admin', viewerDid: actorDid,
        controllers: [{ controllerDid: actorDid, scope: 'actor', subtype: null, role: 'admin', allowedServices: null }],
      }, groupOk);
      if (url === '/connections/api/org-held') return jsonResponse({ connections: [] });
      if (url.startsWith('/connections/api/org-held/status?')) return jsonResponse({ connections: [] });
      if (url === '/auth/api/org-connections') return jsonResponse({ connections: [], suspensions: [], events: [] });
      return jsonResponse({ grants: [], activeScopes: [] });
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }
  it.each(['agent', 'personal'])('hides the org section and alert when acting as %s', async kind => {
    localStorage.setItem('imajin:acting-as', `did:imajin:${kind}`);
    const fetch = orgFetch('human', 'actor');
    await act(async () => { render(<ConnectionsPage />); });
    expect(screen.queryByRole('region', { name: 'Org service keys' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetch.mock.calls.some(([url]) => String(url).startsWith('/auth/api/identity/'))).toBe(true);
    expect(fetch.mock.calls.some(([url]) => /\/groups\/|\/org-held/.test(String(url)))).toBe(false);
  });
  it('shows the genuine org fetch failure on the landing page', async () => {
    localStorage.setItem('imajin:acting-as', orgDid);
    orgFetch('human', 'business', false);
    render(<ConnectionsPage />);
    expect((await screen.findByRole('alert')).textContent).toBe('Unable to load organization service keys.');
  });

  it('keeps the personal grid and does not call org routes in personal context', async () => {
    const fetch = orgFetch();
    render(<ConnectionsPage />);
    await screen.findByText('Anthropic Claude');
    expect(screen.queryByRole('region', { name: 'Org service keys' })).toBeNull();
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/org-held'))).toBe(false);
    expect(await screen.findByText('Billed to: @personal')).toBeDefined();
  });
  it.each([null, orgDid])('isolates native grid status during a switch from %s and ignores its late response', async from => {
    if (from) localStorage.setItem('imajin:acting-as', from);
    const to = from ? null : orgDid;
    const fetch = orgFetch('human');
    const original = fetch.getMockImplementation()!;
    const selected: (string | null)[] = [];
    let finish!: (body: StatusBody) => void;
    fetch.mockImplementation(async (input: RequestInfo | URL, options?: RequestInit) => {
      if (String(input) !== '/mcp/api/scope-manifest') return original(input);
      const did = new Headers(options?.headers).get('x-acting-as');
      selected.push(did);
      if (selected.length === 1) return jsonResponse(await new Promise<StatusBody>(resolve => { finish = resolve; }));
      return jsonResponse({ activeScopes: did === from ? ['media:read'] : [] });
    });
    render(<ConnectionsPage />);
    await pillFor('Imajin MCP', 'Checking…');
    await act(async () => {
      if (to) localStorage.setItem('imajin:acting-as', to);
      else localStorage.removeItem('imajin:acting-as');
      globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
    });
    await pillFor('Imajin MCP', '○ Not connected');
    await act(async () => finish({ activeScopes: ['media:read'] }));
    expect(await pillFor('Imajin MCP', '○ Not connected')).toBeDefined();
    await act(async () => {
      if (from) localStorage.setItem('imajin:acting-as', from);
      else localStorage.removeItem('imajin:acting-as');
      globalThis.dispatchEvent(new Event('imajin:acting-as-changed'));
    });
    expect(await pillFor('Imajin MCP', '● Connected')).toBeDefined();
    expect(selected).toEqual([from, to, from]);
  });
  it('uses the org name and DID with controls on provider cards, not personal key links', async () => {
    localStorage.setItem('imajin:acting-as', orgDid);
    const fetch = orgFetch();
    render(<ConnectionsPage />);
    expect(await screen.findByText(/Keys held by Artifact/)).toBeDefined();
    expect(screen.queryByText(/Keys held by Personal name/)).toBeNull();
    const card = await screen.findByRole('article', { name: 'Anthropic Claude org service key' });
    expect(within(card).getByRole('button', { name: 'Load key' })).toBeDefined();
    expect(within(card).getByRole('region', { name: 'Anthropic Claude member grants' })).toBeDefined();
    const discovery = screen.getByRole('region', { name: 'Inference routes' });
    expect(await within(discovery).findByText('Billed to: @artifact')).toBeDefined();
    expect(within(discovery).getByText('C · Member grant')).toBeDefined();
    expect(within(discovery).getByText('Selected model: fixture-model')).toBeDefined();
    expect(card.closest('a')).toBeNull();
    expect(fetch.mock.calls.some(([url]) => String(url) === '/anthropic/api/scope-manifest')).toBe(false);
  });
  it('clears org UI when the active identity returns to personal', async () => {
    localStorage.setItem('imajin:acting-as', orgDid);
    orgFetch();
    render(<ConnectionsPage />);
    await screen.findByText(/Keys held by Artifact/);
    act(() => {
      localStorage.removeItem('imajin:acting-as');
      globalThis.dispatchEvent(new CustomEvent('imajin:acting-as-changed'));
    });
    expect(screen.queryByRole('region', { name: 'Org service keys' })).toBeNull();
    expect(await screen.findByText('Anthropic Claude')).toBeDefined();
  });
  it.each(['agent', 'presence'])('keeps org cards status-only for a %s session', async subtype => {
    localStorage.setItem('imajin:acting-as', orgDid);
    const fetch = orgFetch(subtype);
    render(<ConnectionsPage />);
    const card = await screen.findByRole('article', { name: 'Anthropic Claude org service key' });
    expect(within(card).queryByRole('button')).toBeNull();
    expect(within(card).queryByLabelText(/write-only/)).toBeNull();
    expect(fetch.mock.calls.some(([url]) => String(url) === '/connections/api/org-held')).toBe(false);
  });
  it('handles a rejected session check without exposing controls', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    render(<ConnectionsPage />);
    await screen.findByText('Sign In');
    expect(screen.queryByRole('region', { name: 'Org service keys' })).toBeNull();
  });
});

describe('session gating', () => {
  it('asks an unauthenticated visitor to sign in instead of listing connectors', async () => {
    installFetch({}, false);

    render(<ConnectionsPage />);

    expect(await screen.findByText('Sign In')).toBeDefined();
    expect(screen.queryByText('Google Gemini')).toBeNull();
  });
});
