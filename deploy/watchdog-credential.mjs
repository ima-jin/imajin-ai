import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import process from 'node:process';
import { URL } from 'node:url';

export const WATCHDOG_KEY_PURPOSE = 'kernel.watchdog-internal-api-key';
const BOOTSTRAP_KEYS = ['KERNEL_CRON_VAULT_BOOTSTRAP_DID', 'KERNEL_CRON_VAULT_BOOTSTRAP_PRIVATE_KEY'];

/** Read only the deploy-provisioned bootstrap pair; never export the kernel env. */
export async function loadWatchdogCredential(kernelPort, {
  env = process.env,
  envFile = env.IMAJIN_LIVENESS_BOOTSTRAP_FILE || new URL('../apps/kernel/.env.local', import.meta.url),
  loadAuth = () => import('@imajin/auth'),
} = {}) {
  try {
    if (!Number.isSafeInteger(kernelPort) || kernelPort < 1 || kernelPort > 65535) return null;
    const file = parseEnv(await readFile(envFile, 'utf8'));
    const [did, privateKey] = BOOTSTRAP_KEYS.map(key => env[key] || file[key]);
    if (!did?.startsWith('did:imajin:') || !/^[a-f0-9]{64}$/i.test(privateKey ?? '')) return null;
    const { loadFromVault } = await loadAuth();
    const credentials = await loadFromVault({
      identity: { did, privateKey },
      authServiceUrl: `http://127.0.0.1:${kernelPort}/auth`,
      resolveGrantByPurpose: WATCHDOG_KEY_PURPOSE,
      purpose: 'liveness-watchdog.ops-events',
      keys: [{ key: 'AUTH_INTERNAL_API_KEY', onMissing: 'degrade' }],
    });
    const key = credentials.values.AUTH_INTERNAL_API_KEY;
    const ack = credentials.acks.AUTH_INTERNAL_API_KEY;
    if (key && ack) return { key, ack };
    ack?.discarded();
  } catch {
    // Credential/file/transport errors must never quote key material.
  }
  return null;
}
