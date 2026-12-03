import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { loadFromVault } from '@imajin/auth';
import { loadGitHubWebhookSecret } from '../github-webhook-secret';
vi.mock('@imajin/auth', () => ({ loadFromVault: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
it('has no environment secret fallback when the bootstrap identity is absent', async () => {
  vi.stubEnv('CORPUS_VAULT_BOOTSTRAP_DID', '');
  vi.stubEnv('CORPUS_GITHUB_WEBHOOK_SECRET', randomBytes(32).toString('hex'));
  expect(await loadGitHubWebhookSecret()).toBeNull();
  expect(loadFromVault).not.toHaveBeenCalled();
});
it('discovers the active purpose grant on each verification and defers ack', async () => {
  vi.stubEnv('CORPUS_VAULT_BOOTSTRAP_DID', 'did:imajin:bootstrap');
  vi.stubEnv('CORPUS_VAULT_BOOTSTRAP_PRIVATE_KEY', randomBytes(32).toString('hex'));
  const value = randomBytes(32).toString('hex');
  const used = vi.fn();
  vi.mocked(loadFromVault).mockResolvedValue({ values: { CORPUS_GITHUB_WEBHOOK_SECRET: value }, acks: { CORPUS_GITHUB_WEBHOOK_SECRET: { used } } } as never);
  expect((await loadGitHubWebhookSecret())?.value).toBe(value);
  expect(used).not.toHaveBeenCalled();
  await loadGitHubWebhookSecret();
  expect(loadFromVault).toHaveBeenCalledTimes(2);
  expect(loadFromVault).toHaveBeenCalledWith(expect.objectContaining({
    resolveGrantByPurpose: 'corpus.github-webhook',
    keys: [{ key: 'CORPUS_GITHUB_WEBHOOK_SECRET', onMissing: 'degrade' }],
  }));
});
it('fails closed on missing/revoked grants or vault errors', async () => {
  vi.stubEnv('CORPUS_VAULT_BOOTSTRAP_DID', 'did:imajin:bootstrap');
  vi.stubEnv('CORPUS_VAULT_BOOTSTRAP_PRIVATE_KEY', randomBytes(32).toString('hex'));
  vi.mocked(loadFromVault).mockResolvedValueOnce({ values: {}, acks: {} } as never).mockRejectedValueOnce(new Error('unavailable'));
  expect(await loadGitHubWebhookSecret()).toBeNull();
  expect(await loadGitHubWebhookSecret()).toBeNull();
});
