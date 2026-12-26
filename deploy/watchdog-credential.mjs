import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

export function watchdogCredentialPath(environment, env = process.env) {
  if (!['dev', 'prod'].includes(environment)) throw new Error('Invalid watchdog environment');
  return env.IMAJIN_LIVENESS_CREDENTIAL_FILE
    || join(homedir(), '.config', 'imajin', `pm2-ops-events-key.${environment}`);
}

/** The deploy writes a vault-generated route-only credential, never a bootstrap key. */
export async function loadWatchdogCredential(environment, { file = watchdogCredentialPath(environment) } = {}) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > 128 || (metadata.mode & 0o077) !== 0
      || (process.getuid && metadata.uid !== process.getuid())) return null;
    const key = (await handle.readFile('utf8')).trim();
    return /^[a-f0-9]{64}$/i.test(key) ? { key } : null;
  } catch {
    // File-system diagnostics must never quote the credential.
    return null;
  } finally { await handle?.close(); }
}
