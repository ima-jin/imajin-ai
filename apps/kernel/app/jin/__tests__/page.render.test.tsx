// @vitest-environment jsdom
/**
 * Render the real JinPage panel composition, including App secrets and its
 * proposal handoff to the operator Inbox. Per-control behavior also has
 * focused panel tests; mocking panels here would miss an accidental unmount.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act, within } from '@testing-library/react';
import { installIntervalSpy } from './panel-test-support';
import { runLoop } from '@/src/lib/jin/__tests__/runs-fixture';
import { JinIdentityProvider } from '../personal-jin-scope';

// The nested UsageFeedPanel calls `useSearchParams`, which needs a Next
// router context that does not exist outside the app runtime.
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

const { default: JinPage } = await import('../page');

function installFetch() {
  const spy = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/auth/api/agents/mine') return Response.json({ employeeDid: 'did:imajin:personal', agents: [] });
    if (url === '/infer/v1/self?agents=1') return Response.json({ principalDid: 'did:imajin:personal', cards: [] });
    if (url === '/auth/api/agents/instances/cards') return Response.json({ principalDid: 'did:imajin:personal', cards: [] });
    if (url === '/jin/api/app-secrets') return new Response(null, { status: 403 });
    if (url.startsWith('/jin/api/events?')) return Response.json({ events: [], total: 0, limit: 50, offset: 0 });
    return { ok: true, status: 200, json: async () => ({ isOperator: false, approvals: [], entries: [] }) } as unknown as Response;
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.cookie = 'x-acting-as=; path=/; max-age=0';
  document.cookie = 'x-acting-for=; path=/; max-age=0';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('JinPage', () => {
  const personalOnlyPath = (url: string) => [
    '/infer/v1/self?agents=1', '/auth/api/agents/instances/cards',
    '/api/vault/mint/cards', '/api/vault/known-fields',
  ].includes(url) || /^\/jin\/api\/agents\/[^/]+\/keys$/.test(url);

  it.each(['server', 'localStorage', 'cookie'])('does not request personal cards, keys or vault metadata in org context (%s)', async source => {
    const ticks = installIntervalSpy();
    const fetchMock = installFetch();
    if (source === 'localStorage') localStorage.setItem('imajin:acting-as', 'did:imajin:artifact');
    if (source === 'cookie') document.cookie = 'x-acting-as=did:imajin:artifact; path=/';
    render(<JinIdentityProvider sessionDid="did:imajin:personal"
      actingDid={source === 'server' ? 'did:imajin:artifact' : 'did:imajin:personal'}>
      <JinPage />
    </JinIdentityProvider>);
    expect(screen.getByRole('region', { name: 'Personal Jin paused' }).textContent)
      .toContain("You're acting as did:imajin:artifact. Switch to yourself to see your Jin.");
    await act(async () => { ticks.forEach(tick => tick()); });
    expect(fetchMock.mock.calls.filter(([url]) => personalOnlyPath(url))).toEqual([]);
  });

  it.each(['imajin:acting-as-changed', 'storage'])('unmounts personal cards and nested key polling on org switch and restores them on return (%s)', async event => {
    const ticks = installIntervalSpy();
    const fetchMock = installFetch();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/infer/v1/self?agents=1') return Response.json({
        principalDid: 'did:imajin:personal', cards: [{
          name: 'Personal Jin', identity: {
            did: 'did:imajin:personal-jin', handle: 'personal-jin', kind: 'agent', tier: 'established', actAs: null,
          }, connectors: [], usableModels: [],
        }],
      });
      if (url.endsWith('/keys')) return Response.json({
        principalDid: 'did:imajin:personal', agentDid: 'did:imajin:personal-jin', own: [], org: { did: null, keys: [] }, turns: [],
      });
      return fallback(url, init);
    });
    render(<JinPage />);
    await screen.findByRole('article', { name: 'Identity card for Personal Jin' });
    await screen.findByText(/Viewing as: did:imajin:personal/);
    const count = () => fetchMock.mock.calls.filter(([url]) => personalOnlyPath(url)).length;
    const before = count();
    localStorage.setItem('imajin:acting-as', 'did:imajin:artifact');
    fireEvent(globalThis, event === 'storage' ? new StorageEvent('storage', { key: 'imajin:acting-as' }) : new Event(event));
    expect(screen.queryByRole('article', { name: 'Identity card for Personal Jin' })).toBeNull();
    await act(async () => { ticks.forEach(tick => tick()); });
    expect(count()).toBe(before);
    localStorage.removeItem('imajin:acting-as');
    fireEvent(globalThis, new Event('imajin:acting-as-changed'));
    await screen.findByRole('article', { name: 'Identity card for Personal Jin' });
    expect(count()).toBeGreaterThan(before);
    expect(screen.queryByRole('region', { name: 'Personal Jin paused' })).toBeNull();
  });

  it.each(['2026-12-14T23:59:59Z', '2026-12-15T00:00:00Z'])('keeps healthy app Sync in the operator-actions area and hands its pending proposal to the real Inbox (%s)', async now => {
    // Exercise the old fixture's expiry boundary without faking React/fetch timers.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(now));
    const base = installFetch();
    const fallback = base.getMockImplementation()!;
    let pendingCreatedAt: string | null = null;
    base.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/jin/api/app-secrets') {
        if (init?.method === 'POST') {
          expect(JSON.parse(String(init.body))).toEqual({ appDid: 'did:imajin:fixture-app', action: 'sync' });
          pendingCreatedAt = new Date().toISOString();
          return Response.json({ proposalId: 'fixture-sync', status: 'pending' });
        }
        return Response.json({ apps: [{
          appDid: 'did:imajin:fixture-app', slug: 'fixture-app', name: 'Fixture app',
          active: true, claimed: true,
          secrets: [
            { name: 'SESSION_SECRET', kind: 'random-32B', status: 'active', timeline: [] },
            { name: 'NEW_SECRET', kind: 'random-32B', status: 'missing', timeline: [] },
            { name: 'OPERATOR_VALUE', kind: 'operator-supplied', status: 'missing', timeline: [] },
          ],
        }] });
      }
      if (url === '/jin/api/grants') return Response.json({ isOperator: true, grants: [] });
      if (url === '/jin/api/operator-approvals?view=acting') return Response.json({
        isOperator: true, approvals: pendingCreatedAt ? [{
          proposalId: 'fixture-sync', source: 'apps', kind: 'apps:secrets-sync',
          summary: 'Sync Fixture app manifest secrets', status: 'pending', keysTouched: [],
          detail: { appDid: 'did:imajin:fixture-app', secrets: [{ name: 'SYNCED_SECRET', kind: 'random-32B' }] },
          // Sync just staged this proposal; a fixed calendar date eventually expires.
          decision: null, createdAt: pendingCreatedAt,
        }] : [],
      });
      return fallback(url);
    });
    render(<JinPage />);
    const panel = await screen.findByRole('region', { name: 'App secrets' });
    expect(panel.parentElement?.tagName).toBe('MAIN');
    expect(panel.getAttribute('data-needs-action')).toBe('true');
    await waitFor(() => expect(panel.querySelector('details')!.open).toBe(true));
    for (const name of ['Generate', 'Set', 'Rotate', 'Revoke']) {
      expect(within(panel).getByRole('button', { name })).toBeDefined();
    }
    // All audited runtime "on /jin → Grants" recovery instructions have a real target.
    expect(await screen.findByRole('region', { name: 'Grants' })).toBeDefined();
    fireEvent.click(within(panel).getByRole('button', { name: 'Sync manifest secrets' }));
    const link = await within(panel).findByRole('link', { name: 'Review proposal' });
    await waitFor(() => {
      const approval = document.getElementById('approval-fixture-sync')!;
      expect(approval).not.toBeNull();
      expect(approval.textContent).toContain('Sync Fixture app manifest secrets');
      expect(approval.textContent).toContain('pending');
      expect(approval.textContent).toContain('SYNCED_SECRET (random-32B)');
      expect(approval.textContent).not.toContain('invalid snapshot');
      expect(approval.closest('section')?.getAttribute('aria-label')).toBe('Inbox');
      expect(link.getAttribute('href')).toBe(`#${approval.id}`);
    });
    expect(base.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('prioritizes Sync even when every registered secret is healthy', async () => {
    const base = installFetch();
    const fallback = base.getMockImplementation()!;
    base.mockImplementation(async (url: string) => url === '/jin/api/app-secrets' ? Response.json({ apps: [{
      appDid: 'did:imajin:fixture-app', slug: 'fixture-app', name: 'Healthy fixture app',
      active: true, claimed: true,
      secrets: [{ name: 'SESSION_SECRET', kind: 'random-32B', status: 'active', timeline: [] }],
    }] }) : fallback(url));
    render(<JinPage />);
    const panel = await screen.findByRole('region', { name: 'App secrets' });
    expect(panel.getAttribute('data-needs-action')).toBe('true');
    expect(panel.querySelector('details')!.open).toBe(true);
    expect(within(panel).getByRole('button', { name: 'Sync manifest secrets' })).toBeDefined();
  });

  it.each([401, 403])('does not mount the App secrets card when the metadata gate refuses (%s)', async status => {
    const base = installFetch();
    const fallback = base.getMockImplementation()!;
    base.mockImplementation(async (url: string) => url === '/jin/api/app-secrets'
      ? new Response(null, { status }) : fallback(url));
    render(<JinPage />);
    await act(async () => {});
    expect(base).toHaveBeenCalledWith('/jin/api/app-secrets', { credentials: 'include' });
    expect(screen.queryByRole('region', { name: 'App secrets' })).toBeNull();
  });

  it.each(['http', 'network', 'json', 'malformed'])('shows metadata failure in the operator-actions area (%s)', async failure => {
    const base = installFetch();
    const fallback = base.getMockImplementation()!;
    base.mockImplementation(async (url: string) => {
      if (url !== '/jin/api/app-secrets') return fallback(url);
      if (failure === 'network') throw new Error('offline');
      if (failure === 'http') return new Response(null, { status: 503 });
      if (failure === 'json') return new Response('not json');
      return Response.json({ apps: [null] });
    });
    render(<JinPage />);
    const error = await screen.findByText('App-secret metadata unavailable.');
    const panel = error.closest('section')!;
    expect(panel.getAttribute('aria-label')).toBe('App secrets');
    expect(panel.parentElement?.tagName).toBe('MAIN');
    expect(panel.getAttribute('data-needs-action')).toBe('true');
    expect(panel.querySelector('details')!.open).toBe(true);
    expect(within(panel).queryAllByRole('button')).toHaveLength(0);
  });

  it('puts pending approvals and failed runs first while healthy sections stay one click away', async () => {
    const base = installFetch();
    const fallback = base.getMockImplementation()!;
    base.mockImplementation(async (url: string) => {
      if (url === '/jin/api/runs') return Response.json({
        isOperator: true, page: { loops: [runLoop({ state: 'failed', summary: 'Failed build needs review' })], nextCursor: null },
      });
      if (url === '/api/loops/surfaces') return Response.json({ conflicts: [] });
      if (url === '/jin/api/runs/loop-1' || url === '/jin/api/runs/horizon-status') return Response.json({
        isOperator: true, lastStepEventAt: null,
        detail: { horizon: { steps: [], depth: 0, targetDepth: 12 } }, commandTarget: { available: false },
      });
      if (url === '/jin/api/operator-approvals?view=acting') return Response.json({
        isOperator: true, approvals: [{
          proposalId: 'pending-summary', source: 'system-agent', kind: 'system-agent:restart',
          summary: 'Pending restart needs approval', status: 'pending', keysTouched: [],
          detail: null, decision: null, createdAt: new Date().toISOString(),
        }],
      });
      return fallback(url);
    });
    const { container } = render(<JinPage />);
    await screen.findAllByText('Pending restart needs approval');
    await screen.findByText('Failed build needs review');
    const failure = screen.getByText('Failed build needs review');
    expect(failure.compareDocumentPosition(screen.getByTestId('blocked-on-you')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const main = container.querySelector('main')!;
    const sections = [...main.querySelectorAll(':scope > section')];
    expect(sections[0].getAttribute('aria-label')).toBe('Inbox');
    expect(sections[1].getAttribute('aria-label')).toBe('Runs');
    expect(main.className).toContain('[&>section[data-needs-action=true]]:order-1');
    for (const section of sections) {
      expect(section.querySelector('details')!.open).toBe(section.getAttribute('data-needs-action') === 'true');
    }
    const record = screen.getByTestId('record-panel');
    expect(record.querySelector('details')!.open).toBe(false);
    fireEvent.click(record.querySelector('summary')!);
    expect(record.querySelector('details')!.open).toBe(true);
    expect(screen.getByText('No matching events.')).toBeDefined();
  });

  function installActingInbox() {
    localStorage.setItem('imajin:acting-as', 'did:imajin:org');
    const card = {
      proposalId: 'restart-personal', source: 'system-agent', kind: 'system-agent:restart',
      summary: 'Personal gateway restart', status: 'pending', keysTouched: [],
      detail: null, decision: null, createdAt: new Date().toISOString(),
    };
    let pending = 0;
    let approved = false;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/infer/v1/self?agents=1') return Response.json({ principalDid: 'did:imajin:org', cards: [] });
      let data: object = { isOperator: false, approvals: [], entries: [] };
      if (url.startsWith('/jin/api/events?')) {
        const org = Boolean(localStorage.getItem('imajin:acting-as'));
        return Response.json({ events: [{
          id: org ? 'org-record' : 'personal-record', kind: 'person',
          who: org ? 'did:imajin:org-record-actor' : 'did:imajin:personal-record-actor',
          action: 'test.event', service: 'kernel', createdAt: '2026-10-21T00:00:00Z',
        }], total: 1, limit: 50, offset: 0 });
      }
      if (url === '/auth/api/session/act-as') {
        expect(JSON.parse(String(init?.body))).toEqual({ did: null });
        return { ok: true, json: async () => ({ ok: true }) } as Response;
      }
      if (url === '/jin/api/operator-approvals/restart-personal/decision') {
        expect(localStorage.getItem('imajin:acting-as')).toBeNull();
        expect(JSON.parse(String(init?.body))).toEqual({ decision: 'approve' });
        approved = true;
      }
      if (url === '/jin/api/operator-approvals?view=acting') {
        data = localStorage.getItem('imajin:acting-as') ? {
          isOperator: true, approvals: [],
          actAs: { sessionDid: 'did:imajin:ryan', actingDid: 'did:imajin:org' },
          personalInbox: { pending, handle: 'ryan' },
        } : { isOperator: true, actAs: null, approvals: [{ ...card, status: approved ? 'approved' : 'pending' }] };
      }
      return { ok: true, json: async () => data } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, setPending: (value: number) => { pending = value; } };
  }

  it('polls personal attention while keeping org cards isolated, switches once, lands on and approves the personal card', async () => {
    const timers = installIntervalSpy();
    const fixture = installActingInbox();
    const scroll = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll });
    render(<JinPage />);
    await screen.findByText('Inbox');
    expect(await screen.findByText('did:imajin:org-record-actor')).toBeDefined();
    expect(screen.queryByText('did:imajin:personal-record-actor')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Switch back' })).toBeNull();
    fixture.setPending(2);
    await act(async () => { timers.forEach(tick => tick()); });
    const button = await screen.findByRole('button', { name: 'Switch back' });
    expect(screen.getByRole('status').textContent).toContain('2 approvals waiting for you as @ryan');
    expect(screen.queryByText('Personal gateway restart')).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByText('did:imajin:personal-record-actor')).toBeDefined();
    expect(screen.queryByText('did:imajin:org-record-actor')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await screen.findByText('approved — pending apply');
    expect(fixture.fetchMock.mock.calls.filter(([url]) => url === '/auth/api/session/act-as')).toHaveLength(1);
    expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(screen.queryByRole('button', { name: 'Switch back' })).toBeNull();
    expect(document.cookie).not.toContain('x-acting-as=');
  });

  it.each(['http', 'network'])('keeps the acting identity and banner when switch fails (%s)', async failure => {
    const fixture = installActingInbox();
    fixture.setPending(1);
    render(<JinPage />);
    const button = await screen.findByRole('button', { name: 'Switch back' });
    expect(screen.getByRole('status').textContent).toContain('1 approval waiting');
    if (failure === 'http') fixture.fetchMock.mockResolvedValueOnce({ ok: false } as Response);
    else fixture.fetchMock.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button);
    await screen.findByText('Could not switch back. Try again.');
    expect(localStorage.getItem('imajin:acting-as')).toBe('did:imajin:org');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  });
  it('renders the header and mounts without throwing', async () => {
    installFetch();

    render(<JinPage />);

    expect(await screen.findByText('/jin')).toBeDefined();
    expect(screen.getByText('Agent identities and pending proposals — human approval surface')).toBeDefined();
  });
});
