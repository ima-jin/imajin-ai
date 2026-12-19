import { afterEach, expect, it, vi } from 'vitest';
const { create } = vi.hoisted(() => ({
  create: vi.fn((_url: string, options: { max: number }) => Object.assign(() => undefined, {
    options: { max: options.max, parsers: {}, serializers: {}, connection: { statement_timeout: 0, idle_in_transaction_session_timeout: 0 } },
  })),
}));
vi.mock('postgres', () => ({ default: create }));
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for('imajin.db.client'));
  vi.unstubAllEnvs(); vi.resetModules(); create.mockClear();
});
it('shares the raw pool with every Drizzle schema handle', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/runtime_test');
  const { createDb, getClient } = await import('../src/client');
  createDb({});
  createDb({});
  getClient();
  expect(create).toHaveBeenCalledOnce();
});
it('configures bounded singleton pools with a conservative default of one', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/runtime_test');
  vi.stubEnv('DB_POOL_MAX', undefined);
  const { getClient, getDatabasePoolHealth } = await import('../src/client');
  expect(getDatabasePoolHealth()).toEqual({ max: 1, inFlight: 0, oldestCheckoutMs: 0 });
  expect(create).not.toHaveBeenCalled();
  expect(getClient()).toBe(getClient());
  expect(getDatabasePoolHealth()).toEqual({ max: 1, inFlight: 0, oldestCheckoutMs: 0 });
  expect(create).toHaveBeenCalledOnce();
  expect(getClient().options.connection).toMatchObject({
    statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000,
  });
  vi.resetModules();
  const duplicate = await import('../src/client');
  expect(duplicate.getClient()).toBe(getClient());
  expect(duplicate.getDatabasePoolHealth()).toEqual(getDatabasePoolHealth());
  expect(create).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    max: 1, idle_timeout: 20, connect_timeout: 10,
    connection: { statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000 },
  }));
});
it('uses explicit server timeout overrides including zero for dedicated jobs', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/runtime_test');
  vi.stubEnv('DB_STATEMENT_TIMEOUT_MS', '0');
  vi.stubEnv('DB_IDLE_TRANSACTION_TIMEOUT_MS', '120000');
  const { getClient } = await import('../src/client');
  getClient();
  expect(create).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    connection: { statement_timeout: 0, idle_in_transaction_session_timeout: 120000 },
  }));
});
it('rejects missing connection configuration', async () => {
  vi.stubEnv('DATABASE_URL', '');
  const { getClient } = await import('../src/client');
  expect(() => getClient()).toThrow('DATABASE_URL');
  expect(create).not.toHaveBeenCalled();
});
it('reports the configured pool max before and after initialization without extra clients', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/runtime_test');
  vi.stubEnv('DB_POOL_MAX', '5');
  const { getClient, getDatabasePoolHealth } = await import('../src/client');
  expect(getDatabasePoolHealth()).toEqual({ max: 5, inFlight: 0, oldestCheckoutMs: 0 });
  expect(create).not.toHaveBeenCalled();
  getClient();
  expect(getDatabasePoolHealth()).toEqual({ max: 5, inFlight: 0, oldestCheckoutMs: 0 });
  expect(create).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    max: 5, idle_timeout: 20, connect_timeout: 10,
  }));
});
it('rejects invalid pool configuration without creating a client', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/runtime_test');
  vi.stubEnv('DB_POOL_MAX', '0');
  const { getClient, getDatabasePoolHealth } = await import('../src/client');
  expect(() => getClient()).toThrow('DB_POOL_MAX');
  expect(() => getDatabasePoolHealth()).toThrow('DB_POOL_MAX');
  expect(create).not.toHaveBeenCalled();
});
