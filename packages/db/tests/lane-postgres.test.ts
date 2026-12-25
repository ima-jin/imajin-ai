import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getClient } from '../src/client';
import { withDatabaseLane } from '../src/lanes';

// Explicit disposable local database only, never DATABASE_URL or a deployed DB.
const url = process.env.DB_LANE_TEST_URL;
const local = url && ['localhost', '127.0.0.1'].includes(new URL(url).hostname);
let sql: ReturnType<typeof getClient>;
beforeEach(() => {
  if (!local) return;
  vi.stubEnv('DATABASE_URL', url);
  vi.stubEnv('DB_POOL_APPLICATION_NAME', 'kernel');
  vi.stubEnv('DB_POOL_MAX', '5');
  vi.stubEnv('DB_ACQUIRE_TIMEOUT_MS', '1000');
  vi.stubEnv('DB_QUERY_TIMEOUT_MS', '3000');
  sql = getClient();
});
afterEach(async () => {
  if (sql) await sql.end({ timeout: 0 });
  Reflect.deleteProperty(globalThis, Symbol.for('imajin.db.client'));
  Reflect.deleteProperty(globalThis, Symbol.for('imajin.db.client-url'));
  vi.unstubAllEnvs();
});

it.skipIf(!local)('real postgres: background saturation leaves the request reserve and timeout releases its lane', async () => {
  const background = withDatabaseLane('dfos-emit', () => Promise.resolve(sql`SELECT pg_sleep(2)`));
  const other = withDatabaseLane('mail-audit', () => Promise.resolve(sql`SELECT pg_sleep(2)`));
  const failed = Promise.all([
    expect(background).rejects.toMatchObject({ code: '57014' }),
    expect(other).rejects.toMatchObject({ code: '57014' }),
  ]);
  await new Promise(resolve => setTimeout(resolve, 100));
  const started = performance.now();
  const rows = await Promise.all(Array.from({ length: 3 }, () => sql`SELECT current_setting('application_name') AS name`));
  expect(performance.now() - started).toBeLessThan(800);
  for (const result of rows) expect(result[0].name).toBe(`kernel:request:${process.pid}`);
  await failed;
  const next = await withDatabaseLane('dfos-emit', () => sql`SELECT current_setting('application_name') AS name`);
  expect(next[0].name).toBe(`kernel:dfos-emit:${process.pid}`);
  const reset = await sql`SELECT current_setting('statement_timeout') AS timeout`;
  expect(reset[0].timeout).toBe('30s');
}, 10_000);

it.skipIf(!local)('real postgres: idle background transactions die below the request acquire deadline', async () => {
  await expect(withDatabaseLane('cron', () => sql.begin(async tx => {
    const settings = await tx`SELECT current_setting('application_name') AS name,
      current_setting('idle_in_transaction_session_timeout') AS timeout`;
    expect(settings[0]).toMatchObject({ name: `kernel:cron:${process.pid}`, timeout: '500ms' });
    await new Promise(resolve => setTimeout(resolve, 700));
    await tx`SELECT 1`;
  }))).rejects.toBeDefined();
  expect(await sql`SELECT 1 AS ok`).toMatchObject([{ ok: 1 }]);
}, 10_000);
