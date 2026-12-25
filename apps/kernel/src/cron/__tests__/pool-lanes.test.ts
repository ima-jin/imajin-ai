import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { KERNEL_CRON_MANIFEST } from '../schedule';

it.each(KERNEL_CRON_MANIFEST.jobs)('keeps $path in the bounded background budget', job => {
  const path = resolve(__dirname, '../../../app', job.path.slice(1), 'route.ts');
  const source = readFileSync(path, 'utf8');
  const name = job.path.split('/').at(-1);
  const lane = ({ 'mail-audit-retry': 'mail-audit', 'warp-run-watch': 'warp-watch' } as Record<string, string>)[name!] ?? 'cron';
  expect(source).toContain(`export const GET = inDatabaseLane('${lane}', handleGet)`);
  expect(source).toContain('await requireCronAuth(request)');
});
