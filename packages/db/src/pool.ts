/** Every process has its own pool; see docs/ops/postgres-connection-budget.md. */
export const DEFAULT_POOL_MAX = 1;
export const MAX_POOL_MAX = 5;

export function poolMax(env: NodeJS.ProcessEnv): number {
  const value = env.DB_POOL_MAX ?? String(DEFAULT_POOL_MAX);
  if (!/^[1-5]$/.test(value)) {
    throw new Error(`DB_POOL_MAX must be an integer from 1 to ${MAX_POOL_MAX}`);
  }
  return Number(value);
}
