// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessRecipients } from '../AccessRecipients';
import { EmailInvitePanel } from '../../connections/EmailInvitePanel';

vi.mock('@imajin/ui', () => ({
  ConnectionPicker: ({ onSelect, identityKey }: { onSelect: (person: { did: string }) => void; identityKey: string }) =>
    <button type="button" data-identity={identityKey} onClick={() => onSelect({ did: 'did:imajin:friend' })}>Choose Friend</button>,
}));
const manifest = { fair: '1.1', version: '1.1', access: { type: 'trust-graph' } };
const onManifest = vi.fn();
const row = { value: 'pending@example.org', name: 'pending@example.org', status: 'pending' };
function setup(post: Record<string, unknown> = {}, rows = [row]) {
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => ({
    ok: true, json: async () => init?.method === 'PATCH' ? { rows, fairManifest: manifest, ...post } : { recipients: rows },
  }));
  vi.stubGlobal('fetch', fetcher);
  render(<AccessRecipients assetId="asset_letter" currentDid="did:imajin:org" connectionsUrl="/connections/api/connections" onManifest={onManifest} />);
  return fetcher;
}
async function fill(value: string) {
  await screen.findByText('pending@example.org');
  fireEvent.change(screen.getByLabelText('Recipient'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('Access people rows', () => {
  it.each(['pending', 'claimed', 'opened'])('renders %s with people labels and DID only in the detail', async status => {
    setup({}, [{ value: 'pending@example.org', name: 'Recipient', status, did: 'did:imajin:recipient' } as typeof row]);
    expect(await screen.findByText(status)).toBeTruthy();
    expect(screen.getByText('Recipient').title).toBe('did:imajin:recipient');
    expect(screen.queryByText('did:imajin:recipient')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Recipient' }));
    await waitFor(() => expect(onManifest).toHaveBeenCalled());
  });
  it.each(['not-an-email', 'pending@example.org'])('shows an inline validation error for %s without mutation', async value => {
    const fetcher = setup();
    await fill(value);
    expect(screen.getByRole('alert').textContent).toMatch(/Invalid recipient|already has access/);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0);
  });
  it.each(['email', 'link'] as const)('adds an email with %s delivery and keeps a pending row', async delivery => {
    const invited = { email: 'fresh@example.org', delivery, emailSent: delivery === 'email', url: '/connections/invite/owner/code', code: 'code' };
    const fetcher = setup({ recipients: { invited: [invited], granted: [], revoked: [] } });
    await fill(invited.email);
    fireEvent.change(screen.getByLabelText('Invite delivery'), { target: { value: delivery } });
    fireEvent.change(screen.getByPlaceholderText('Add a personal message (optional)'), { target: { value: 'For you' } });
    fireEvent.click(screen.getByRole('button', { name: delivery === 'email' ? 'Send Invite' : 'Create link' }));
    await waitFor(() => expect(onManifest).toHaveBeenCalledWith(manifest));
    const call = fetcher.mock.calls.find(([, init]) => init?.method === 'PATCH')!;
    expect(JSON.parse(call[1]!.body as string)).toMatchObject({ source: 'recipients', recipient: invited.email, delivery, note: 'For you' });
    expect(screen.getByText('pending')).toBeTruthy();
    expect(screen.getByText(delivery === 'email' ? '✓ Invite sent successfully!' : /Invite created. Share this link/)).toBeTruthy();
  });
  it('shows a fallback link on email failure and copies it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    setup({ recipients: { invited: [{ delivery: 'email', emailSent: false, url: '/fallback', code: 'fallback' }] } });
    await fill('fresh@example.org');
    fireEvent.click(screen.getByRole('button', { name: 'Send Invite' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith('/fallback');
  });
  it('grants a connection directly in acting identity context', async () => {
    const fetcher = setup();
    await screen.findByText('pending');
    expect(screen.getByRole('button', { name: 'Choose Friend' }).dataset.identity).toBe('did:imajin:org');
    fireEvent.click(screen.getByRole('button', { name: 'Choose Friend' }));
    await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.body && JSON.parse(init.body as string).recipient === 'did:imajin:friend')).toBe(true));
    expect(screen.queryByPlaceholderText('Email address')).toBeNull();
  });
  it('reports server refusals inline', async () => {
    const fetcher = setup();
    await screen.findByText('pending');
    fetcher.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Sharing permission required' }) } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Choose Friend' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Sharing permission required');
  });
});

it('shared invite panel preserves Connections defaults and optional reset/cancel behavior', () => {
  const onSend = vi.fn(), onCancel = vi.fn();
  render(<EmailInvitePanel limitReached emailResult={{ type: 'error', message: 'Try again' }}
    inviteEmail="person@example.org" setInviteEmail={vi.fn()} emailNote="" setEmailNote={vi.fn()}
    sendingEmail={false} copiedCode={null} onSend={onSend} onCancel={onCancel} onReset={vi.fn()} onCopy={vi.fn()} />);
  expect(screen.queryByLabelText('Invite delivery')).toBeNull();
  expect(screen.getByText(/Invite limit reached/)).toBeTruthy();
  expect(screen.getByText('Try again')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Send Invite' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onSend).toHaveBeenCalledOnce();
  expect(onCancel).toHaveBeenCalledOnce();
});
