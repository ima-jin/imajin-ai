// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BoxTailnetControl, type TailnetView } from '../box-tailnet-control';
import { tailnetPolicyFix } from '../../../../../deploy/owner-box/tailnet-contract.mjs';

vi.mock('@imajin/ui/server', () => ({ getActingAsHeaders: () => ({ 'x-acting-as': 'did:imajin:fixture-owner' }) }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const ready: TailnetView = { configured: true, config: { tailnet: 'fixture.example', tag: 'tag:fixture-box' },
  observation: { payload: { joined: true, tagApplied: true, ips: ['100.100.1.2'],
    dnsName: 'box.fixture.ts.net.', sshdListening: true } },
  check: { status: 'pending', verification: 'owner-confirmed', locallyReady: true,
    observationId: `tnobs_${'a'.repeat(32)}`, confirmedAt: null, fix: tailnetPolicyFix('tag:fixture-box') } };
async function setup(view: TailnetView = { configured: false }, status = 201) {
  let current = structuredClone(view);
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      if (String(url).endsWith('/confirm') && status < 300) current = { ...ready, check: { ...ready.check!, status: 'passed' } };
      return Response.json({}, { status });
    }
    return Response.json(current);
  });
  render(<BoxTailnetControl instanceId="inst_ui" ownerDid="did:imajin:fixture-owner"
    transport={{ fetch, readKey: () => { throw new Error('not needed'); } }} />);
  fireEvent.click(screen.getByText('Tailnet access'));
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  return fetch;
}
async function fill() {
  fireEvent.change(await screen.findByLabelText('Tailnet name (exact name shown by Tailscale)'), { target: { value: 'fixture.example' } });
  fireEvent.change(screen.getByLabelText('Box tag'), { target: { value: 'tag:fixture-box' } });
  fireEvent.change(screen.getByLabelText('Tailnet auth key'), { target: { value: 'synthetic-ui-value-not-a-provider-key' } });
  fireEvent.click(screen.getByLabelText('This enrollment key applies the box tag above.'));
  fireEvent.click(screen.getByLabelText('This key is pre-authorized (pre-approved).'));
}

it('uses a password field, requires both attestations, posts only to the kernel under acting identity and clears the input', async () => {
  const fetch = await setup();
  const field = await screen.findByLabelText('Tailnet auth key') as HTMLInputElement;
  expect(field.type).toBe('password');
  const tagPattern = (screen.getByLabelText('Box tag') as HTMLInputElement).pattern;
  expect(new RegExp(`^(?:${tagPattern})$`, 'v').test('tag:fixture-box')).toBe(true);
  expect((screen.getByRole('button', { name: 'Seal tailnet key' }) as HTMLButtonElement).disabled).toBe(true);
  await fill();
  fireEvent.click(screen.getByRole('button', { name: 'Seal tailnet key' }));
  await screen.findByText(/Sealed in the kernel vault/);
  const [url, init] = fetch.mock.calls.find(([, options]) => options?.method === 'POST')!;
  expect(url).toBe('/auth/api/agents/instances/inst_ui/tailnet');
  expect(init!.headers).toMatchObject({ 'x-acting-as': 'did:imajin:fixture-owner' });
  expect(JSON.parse(init!.body as string)).toMatchObject({ tailnet: 'fixture.example', tag: 'tag:fixture-box',
    tagged: true, preauthorized: true });
  expect(screen.queryByLabelText('Tailnet auth key')).toBeNull();
  expect(localStorage).toHaveLength(0);
});

it.each([403, 409, 503])('clears the secret on refusal %s without rendering provider diagnostics', async status => {
  await setup({ configured: false }, status);
  await fill();
  fireEvent.click(screen.getByRole('button', { name: 'Seal tailnet key' }));
  await screen.findByText(/Sealing refused/);
  expect((screen.getByLabelText('Tailnet auth key') as HTMLInputElement).value).toBe('');
  expect(document.body.textContent).not.toContain('synthetic-ui-value');
});

it('shows observations and exact owner rule while requiring explicit confirmation, not a fake probe', async () => {
  const fetch = await setup(ready, 200);
  await screen.findByText(/Pending — owner confirmation required/);
  expect(screen.getByText(/Joined: yes/)).toBeTruthy();
  expect(screen.getByText(/MagicDNS: box.fixture.ts.net/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Open your Tailscale access controls' }).getAttribute('href')).toBe('https://login.tailscale.com/admin/acls');
  expect(document.querySelector('pre')?.textContent).toBe(ready.check!.fix.snippet);
  fireEvent.click(screen.getByRole('button', { name: 'I can connect' }));
  await screen.findByText(/Passed — owner-confirmed/);
  const [url, init] = fetch.mock.calls.find(([url]) => String(url).endsWith('/confirm'))!;
  expect(url).toContain('/tailnet/confirm');
  expect(JSON.parse(init!.body as string)).toEqual({ observationId: ready.check!.observationId });
  expect(fetch.mock.calls.every(([url]) => String(url).startsWith('/auth/api/'))).toBe(true);
});

it('disables confirmation without a fresh SSH listener and never marks a refused confirmation passed', async () => {
  await setup({ ...ready, check: { ...ready.check!, locallyReady: false } });
  const button = await screen.findByRole('button', { name: 'I can connect' }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  cleanup();
  await setup(ready, 409);
  fireEvent.click(await screen.findByRole('button', { name: 'I can connect' }));
  await screen.findByText(/Confirmation refused or stale/);
  expect(screen.queryByText(/Passed — owner-confirmed/)).toBeNull();
});
