import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { boundSql, getPoolHealth, timeoutSetting, type PoolHealth } from './bounds';
import { poolMax } from './pool';
import { laneSql } from './lane-pool';
import { LaneObserver } from './lane-observer';
import { sampleKernelActivity } from './lane-activity';

const CLIENT = Symbol.for('imajin.db.client');
const CLIENT_URL = Symbol.for('imajin.db.client-url');
const shared = globalThis as typeof globalThis & {
  [CLIENT]?: ReturnType<typeof postgres>;
  [CLIENT_URL]?: string;
};

export interface DatabaseOptions {
  /** Explicit vault-sourced URL. Supplying options never falls back to env. */
  url: string;
  /** Owning process's documented allocation, not a pool-size override. */
  allocation?: number;
}

function processApplicationName(env: NodeJS.ProcessEnv): string {
  const role = env.DB_POOL_APPLICATION_NAME;
  return role === 'kernel-cron' ? `kernel:cron:${process.pid}` : `${role ?? 'imajin'}:request:${process.pid}`;
}

function getClient(options?: DatabaseOptions) {
  if (options && !options.url) throw new Error('DATABASE_URL is not configured');
  if (options && shared[CLIENT] && shared[CLIENT_URL] !== options.url) {
    throw new Error('Database URL changed; restart the process before reinitializing');
  }
  const env = process.env;
  const max = poolMax(env);
  if (options?.allocation !== undefined && (
    max !== options.allocation || (shared[CLIENT] && shared[CLIENT].options.max !== options.allocation)
  )) {
    throw new Error('DB_POOL_MAX does not match the process allocation');
  }
  if (!shared[CLIENT]) {
    const url = options ? options.url : env.DATABASE_URL;
    if (!url) {
      throw new Error('DATABASE_URL is not configured');
    }
    const acquireMs = timeoutSetting(env, 'DB_ACQUIRE_TIMEOUT_MS', 10_000);
    const queryMs = timeoutSetting(env, 'DB_QUERY_TIMEOUT_MS', 40_000);
    const connection = {
      application_name: processApplicationName(env),
      statement_timeout: timeoutSetting(env, 'DB_STATEMENT_TIMEOUT_MS', 30_000),
      idle_in_transaction_session_timeout: timeoutSetting(env, 'DB_IDLE_TRANSACTION_TIMEOUT_MS', 60_000),
    };
    const client = postgres(url, {
      max,
      idle_timeout: 20,
      connect_timeout: 10,
      connection,
    });
    // postgres.js gives URL startup parameters precedence over connection.
    // Explicit runtime policy must win even when an old URL contains zero.
    Object.assign(client.options.connection, connection);
    const bounds = {
      acquireMs,
      queryMs,
    };
    const observed = env.DB_POOL_APPLICATION_NAME === 'kernel'
      ? laneSql(client, bounds, new LaneObserver(() => sampleKernelActivity(url)))
      : client;
    shared[CLIENT] = boundSql(observed, bounds);
    shared[CLIENT_URL] = url;
  }
  return shared[CLIENT];
}

export function createDb<TSchema extends Record<string, unknown>>(schema: TSchema, options?: DatabaseOptions): PostgresJsDatabase<TSchema> {
  return drizzle(getClient(options), { schema });
}

export { getClient };
export type { PostgresJsDatabase };

/** Snapshot only: never create a connection just to report pool state. */
export function getDatabasePoolHealth(): PoolHealth {
  const client = shared[CLIENT];
  return client ? getPoolHealth(client) : { max: poolMax(process.env), inFlight: 0, oldestCheckoutMs: 0 };
}

/**
 * Database handle for consumers that receive an app `db` with many schemas
 * registered. Drizzle's schema generic is invariant, so narrow parameters like
 * `PostgresJsDatabase<typeof someSchema>` reject the full app db when another
 * table is registered.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyDatabase = PostgresJsDatabase<any>;
