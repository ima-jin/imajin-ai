/** Framework-independent server entry; legacy Next health helpers remain at root. */
export { createDb, getClient, getDatabasePoolHealth } from './client';
export type { AnyDatabase, DatabaseOptions, PostgresJsDatabase } from './client';
export { DEFAULT_POOL_MAX, MAX_POOL_MAX, poolMax } from './pool';
export { isPoolCheckoutStuck } from './bounds';
export type { PoolHealth } from './bounds';
export { withDatabaseLane, inDatabaseLane, databaseLane } from './lanes';
export type { DatabaseLane } from './lanes';
