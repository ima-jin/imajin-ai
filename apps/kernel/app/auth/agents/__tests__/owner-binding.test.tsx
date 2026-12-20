// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { crypto } from '@imajin/auth';
import OwnerBinding from '../owner-binding';
import { ownerBindingContent } from '@/src/lib/auth/agent-owner-binding-contract';
import { countersignedMessage } from '@/src/lib/notify/operator-countersign-fields';

const h = vi.hoisted(() => ({ acting: {} as Record<string, string> }));
vi.mock('@imajin/ui/server', () => ({ getActingAsHeaders: () => h.acting }));
const AGENT = 'did:imajin:existing-presence';
beforeEach(() => { localStorage.clear(); h.acting = {}; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

it.each([false, true])('signs the effective owner in org context = %s without sending private material', async org => {
  const ownerDid = org ? 'did:imajin:org' : 'did:imajin:human';
  if (org) h.acting = { 'x-acting-as': ownerDid };
  const keys = crypto.generateKeypair();
  localStorage.setItem('imajin_keypair', JSON.stringify(keys));
  const fetch = vi.fn().mockResolvedValue(Response.json({ state: 'bound' }));
  vi.stubGlobal('fetch', fetch);
  render(<OwnerBinding ownerDid={ownerDid} />);
  expect(screen.getByText(`Owner: ${ownerDid}`)).toBeDefined();
  expect((screen.getByLabelText('Existing harness') as HTMLSelectElement).style.colorScheme).toBe('dark');
  fireEvent.change(screen.getByLabelText('Agent or presence DID'), { target: { value: AGENT } });
  fireEvent.change(screen.getByLabelText('Existing harness'), { target: { value: 'nanoclaw' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign & bind owner' }));
  expect((await screen.findByRole('status')).textContent).toContain('Owner binding recorded');
  const [url, init] = fetch.mock.calls[0];
  const body = JSON.parse(init.body);
  expect(url).toBe('/auth/api/agents/owner-binding');
  expect(init.headers).toMatchObject(h.acting);
  expect(crypto.verifySync(body.operatorSignature.sig, countersignedMessage({
    contentHash: ownerBindingContent({ action: 'bind', agentDid: AGENT, ownerDid, harness: 'nanoclaw' }),
    decision: 'approve', decidedAt: body.decidedAt,
  }), keys.publicKey)).toBe(true);
  expect(init.body).not.toContain(keys.privateKey);
});
it('signs revocation explicitly and explains retained history', async () => {
  localStorage.setItem('imajin_keypair', JSON.stringify(crypto.generateKeypair()));
  const fetch = vi.fn().mockResolvedValue(Response.json({ state: 'revoked' }));
  vi.stubGlobal('fetch', fetch);
  render(<OwnerBinding ownerDid="did:imajin:human" />);
  fireEvent.change(screen.getByLabelText('Agent or presence DID'), { target: { value: AGENT } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign & revoke binding' }));
  expect((await screen.findByRole('status')).textContent).toContain('History retained');
  expect(JSON.parse(fetch.mock.calls[0][1].body).action).toBe('revoke');
});
it('disables invalid DIDs and fails closed without a local signing key', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(<OwnerBinding ownerDid="did:imajin:human" />);
  expect((screen.getByRole('button', { name: 'Sign & bind owner' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Agent or presence DID'), { target: { value: AGENT } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign & bind owner' }));
  expect((await screen.findByRole('alert')).textContent).toContain('owner signing key');
  expect(fetch).not.toHaveBeenCalled();
});
it.each([403, 409, 503])('shows a server refusal at %s without success', async status => {
  localStorage.setItem('imajin_keypair', JSON.stringify(crypto.generateKeypair()));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'Binding refused' }, { status })));
  render(<OwnerBinding ownerDid="did:imajin:human" />);
  fireEvent.change(screen.getByLabelText('Agent or presence DID'), { target: { value: AGENT } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign & bind owner' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Binding refused');
  expect(screen.queryByRole('status')).toBeNull();
});
