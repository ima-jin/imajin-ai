import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parseProfileSshKey } from './ssh-public-keys.mjs';

async function owned(path, directory) {
  const info = await lstat(path);
  if (info.uid !== process.getuid() || (directory ? !info.isDirectory() : !info.isFile())) {
    throw new Error('Unsafe SSH access path');
  }
}

/** Full replacement, including an empty set; never retain bootstrap or removed keys. */
export async function syncAuthorizedKeys(stateDir, keys) {
  if (!Array.isArray(keys) || keys.length > 1024) throw new Error('Invalid SSH public key set');
  const normalized = [...new Set(keys.map(key => parseProfileSshKey(key).publicKey))].sort((a, b) => a.localeCompare(b, 'en'));
  const content = normalized.length ? normalized.join('\n') + '\n' : '';
  const directory = join(stateDir, '.ssh');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await owned(directory, true);
  await chmod(directory, 0o700);
  const path = join(directory, 'authorized_keys');
  try {
    await owned(path, false);
    await chmod(path, 0o600);
    if (await readFile(path, 'utf8') === content) return false;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const pending = join(directory, `.authorized_keys.${randomBytes(16).toString('hex')}`);
  const file = await open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(content); await file.sync(); }
  finally { await file.close(); }
  await rename(pending, path);
  return true;
}
