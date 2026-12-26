/**
 * Deploy-only import/grant of the key the existing ops-events route checks.
 * The production deployment approval is the countersign, as for cron-secret.
 * Never generate a replacement: that would disagree with the running route.
 */
import { WATCHDOG_KEY_PURPOSE } from '../../deploy/watchdog-credential.mjs';

interface WatchdogGrantDeps {
  read(): Promise<string | undefined>;
  importKey(value: string): Promise<void>;
  grant(did: string, grantedBy: string): Promise<{ status: string; grantId?: string }>;
}

async function kernelDeps(): Promise<WatchdogGrantDeps> {
  const vault = await import('../../apps/kernel/src/lib/vault/index.js');
  const { sealAndRecordInternalSecret } = await import('../../apps/kernel/src/lib/vault/internal-secret.js');
  const { getNodeSigningIdentity } = await import('../../apps/kernel/src/lib/vault/sealing.js');
  const field = vault.internalSecretField(WATCHDOG_KEY_PURPOSE);
  return {
    read: () => vault.loadAndUnseal(field),
    async importKey(value) {
      await sealAndRecordInternalSecret(getNodeSigningIdentity().senderDid, WATCHDOG_KEY_PURPOSE, value);
    },
    grant: (did, grantedBy) => vault.grantInternalSecretTo(WATCHDOG_KEY_PURPOSE, did, grantedBy),
  };
}

/** Reruns keep existing custody; disagreement fails rather than rotating it. */
export async function ensureWatchdogKeyGrant(
  did: string,
  grantedBy: string,
  key = process.env.AUTH_INTERNAL_API_KEY,
  dependencies?: WatchdogGrantDeps,
): Promise<void> {
  try {
    if (!key) throw new Error('Missing route credential');
    const deps = dependencies ?? await kernelDeps();
    const existing = await deps.read();
    if (existing === undefined) await deps.importKey(key);
    else if (existing !== key) throw new Error('Route and vault disagree');
    const result = await deps.grant(did, grantedBy);
    if (result.status !== 'ok' || !result.grantId) throw new Error('Grant refused');
  } catch {
    // Includes DB/provider errors: none may carry the imported value into CI.
    throw new Error('Watchdog vault credential provisioning failed; check route key custody and grant');
  }
}
