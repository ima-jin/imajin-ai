import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_POOL_MAX, MAX_POOL_MAX, poolMax } from '../src/pool';

const require = createRequire(import.meta.url);
const document = readFileSync(new URL('../../../docs/ops/postgres-connection-budget.md', import.meta.url), 'utf8');
const allocations: Record<string, number[]> = {
  'kernel listener': [1, 5, 1, 5, 10],
  'kernel cron shared client': [1, 1, 1, 1, 2],
  'independent reaper': [1, 1, 1, 1, 2],
  'listener diagnostic sample': [1, 1, 1, 1, 2],
  ...Object.fromEntries(['scorecard', 'fixready', 'karaoke', 'coffee', 'dykil', 'events', 'learn', 'links', 'market',
    'corpus optional DB log sink', 'broker optional DB log sink'].map(name => [name, [1, 1, 1, 1, 2]])),
  'concurrent build workers (host-wide)': [4, 1, 0, 1, 4],
  'concurrent maintenance tools (host-wide)': [2, 10, 0, 10, 20],
};

afterEach(() => { vi.unstubAllEnvs(); });

it('documents every process and keeps the combined worst case below 80% of usable connections', () => {
  let total = 0;
  const rows = document.split('\n').filter(line => /^\| [^|-].*\| \d+ \|$/.test(line));
  expect(rows).toHaveLength(Object.keys(allocations).length);
  for (const [name, values] of Object.entries(allocations)) {
    expect(document).toContain(`| ${name} | ${values.join(' | ')} |`);
    const [prodCount, prodMax, devCount, devMax, subtotal] = values;
    expect(prodCount * prodMax + devCount * devMax).toBe(subtotal);
    total += subtotal;
  }
  expect(total).toBe(62);
  expect(total).toBeLessThanOrEqual(Math.floor((100 - 3) * 0.8));
  expect(DEFAULT_POOL_MAX).toBe(1);
  expect(MAX_POOL_MAX).toBe(5);
});

it('documents the internal split without multiplying or reducing listener pools', () => {
  expect(document).toContain('3 request-only reserved slots');
  expect(document).toContain('2 shared background slots total');
  expect(document).toContain('1 per named background lane');
  expect(document).toContain('listener maximum remains **5**');
});

it.each(['dev', 'prod'])('enforces the documented %s kernel process defaults through PM2', env => {
  vi.stubEnv('KERNEL_DB_POOL_MAX', undefined);
  vi.stubEnv('KERNEL_CRON_DB_POOL_MAX', undefined);
  const file = require.resolve(`../../../deploy/ecosystem.${env}.config.js`);
  delete require.cache[file];
  const config = require(file);
  for (const [suffix, max] of [['jin', 5], ['kernel-cron', 1]] as const) {
    const app = config.apps.find((entry: { name: string }) => entry.name === `${env}-${suffix}`);
    expect(app.instances ?? 1).toBe(1);
    expect(poolMax(app.env)).toBe(max);
    expect(app.env.DB_POOL_APPLICATION_NAME).toBe(suffix === 'jin' ? 'kernel' : 'kernel-cron');
  }
  delete require.cache[file];
});

it('passes explicit kernel process overrides to the shared validator', () => {
  vi.stubEnv('KERNEL_DB_POOL_MAX', '3');
  vi.stubEnv('KERNEL_CRON_DB_POOL_MAX', '2');
  const file = require.resolve('../../../deploy/ecosystem.dev.config.js');
  delete require.cache[file];
  const config = require(file);
  expect(config.apps.find((entry: { name: string }) => entry.name === 'dev-jin').env.DB_POOL_MAX).toBe('3');
  expect(config.apps.find((entry: { name: string }) => entry.name === 'dev-kernel-cron').env.DB_POOL_MAX).toBe('2');
  delete require.cache[file];
});
