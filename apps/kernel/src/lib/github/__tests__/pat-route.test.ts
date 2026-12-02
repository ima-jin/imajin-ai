import { randomBytes } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';

const { auth, seal } = vi.hoisted(() => ({ auth: vi.fn(), seal: vi.fn() }));
vi.mock('@imajin/auth', () => ({
  requireAuth: auth, resolveActingDid: (identity: { id: string; actingAs?: string }) => identity.actingAs ?? identity.id,
}));
vi.mock('../connector', () => ({ sealPat: seal }));
import { POST } from '@/app/github/api/pats/route';

const request = (body: unknown) => new Request('https://kernel.test/github/api/pats', { method: 'POST', body: JSON.stringify(body) });
beforeEach(() => {
  vi.resetAllMocks();
  auth.mockResolvedValue({ identity: { id: 'did:imajin:human', subtype: 'human' } });
});
it.each([undefined, 'did:imajin:org'])('seals a second labelled PAT under the verified acting owner %s', async actingAs => {
  auth.mockResolvedValue({ identity: { id: 'did:imajin:human', subtype: 'human', actingAs } });
  const token = randomBytes(32).toString('hex');
  const response = await POST(request({ label: 'agent-two', token }));
  expect(response.status).toBe(201);
  expect(seal).toHaveBeenCalledWith(actingAs ?? 'did:imajin:human', token, 'agent-two');
  expect(await response.text()).not.toContain(token);
});
it.each([
  { error: 'denied' },
  { identity: { id: 'did:imajin:agent', subtype: 'agent' } },
  { identity: { id: 'did:imajin:human', subtype: 'human', actingFor: 'did:imajin:org' } },
])('refuses an unauthenticated or delegated custody caller %#', async result => {
  auth.mockResolvedValue(result);
  expect((await POST(request({ label: 'writer', token: randomBytes(32).toString('hex') }))).status).toBeGreaterThanOrEqual(400);
  expect(seal).not.toHaveBeenCalled();
});
it.each([
  {}, { label: 'writer', token: '' }, { label: 1, token: 'synthetic' },
  { label: '../other', token: 'synthetic' }, { label: '', token: 'synthetic' },
  { label: 'writer', token: 'x'.repeat(4097) },
])('refuses invalid custody input %#', async body => {
  expect((await POST(request(body))).status).toBe(400);
  expect(seal).not.toHaveBeenCalled();
});
it('never logs or returns a token-bearing vault exception', async () => {
  const token = randomBytes(32).toString('hex');
  const logger = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  seal.mockRejectedValue(new Error(token));
  const response = await POST(request({ label: 'writer', token }));
  expect(await response.text()).not.toContain(token);
  expect(logger).not.toHaveBeenCalled();
  logger.mockRestore();
});
