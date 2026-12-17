import type postgres from 'postgres';
import { transactionEffects } from './transaction-effects';

export class DatabaseTimeoutError extends Error {
  constructor(readonly code: 'DB_ACQUIRE_TIMEOUT' | 'DB_QUERY_TIMEOUT') {
    super(code);
    this.name = 'DatabaseTimeoutError';
  }
}

export interface DatabaseBounds {
  acquireMs: number;
  queryMs: number;
}

/** Zero is an explicit opt-out, never the result of an invalid setting. */
export function timeoutSetting(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 2_147_483_647) {
    throw new Error(`${name} must be a non-negative integer in milliseconds`);
  }
  return Number(value);
}

type Sql = ReturnType<typeof postgres>;
type Checkouts = Map<object, number> | null;
const POOL_HEALTH = Symbol.for('imajin.db.pool-health');

export interface PoolHealth {
  max: number;
  inFlight: number;
  oldestCheckoutMs: number;
}

/** Read the wrapper's state, including across duplicate module loads. No SQL. */
export function getPoolHealth(sql: Sql): PoolHealth {
  return Reflect.get(sql, POOL_HEALTH) as PoolHealth;
}

export function isPoolCheckoutStuck(pool: PoolHealth, env = process.env): boolean {
  const threshold = timeoutSetting(env, 'DB_POOL_CHECKOUT_THRESHOLD_MS', 300_000);
  return threshold > 0 && pool.oldestCheckoutMs > threshold;
}

function poolHealth(sql: Sql, checkouts: Checkouts): PoolHealth {
  const now = performance.now();
  let oldest = now;
  if (checkouts) {
    for (const started of checkouts.values()) oldest = Math.min(oldest, started);
  }
  return { max: sql.options.max, inFlight: checkouts?.size ?? 0, oldestCheckoutMs: Math.max(0, now - oldest) };
}

type Pending = Promise<unknown> & {
  cancel(): void;
  // postgres.js 3.x cancel() uses this same field to distinguish queued work.
  state: unknown;
  canceller?: ((query: Pending) => Promise<unknown>) | null;
};

function cancelQuery(query: Pending): void {
  try {
    // postgres.js cancel() discards this promise. Observe it ourselves so an
    // unreachable cancellation transport cannot become an unhandled rejection.
    if (query.canceller) {
      const cancel = query.canceller;
      query.canceller = null;
      void Promise.resolve(cancel(query)).catch(() => undefined);
    } else {
      query.cancel();
    }
  } catch { /* Cancellation is best-effort; the caller's deadline still wins. */ }
}

/** Bound lazy postgres.js queries without eagerly executing SQL fragments. */
function boundQuery(query: Pending, bounds: DatabaseBounds, assertActive: () => void, checkouts: Checkouts): Pending {
  let result: Promise<unknown> | undefined;
  function execute(): Promise<unknown> {
    if (result) return result;
    assertActive();
    checkouts?.set(query, performance.now());
    let acquireTimer: ReturnType<typeof setTimeout> | undefined;
    let queryTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectDeadline: (error: Error) => void;
    const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
    const expire = (code: DatabaseTimeoutError['code']) => {
      // Settle the caller even when a broken transport cannot acknowledge cancel.
      rejectDeadline(new DatabaseTimeoutError(code));
      cancelQuery(query); // Removes unassigned queries from postgres.js's queue.
    };
    if (bounds.acquireMs > 0) {
      acquireTimer = setTimeout(() => {
        if (!query.state) expire('DB_ACQUIRE_TIMEOUT');
      }, bounds.acquireMs);
    }
    // Total client deadline includes checkout and response consumption.
    if (bounds.queryMs > 0) queryTimer = setTimeout(() => expire('DB_QUERY_TIMEOUT'), bounds.queryMs);
    result = Promise.race([deadline, query]).finally(() => {
      checkouts?.delete(query);
      clearTimeout(acquireTimer);
      clearTimeout(queryTimer);
    });
    return result;
  }
  const proxy = new Proxy(query, {
    get(target, property) {
      if (property === 'cancel') return () => cancelQuery(target);
      if (property === 'then') return execute().then.bind(execute());
      if (property === 'catch') return execute().catch.bind(execute());
      if (property === 'finally') return execute().finally.bind(execute());
      if (property === 'execute') return () => { void execute().catch(() => undefined); return proxy; };
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const returned = Reflect.apply(value, target, args);
        return returned === target ? proxy : returned;
      };
    },
  });
  return proxy;
}

