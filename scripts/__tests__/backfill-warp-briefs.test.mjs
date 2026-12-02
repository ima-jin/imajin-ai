import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const command = resolve(root, 'node_modules/.bin/tsx');

describe('brief backfill operator entrypoint', () => {
  it.each([
    ['--unexpected'],
    ['--apply', '--dry-run'],
    ['--dry-run'],
    [],
  ])('fails safely for invalid args or a missing explicit database: %j', (...args) => {
    const env = { ...process.env };
    delete env.DATABASE_URL;
    const result = spawnSync(command, [
      '--tsconfig', 'apps/kernel/tsconfig.json', 'scripts/backfill-warp-briefs.ts', ...args,
    ], { cwd: root, env, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe('Brief backfill failed; verify database access, arguments and brief storage availability.');
  });
});
