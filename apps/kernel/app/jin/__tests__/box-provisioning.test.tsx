// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BoxProvisioningCard } from '../box-provisioning-card';
import { BoxProvisioningPanel } from '../box-provisioning-panel';
import { ownerBoxView } from '@/src/lib/cards/owner-box';
import { boxFixture, boxOwner } from '@/src/lib/cards/__tests__/owner-box-fixture';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
const card = () => {
  const now = Date.now();
  return ownerBoxView({ ...boxFixture(now), now: now + 300_001 });
};

it('renders real owner page fixes, plain steps, explicit pending access and escaped template text', () => {
  const view = card();
  view.rows.push({ id: 'custom', label: '<script>not code</script>', status: 'Pending',
    fix: { who: 'Jin', action: 'unsupported.action' } });
  const { container } = render(<BoxProvisioningCard card={view} />);
  expect(screen.getByRole('article', { name: 'Provision Sample Box' })).toBeDefined();
  expect(screen.getByRole('link', { name: 'Open control' }).getAttribute('href')).toBe('/profile/edit');
  expect(screen.getAllByText(`Who: ${boxOwner}`)).not.toHaveLength(0);
  expect(screen.getByText('<script>not code</script>')).toBeDefined();
  expect(container.querySelector('script')).toBeNull();
  expect(screen.getByText(/template-declared checks and signed access events/)).toBeDefined();
  expect(screen.getByText(/Plain template step/)).toBeDefined();
  expect(screen.getAllByText(/no action available here/)).toHaveLength(2);
});

it.each([200, 403, 503])('dispatches only the existing redeploy under the acting human session (%s)', async status => {
  localStorage.setItem('imajin:acting-as', boxOwner);
  const request = vi.fn(async () => new Response(null, { status }));
  const changed = vi.fn(); globalThis.addEventListener('imajin:box-changed', changed);
  render(<BoxProvisioningCard card={card()} request={request} />);
  fireEvent.click(screen.getAllByRole('button', { name: 'Request install / redeploy' })[0]);
  const notice = await screen.findByRole('status');
  expect(request).toHaveBeenCalledWith('/auth/api/agents/instances/inst_samplebox/install', expect.objectContaining({
    method: 'POST', credentials: 'include', headers: { 'X-Acting-As': boxOwner, 'Content-Type': 'application/json' }, body: '{}',
  }));
  expect(notice.textContent).toContain(status === 200 ? 'Waiting for signed' : 'refused');
  expect(changed).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  globalThis.removeEventListener('imajin:box-changed', changed);
});

it('keeps install unavailable before encrypted exchange and mounts the existing claim control at its fix anchor', async () => {
  const view = card(); view.claim = 'unclaimed';
  view.rows[0] = { ...view.rows[0], status: 'Pending', fix: { who: 'owner', href: '#box-claim-inst_samplebox' } };
  const fetch = vi.fn(async () => Response.json({ instances: [{ ...view.instance, target: 'owner-box' }] }));
  vi.stubGlobal('fetch', fetch);
  render(<BoxProvisioningCard card={view} />);
  expect((screen.getAllByRole('button', { name: 'Request install / redeploy' })[0] as HTMLButtonElement).disabled).toBe(true);
  const form = await screen.findByRole('form', { name: 'Approve owner box' });
  expect(form.closest('#box-claim-inst_samplebox')).not.toBeNull();
  expect(screen.getAllByRole('link', { name: 'Open control' })[0].getAttribute('href')).toBe('#box-claim-inst_samplebox');
});

it('refreshes on timer, focus, successful controls and manual refresh; clears old-org data before an identity reload', async () => {
  let timer: (() => void) | undefined;
  const interval = globalThis.setInterval.bind(globalThis);
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, delay: number) => {
    if (delay === 10_000) { timer = fn; return -1; }
    return interval(fn, delay);
  }) as typeof setInterval);
  vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});
  let data = { principalDid: boxOwner, cards: [card()] };
  let release: ((response: Response) => void) | undefined;
  const fetch = vi.fn(async () => Response.json(data));
  vi.stubGlobal('fetch', fetch);
  const { unmount } = render(<BoxProvisioningPanel />);
  await screen.findByRole('article');
  expect(fetch.mock.calls).toHaveLength(1);
  await act(async () => { timer?.(); });
  await act(async () => { globalThis.dispatchEvent(new Event('focus')); });
  await act(async () => { globalThis.dispatchEvent(new Event('imajin:box-changed')); });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh box cards' }));
  await waitFor(() => expect(fetch.mock.calls).toHaveLength(5));
  fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await act(async () => { globalThis.dispatchEvent(new Event('imajin:acting-as-changed')); });
  expect(screen.queryByRole('article')).toBeNull();
  data = { principalDid: 'did:imajin:other-business', cards: [] };
  await act(async () => { release?.(Response.json(data)); });
  expect(await screen.findByText(/No owner-box OpenClaw instances/)).toBeDefined();
  unmount();
  expect(globalThis.clearInterval).toHaveBeenCalled();
});

it.each([401, 403, 503, 'network', 'malformed'])('never preserves ready cards after failed metadata (%s)', async status => {
  const fetch = vi.fn(async () => {
    if (status === 'network') throw new Error('offline');
    return status === 'malformed' ? Response.json({ cards: {} }) : new Response(null, { status: Number(status) });
  });
  vi.stubGlobal('fetch', fetch);
  render(<BoxProvisioningPanel />);
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  if (status === 401 || status === 403) await act(async () => {});
  else expect(await screen.findByRole('alert')).toBeDefined();
  expect(screen.queryByRole('article')).toBeNull();
});

it('removes old readiness when the bounded refresh times out', async () => {
  const timeout = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ principalDid: boxOwner, cards: [card()] }));
  vi.stubGlobal('fetch', fetch);
  render(<BoxProvisioningPanel />);
  await screen.findByRole('article');
  fetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Timed out', 'TimeoutError')));
  }));
  await act(async () => { globalThis.dispatchEvent(new Event('focus')); });
  await act(async () => { timeout.abort(); });
  expect(await screen.findByRole('alert')).toBeDefined();
  expect(screen.queryByRole('article')).toBeNull();
  expect(AbortSignal.timeout).toHaveBeenCalledWith(8000);
});

it('mounts on the real jin page and receives the acting header', async () => {
  localStorage.setItem('imajin:acting-as', boxOwner);
  const fetch = vi.fn(async () => Response.json({ principalDid: boxOwner, cards: [card()] }));
  vi.stubGlobal('fetch', fetch);
  render(<BoxProvisioningPanel />);
  const region = await screen.findByRole('region', { name: 'Owner-box provisioning' });
  expect(within(region).getByRole('article')).toBeDefined();
  expect(fetch).toHaveBeenCalledWith('/auth/api/agents/instances/cards', expect.objectContaining({
    cache: 'no-store', credentials: 'include', headers: { 'X-Acting-As': boxOwner },
  }));
});
