import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { guest } from './guest.mjs';

try {
  if (process.getuid() === 0) throw new Error('Non-root runner required');
  const config = JSON.parse(await readFile('/etc/imajin/ci-public.json', 'utf8'));
  await guest(config);
} catch {
  // Neither claim credentials, provider responses nor listener diagnostics escape.
  process.exitCode = 1;
}
