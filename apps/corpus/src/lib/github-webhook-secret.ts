import { loadFromVault, type GrantAckHandle } from '@imajin/auth';
import { createLogger } from '@imajin/logger';

const log = createLogger('corpus');
export const GITHUB_WEBHOOK_PURPOSE = 'corpus.github-webhook';

/** Fetch per verification so revoked/rotated grants are never cached indefinitely. */
export async function loadGitHubWebhookSecret(): Promise<{ value: string; ack?: GrantAckHandle } | null> {
  const did = process.env.CORPUS_VAULT_BOOTSTRAP_DID;
  const privateKey = process.env.CORPUS_VAULT_BOOTSTRAP_PRIVATE_KEY;
  if (!did || !privateKey) return null;
  try {
    const result = await loadFromVault({
      resolveGrantByPurpose: GITHUB_WEBHOOK_PURPOSE,
      purpose: 'corpus.webhook.verify',
      keys: [{ key: 'CORPUS_GITHUB_WEBHOOK_SECRET', onMissing: 'degrade' }],
      identity: { did, privateKey },
    });
    const value = result.values.CORPUS_GITHUB_WEBHOOK_SECRET;
    return value ? { value, ack: result.acks.CORPUS_GITHUB_WEBHOOK_SECRET } : null;
  } catch {
    log.warn({}, 'GitHub webhook vault grant unavailable');
    return null;
  }
}