/** Reservations have no native acquire cancellation: release any late arrival. */
async function acquire<T>(
  pending: Promise<T>, ms: number, late: (value: T) => void,
): Promise<T> {
  if (ms === 0) return pending;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending.then(value => {
        if (expired) late(value);
        return value;
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new DatabaseTimeoutError('DB_ACQUIRE_TIMEOUT'));
        }, ms);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function transaction(
  target: Sql, method: 'begin' | 'savepoint', args: unknown[], bounds: DatabaseBounds, checkouts: Checkouts,
): Promise<unknown> {
  const callback = args.at(-1) as (sql: Sql) => unknown;
  const effects = transactionEffects();
  let expired = false;
  let acquired: (() => void) | undefined;
  let rejectTimeout!: (error: Error) => void;
  let completionTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { rejectTimeout = reject; });
  checkouts?.set(deadline, performance.now());
  const started = new Promise<void>(resolve => { acquired = resolve; });
  const run = async (sql: Sql) => {
    acquired?.();
    if (expired) throw new DatabaseTimeoutError('DB_ACQUIRE_TIMEOUT');
    if (bounds.queryMs > 0) {
      completionTimer = setTimeout(() => rejectTimeout(new DatabaseTimeoutError('DB_QUERY_TIMEOUT')), bounds.queryMs);
    }
    let active = true;
    const scoped = boundSql(sql, bounds, () => {
      if (!active || !effects.isActive()) throw new DatabaseTimeoutError('DB_QUERY_TIMEOUT');
    }, null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = effects.run(() => callback(scoped));
      const pending = Array.isArray(work) ? Promise.all(work) : Promise.resolve(work);
      if (bounds.queryMs === 0) return await pending;
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new DatabaseTimeoutError('DB_QUERY_TIMEOUT');
            rejectTimeout(error);
            reject(error);
          }, bounds.queryMs);
        }),
      ]);
    } finally { active = false; effects.close(); clearTimeout(timer); }
  };
  let pending: Promise<unknown>;
  try {
    pending = Reflect.apply(Reflect.get(target, method), target, [...args.slice(0, -1), run]) as Promise<unknown>;
  } catch (error) {
    checkouts?.delete(deadline);
    effects.close();
    throw error;
  }
  // Stop the acquire deadline once the callback receives its connection.
  // The metric still covers the entire transaction, including COMMIT.
  const checkout = acquire(Promise.race([
    pending.then(() => undefined), started,
  ]), bounds.acquireMs, () => undefined).then(() => pending).catch(error => {
    if (error instanceof DatabaseTimeoutError && error.code === 'DB_ACQUIRE_TIMEOUT') expired = true;
    throw error;
  });
  return Promise.race([checkout, deadline]).then(async value => {
    checkouts?.delete(deadline);
    clearTimeout(completionTimer);
    await effects.committed();
    return value;
  }).finally(() => { checkouts?.delete(deadline); effects.close(); clearTimeout(completionTimer); });
}

async function reservation(target: Sql, bounds: DatabaseBounds, assertActive: () => void, checkouts: Checkouts) {
  assertActive();
  const pending = target.reserve();
  checkouts?.set(pending, performance.now());
  try {
    const reserved = await acquire(pending, bounds.acquireMs, late => late.release());
    // The reservation owns the slot; its queries must not double count.
    return boundSql(reserved, bounds, assertActive, checkouts, pending);
  } catch (error) {
    checkouts?.delete(pending);
    throw error;
  }
}

/** Keep SQL helpers/fragments intact; wrap only executable queries and scopes. */
export function boundSql<T extends Sql>(
  sql: T, bounds: DatabaseBounds, assertActive: () => void = () => undefined, checkouts: Checkouts = new Map(),
  reservedCheckout?: object,
): T {
  const queryCheckouts = reservedCheckout ? null : checkouts;
  const wrap = (value: unknown) => value && typeof value === 'object' && 'cancel' in value && 'then' in value
    ? boundQuery(value as Pending, bounds, assertActive, queryCheckouts) : value;
  return new Proxy(sql, {
    apply(target, thisArg, args) { assertActive(); return wrap(Reflect.apply(target, thisArg, args)); },
    get(target, property) {
      if (property === POOL_HEALTH) return poolHealth(target, checkouts);
      if (property === 'PostgresError') return target.PostgresError;
      if (property === 'release' && reservedCheckout) {
        return () => {
          try { return Reflect.apply(Reflect.get(target, property) as () => void, target, []); }
          finally { checkouts?.delete(reservedCheckout); }
        };
      }
      if (property === 'begin' || property === 'savepoint') {
        return (...args: unknown[]) => { assertActive(); return transaction(target, property, args, bounds, queryCheckouts); };
      }
      if (property === 'reserve') {
        return () => reservation(target, bounds, assertActive, checkouts);
      }
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => { assertActive(); return wrap(Reflect.apply(value, target, args)); };
    },
  });
}
