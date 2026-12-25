export { createDb, getClient, getDatabasePoolHealth } from './client';
export { isPoolCheckoutStuck } from './bounds';
export type { PoolHealth } from './bounds';
export { DEFAULT_POOL_MAX, MAX_POOL_MAX, poolMax } from './pool';
export { createReaperClient } from './reaper-client';
export { checkDatabaseLiveness } from './liveness';
export { deferAfterCommit } from './transaction-effects';
export { withDatabaseLane, inDatabaseLane, databaseLane } from './lanes';
export type { DatabaseLane } from './lanes';
export type { AnyDatabase, PostgresJsDatabase } from './client';

// Per-app migration status (#2384) — see migration-status.ts for the full
// rationale (each app is master of its own schema; no cross-DB reads).
export {
  createPostgresMigrationsQuerier,
  defaultMigrationsDir,
  getMigrationStatus,
  listMigrationFilenames,
} from './migration-status';
export type { MigrationStatus, MigrationStatusQuerier } from './migration-status';

// Shared /api/health route factory (#2384) — see health-route.ts for the
// full rationale (one implementation shared by every schema-owning app).
export { checkAppMigrations, createAppHealthHandler, hasPendingMigrations } from './health-route';
export type { AppHealthHandlerOptions } from './health-route';
