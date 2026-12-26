import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { watchdogCredentialPath } from '../../deploy/watchdog-credential.mjs';
import { OPS_EVENTS_KEY_PURPOSE } from '../../apps/kernel/src/lib/jin/ops-events-purpose.js';

async function vaultCredential(): Promise<string> {
  const { getInternalSecret } = await import('../../apps/kernel/src/lib/vault/internal-secret.js');
  return getInternalSecret(OPS_EVENTS_KEY_PURPOSE);
}

/** Approved deploy only: no cron/bootstrap grants, env exports or key arguments. */
export async function provisionWatchdogCredential(
  environment: string,
  { getSecret = vaultCredential, file = watchdogCredentialPath(environment) } = {},
): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const key = await getSecret();
    if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error('Invalid vault credential');
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(`${key}\n`);
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, file);
  } catch {
    throw new Error('Ops-events credential provisioning failed; check vault custody and protected file access');
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}
