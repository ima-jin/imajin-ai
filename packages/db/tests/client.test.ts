import { afterEach, expect, it, vi } from 'vitest';
const { create } = vi.hoisted(() => ({
  create: vi.fn((_url: string, options: { max: number }) => Object.assign(() => undefined, {
    options: { max: options.max, parsers: {}, serializers: {}, connection: { statement_timeout: 0, idle_in_transaction_session_timeout: 0 } },
  })),
}));
vi.mock('postgres', () => ({ default: create }));
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for('imajin.db.client'));
  Reflect.deleteProperty(globalThis, Symbol.for('imajin.db.client-url'));
  vi.unstubAllEnvs(); vi.resetModules(); create.mockClear();
});

it('attributes the scheduler process without enabling listener admission on its one-slot pool', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/runtime_test');
  vi.stubEnv('DB_POOL_APPLICATION_NAME', 'kernel-cron');
  vi.stubEnv('DB_POOL_MAX', '1');
  const { getClient } = await import('../src/client');
  expect(getClient().options.connection.application_name).toBe(`kernel:cron:${process.pid}`);
});
it('shares the raw pool with every Drizzle schema handle', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/runtime_test');
  const { createDb, getClient } = await import('../src/client');
  createDb({});
  createDb({});
  getClient();
  expect(create).toHaveBeenCalledOnce();
});

it('fails closed without exposing either URL if vault configuration changes after HMR', async () => {
  vi.stubEnv('DB_POOL_MAX', '1');
  const options = { url: 'postgres://localhost/vault_fixture', allocation: 1 };
  (await import('../src/client')).getClient(options);
  vi.resetModules();
  const { getClient } = await import('../src/client');
  expect(() => getClient({ ...options, url: 'postgres://localhost/other_fixture' }))
    .toThrow('Database URL changed; restart the process before reinitializing');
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
    connection: { application_name: `imajin:request:${process.pid}`, statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000 },
  }));
});
it('uses explicit server timeout overrides including zero for dedicated jobs', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/runtime_test');
  vi.stubEnv('DB_STATEMENT_TIMEOUT_MS', '0');
  vi.stubEnv('DB_IDLE_TRANSACTION_TIMEOUT_MS', '120000');
  const { getClient } = await import('../src/client');
  getClient();
  expect(create).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    connection: { application_name: `imajin:request:${process.pid}`, statement_timeout: 0, idle_in_transaction_session_timeout: 120000 },
  }));
});
it('rejects missing connection configuration', async () => {
  vi.stubEnv('DATABASE_URL', '');
  const { getClient } = await import('../src/client');
  expect(() => getClient()).toThrow('DATABASE_URL');
  expect(create).not.toHaveBeenCalled();
});

it('uses the explicit vault URL without requiring or changing environment credentials', async () => {
  vi.stubEnv('DATABASE_URL', undefined);
  vi.stubEnv('DB_POOL_MAX', '1');
  const { createDb, getClient } = await import('../src/client');
  const options = { url: 'postgres://localhost/vault_fixture', allocation: 1 };
  createDb({}, options);
  const client = getClient(options);
  vi.resetModules();
  expect((await import('../src/client')).getClient(options)).toBe(client);
  expect(create).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledWith(options.url, expect.objectContaining({ max: 1 }));
  expect(process.env.DATABASE_URL).toBeUndefined();
});

it('never substitutes an environment URL for an explicit empty vault URL, even after HMR', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/env_fixture');
  const { getClient } = await import('../src/client');
  expect(() => getClient({ url: '', allocation: 1 })).toThrow('DATABASE_URL');
  expect(create).not.toHaveBeenCalled();
  getClient({ url: 'postgres://localhost/vault_fixture', allocation: 1 });
  expect(() => getClient({ url: '', allocation: 1 })).toThrow('DATABASE_URL');
  expect(create).toHaveBeenCalledOnce();
});

it.each(['', '0', '-1', '1.5', '6', 'abc', ' 1', '01'])(
  'rejects invalid DB_POOL_MAX=%j before constructing a vault client', async value => {
    vi.stubEnv('DB_POOL_MAX', value);
    const { getClient } = await import('../src/client');
    expect(() => getClient({ url: 'postgres://localhost/vault_fixture', allocation: 1 })).toThrow('DB_POOL_MAX');
    expect(create).not.toHaveBeenCalled();
  },
);

it.each(['2', '3', '4', '5'])('rejects a valid maximum %s above the extracted-app allocation', async value => {
  vi.stubEnv('DB_POOL_MAX', value);
  const { getClient } = await import('../src/client');
  expect(() => getClient({ url: 'postgres://localhost/env_fixture', allocation: 1 })).toThrow('allocation');
  expect(create).not.toHaveBeenCalled();
});

it('refuses to reuse a cached pool above the declared allocation after module reload', async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://localhost/env_fixture');
  vi.stubEnv('DB_POOL_MAX', '5');
  (await import('../src/client')).getClient();
  vi.stubEnv('DB_POOL_MAX', '1');
  vi.resetModules();
  const { getClient } = await import('../src/client');
  expect(() => getClient({ url: 'postgres://localhost/env_fixture', allocation: 1 })).toThrow('allocation');
  expect(create).toHaveBeenCalledOnce();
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
