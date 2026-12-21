// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { crypto } from '@imajin/auth';
import ClaimAgent from '../claim-agent';
import { AGENT_CLAIM_PURPOSE } from '@/src/lib/auth/agent-owner-claim-contract';

const h = vi.hoisted(() => ({ headers: {} as Record<string, string> }));
vi.mock('@imajin/ui/server', () => ({ getActingAsHeaders: () => h.headers }));
vi.mock('@/src/lib/auth/browser-keys', () => ({ sign: async (message: string, privateKey: string) => crypto.signSync(message, privateKey) }));
const HUMAN = 'did:imajin:claim-ui-human';
const AGENT = 'did:imajin:claim-ui-presence';
const ORG = 'did:imajin:claim-ui-org';
const humanKeys = crypto.generateKeypair();
const agentKeys = crypto.generateKeypair();
function issued(ownerDid = HUMAN, overrides = {}) {
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const challengeId = 'agentclaim_ui';
  return { actorDid: HUMAN, expiresAt, challengeId,
    message: JSON.stringify({ purpose: AGENT_CLAIM_PURPOSE, challengeId, expiresAt,
      actorDid: HUMAN, ownerDid, agentDid: AGENT, nonce: 'fixture-nonce', ...overrides }) };
}
beforeEach(() => {
  localStorage.clear(); h.headers = {};
  localStorage.setItem('imajin_did', HUMAN);
  localStorage.setItem('imajin_keypair', JSON.stringify(humanKeys));
});
it('accepts an existing PKCS8-encoded current human key without sending key material', async () => {
  localStorage.setItem('imajin_keypair', JSON.stringify({ ...humanKeys,
    privateKey: `302e020100300506032b657004220420${humanKeys.privateKey}` }));
  const proof = issued();
  const fetch = await prepare(HUMAN, proof);
  await consent(proof);
  await screen.findByText(/Ownership claimed/);
  const body = JSON.parse(fetch.mock.calls[1][1].body);
  expect(crypto.verifySync(body.humanSignature, proof.message, humanKeys.publicKey)).toBe(true);
  expect(fetch.mock.calls[1][1].body).not.toContain(humanKeys.privateKey);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
async function prepare(ownerDid = HUMAN, proof = issued(ownerDid)) {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(proof))
    .mockResolvedValueOnce(Response.json({ state: 'claimed', ownerDid, agentDid: AGENT }));
  vi.stubGlobal('fetch', fetch);
  render(<ClaimAgent ownerDid={ownerDid} actorDid={HUMAN} />);
  expect((screen.getByRole('button', { name: 'Request claim challenge' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Self-owned agent or presence DID'), { target: { value: AGENT } });
  fireEvent.click(screen.getByRole('button', { name: 'Request claim challenge' }));
  return fetch;
}
async function consent(proof = issued()) {
  await screen.findByLabelText('Kernel-issued claim challenge');
  fireEvent.change(screen.getByLabelText('Agent countersignature (Ed25519 hex)'), {
    target: { value: crypto.signSync(proof.message, agentKeys.privateKey) },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign & claim ownership' }));
}
it.each([false, true])('uses the selected owner, waits for agent consent and signs locally (org=%s)', async org => {
  const ownerDid = org ? ORG : HUMAN;
  if (org) h.headers = { 'x-acting-as': ORG };
  const proof = issued(ownerDid);
  const fetch = await prepare(ownerDid, proof);
  expect((await screen.findByRole('status')).textContent).toContain('Waiting for the agent');
  expect(screen.getByText(`Claim owner: ${ownerDid}`)).toBeDefined();
  expect((screen.getByLabelText('Kernel-issued claim challenge') as HTMLTextAreaElement).value).toBe(proof.message);
  const confirm = screen.getByRole('button', { name: 'Sign & claim ownership' }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  await consent(proof);
  expect((await screen.findByText(/Ownership claimed/)).textContent).toContain('bind owner');
  expect(fetch.mock.calls[0][0]).toBe('/auth/api/agents/claim');
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ action: 'challenge', agentDid: AGENT });
  const body = JSON.parse(fetch.mock.calls[1][1].body);
  expect(body).toMatchObject({ action: 'claim', challengeId: proof.challengeId });
  expect(crypto.verifySync(body.humanSignature, proof.message, humanKeys.publicKey)).toBe(true);
  expect(crypto.verifySync(body.agentSignature, proof.message, agentKeys.publicKey)).toBe(true);
  expect(JSON.stringify(fetch.mock.calls)).not.toContain(humanKeys.privateKey);
  expect(JSON.stringify(fetch.mock.calls)).not.toContain(agentKeys.privateKey);
  expect(fetch.mock.calls[1][1].headers).toMatchObject(h.headers);
  expect(screen.queryByLabelText('Agent countersignature (Ed25519 hex)')).toBeNull();
});
it.each(['agentDid', 'ownerDid', 'actorDid', 'purpose'])('refuses a mismatched kernel %s before human signing', async field => {
  await prepare(HUMAN, issued(HUMAN, { [field]: 'different' }));
  expect((await screen.findByRole('alert')).textContent).toContain('does not match');
  expect(screen.queryByRole('button', { name: 'Sign & claim ownership' })).toBeNull();
});
it.each(['missing', 'malformed', 'other-human', 'expired'])('refuses %s local signing context without a claim request', async boundary => {
  const proof = issued();
  const fetch = await prepare(HUMAN, proof);
  await screen.findByLabelText('Kernel-issued claim challenge');
  if (boundary === 'missing') localStorage.removeItem('imajin_keypair');
  if (boundary === 'malformed') localStorage.setItem('imajin_keypair', JSON.stringify({ privateKey: 'invalid' }));
  if (boundary === 'other-human') localStorage.setItem('imajin_did', ORG);
  if (boundary === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
  await consent(proof);
  expect((await screen.findByRole('alert')).textContent).toMatch(/signing key|fresh challenge/);
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('clears a challenge and countersignature when the target changes', async () => {
  await prepare();
  await screen.findByLabelText('Kernel-issued claim challenge');
  fireEvent.change(screen.getByLabelText('Agent countersignature (Ed25519 hex)'), { target: { value: 'ab'.repeat(64) } });
  fireEvent.change(screen.getByLabelText('Self-owned agent or presence DID'), { target: { value: 'did:imajin:other' } });
  expect(screen.queryByLabelText('Kernel-issued claim challenge')).toBeNull();
});
it.each([403, 409, 503])('shows a %s server refusal without claiming success', async status => {
  const fetch = await prepare();
  fetch.mockReset().mockResolvedValue(Response.json({ error: 'Claim refused' }, { status }));
  await consent();
  expect((await screen.findByRole('alert')).textContent).toBe('Claim refused');
  expect(screen.queryByText(/Ownership claimed/)).toBeNull();
});
it('reports challenge request failures and prevents submission without agent consent', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({}, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  render(<ClaimAgent ownerDid={HUMAN} actorDid={HUMAN} />);
  fireEvent.change(screen.getByLabelText('Self-owned agent or presence DID'), { target: { value: AGENT } });
  fireEvent.click(screen.getByRole('button', { name: 'Request claim challenge' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Owner claim refused.');
  expect(screen.queryByRole('button', { name: 'Sign & claim ownership' })).toBeNull();
});
