// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { crypto } from '@imajin/auth';
import { BoxClaimControl } from '../box-claim-control';
import { boxClaimContent } from '@/src/lib/auth/box-claim-contract';
import { countersignedMessage } from '@/src/lib/notify/operator-countersign-fields';

vi.mock('@imajin/ui/server', () => ({ getActingAsHeaders: () => ({ 'x-acting-as': 'did:imajin:business' }) }));
const instance = { instanceId: 'inst_ui', ownerDid: 'did:imajin:business', agentDid: 'did:imajin:agent', target: 'owner-box' };
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
function transport(status = 200, instances: unknown = [instance]) {
  const fn = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
    ? Response.json({ status: status === 200 ? 'approved' : 'refused' }, { status })
    : Response.json({ instances }));
  vi.stubGlobal('fetch', fn);
  return fn;
}
it('signs the code and acting business instance, sends no key and clears the code on approval', async () => {
  const keys = crypto.generateKeypair();
  localStorage.setItem('imajin_keypair', JSON.stringify(keys));
  const fetch = transport();
  render(<BoxClaimControl agentDid={instance.agentDid} />);
  fireEvent.change(await screen.findByLabelText('One-time box code'), { target: { value: 'abcdef123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign & approve box' }));
  await screen.findByRole('status');
  const [, init] = fetch.mock.calls.find(([, options]) => options?.method === 'POST')!;
  const { code, decidedAt, operatorSignature } = JSON.parse(init!.body as string);
  expect(code).toBe('ABCDEF123456');
  expect(init!.headers).toMatchObject({ 'x-acting-as': instance.ownerDid });
  expect(crypto.verifySync(operatorSignature.sig, countersignedMessage({
    contentHash: boxClaimContent(instance.instanceId, code, instance.ownerDid), decision: 'approve', decidedAt,
  }), keys.publicKey)).toBe(true);
  expect(init!.body).not.toContain(keys.privateKey);
  expect((screen.getByLabelText('One-time box code') as HTMLInputElement).value).toBe('');
});
it.each([403, 410, 503])('shows a refusal, not a success for %s', async status => {
  transport(status);
  localStorage.setItem('imajin_keypair', JSON.stringify(crypto.generateKeypair()));
  render(<BoxClaimControl agentDid={instance.agentDid} />);
  fireEvent.change(await screen.findByLabelText('One-time box code'), { target: { value: 'ABCDEF123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign & approve box' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Approval refused');
  expect(screen.queryByRole('status')).toBeNull();
});
it('fails closed without a signing key and disables malformed codes', async () => {
  const fetch = transport();
  render(<BoxClaimControl agentDid={instance.agentDid} />);
  const input = await screen.findByLabelText('One-time box code');
  expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(input, { target: { value: 'ABCDEF123456' } });
  fireEvent.click(screen.getByRole('button'));
  expect((await screen.findByRole('alert')).textContent).toContain('owner signing key');
  expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});
it.each([[], [{ ...instance, target: 'imajin-ml' }], [{ ...instance, agentDid: 'did:imajin:foreign' }]].map(instances => ({ instances })))('does not show a claim control without a matching owner-box instance', async ({ instances }) => {
  const fetch = transport(200, instances);
  render(<BoxClaimControl agentDid={instance.agentDid} />);
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(screen.queryByRole('form')).toBeNull();
});
