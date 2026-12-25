import type postgres from 'postgres';
import { DatabaseTimeoutError, type DatabaseBounds } from './bounds';
import { databaseLane, isBackgroundLane, LaneAdmission, type DatabaseLane } from './lanes';
import { LaneObserver, queryFingerprint } from './lane-observer';

type Sql = ReturnType<typeof postgres>;
type Reserved = Awaited<ReturnType<Sql['reserve']>>;
// postgres.js 3.x exposes handler/state on its lazy Query (bounds.ts also uses state).
// Retaining the original Query preserves fragments, row modes and cancellation.
interface Query extends Promise<unknown> {
  handler: (query: Query) => void;
  strings: readonly string[];
  state: unknown;
  cancelled: unknown;
  reject: (error: unknown) => void;
}

export function backgroundTimeout(acquireMs: number): number {
  if (acquireMs < 2) throw new Error('Kernel lane policy requires DB_ACQUIRE_TIMEOUT_MS >= 2');
  return Math.min(2000, Math.floor(acquireMs / 2));
}

export function laneSql<T extends Sql>(sql: T, bounds: DatabaseBounds, observer: LaneObserver): T {
  const admission = new LaneAdmission(sql.options.max);
  const holdMs = backgroundTimeout(bounds.acquireMs);
  const processName = `kernel:${process.pid}`;
  const applicationName = (lane: DatabaseLane) => `kernel:${lane}:${process.pid}`;

  async function configure(connection: Reserved, lane: DatabaseLane): Promise<void> {
    const background = isBackgroundLane(lane);
    await connection`
      SELECT set_config('application_name', ${applicationName(lane)}, false),
        set_config('statement_timeout', ${String(background ? holdMs : sql.options.connection.statement_timeout)}, false),
        set_config('idle_in_transaction_session_timeout', ${String(background ? holdMs : sql.options.connection.idle_in_transaction_session_timeout)}, false)
    `;
  }

  async function release(connection: Reserved, permit: () => void): Promise<void> {
    try {
      // Session settings must never bleed from a retry into the next request.
      await connection`
        SELECT set_config('application_name', ${applicationName('request')}, false),
          set_config('statement_timeout', ${String(sql.options.connection.statement_timeout)}, false),
          set_config('idle_in_transaction_session_timeout', ${String(sql.options.connection.idle_in_transaction_session_timeout)}, false)
      `;
    } finally { connection.release(); permit(); }
  }

  async function checkout(lane: DatabaseLane, signal: AbortSignal): Promise<{ connection: Reserved; permit: () => void }> {
    const permit = await admission.acquire(lane, signal);
    try {
      const connection = await sql.reserve();
      if (signal.aborted) {
        connection.release();
        throw new DatabaseTimeoutError('DB_ACQUIRE_TIMEOUT');
      }
      return { connection, permit };
    } catch (error) { permit(); throw error; }
  }

  function wrapQuery(value: unknown, scopeKey?: object): unknown {
    if (!value || typeof value !== 'object' || !('handler' in value) || !('cancel' in value)) return value;
    const query = value as unknown as Query;
    const handler = query.handler;
    const lane = databaseLane();
    query.handler = () => {
      const started = performance.now();
      const fingerprint = queryFingerprint(query.strings.join(' ? '));
      if (scopeKey) {
        const finished = observer.queryStarted(scopeKey, fingerprint);
        void query.then(finished, finished);
        handler(query);
        return;
      }
      const controller = new AbortController();
      let failed = false;
      const failAcquire = () => {
        if (failed) return;
        failed = true;
        observer.failedAcquire(lane, started);
        void observer.snapshot('DB_ACQUIRE_TIMEOUT', lane);
      };
      const slow = setTimeout(() => { void observer.snapshot('acquire-wait', lane); }, Math.min(1000, bounds.acquireMs));
      const deadline = setTimeout(() => {
        controller.abort();
        if (!query.state) {
          query.reject(new DatabaseTimeoutError('DB_ACQUIRE_TIMEOUT'));
          failAcquire();
        }
      }, bounds.acquireMs);
      const run = async () => {
        const { connection, permit } = await checkout(lane, controller.signal);
        try {
          if (query.cancelled || controller.signal.aborted) return;
          observer.acquired(query, lane, fingerprint, started);
          await configure(connection, lane);
          if (query.cancelled || controller.signal.aborted) return;
          clearTimeout(slow);
          clearTimeout(deadline);
          // Submit the original query on this reserved socket, never the root queue.
          const socketQuery = connection.unsafe('') as unknown as Query;
          const finished = observer.queryStarted(query, fingerprint);
          try { socketQuery.handler(query); await query; }
          finally { finished(); }
        } finally {
          try { await release(connection, permit); }
          finally { observer.released(query); }
        }
      };
      void run().catch(error => {
        if (error instanceof DatabaseTimeoutError && error.code === 'DB_ACQUIRE_TIMEOUT') failAcquire();
        query.reject(error);
      }).finally(() => {
        clearTimeout(slow); clearTimeout(deadline);
      });
    };
    return query;
  }

  function scope(connection: Sql, key: object): Sql {
    return new Proxy(connection, {
      apply(target, thisArg, args) { return wrapQuery(Reflect.apply(target, thisArg, args), key); },
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        if (property === 'savepoint') return (...args: unknown[]) => savepoint(value, target, args, key);
        return (...args: unknown[]) => wrapQuery(Reflect.apply(value, target, args), key);
      },
    });
  }

  function savepoint(method: (...args: unknown[]) => unknown, connection: Sql, args: unknown[], key: object) {
    const callback = args.at(-1) as (sql: Sql) => unknown;
    return Reflect.apply(method, connection, [...args.slice(0, -1), (nested: Sql) => callback(scope(nested, key))]);
  }

  async function begin(args: unknown[]): Promise<unknown> {
    const lane = databaseLane();
    const controller = new AbortController();
    const started = performance.now();
    const key = {};
    const timer = setTimeout(() => {
      controller.abort();
      observer.failedAcquire(lane, started);
      void observer.snapshot('DB_ACQUIRE_TIMEOUT', lane);
    }, bounds.acquireMs);
    const slow = setTimeout(() => { void observer.snapshot('acquire-wait', lane); }, Math.min(1000, bounds.acquireMs));
    const permit = await admission.acquire(lane, controller.signal).catch(error => {
      if (!controller.signal.aborted) {
        observer.failedAcquire(lane, started);
        void observer.snapshot('DB_ACQUIRE_TIMEOUT', lane);
      }
      clearTimeout(timer); clearTimeout(slow); throw error;
    });
    const callback = args.at(-1) as (connection: Sql) => unknown;
    try {
      return await Reflect.apply(sql.begin, sql, [...args.slice(0, -1), async (connection: Sql) => {
        clearTimeout(timer); clearTimeout(slow);
        if (controller.signal.aborted) throw new DatabaseTimeoutError('DB_ACQUIRE_TIMEOUT');
        observer.acquired(key, lane, queryFingerprint('transaction'), started);
        const background = isBackgroundLane(lane);
        await connection`
          SELECT set_config('application_name', ${applicationName(lane)}, true),
            set_config('statement_timeout', ${String(background ? holdMs : sql.options.connection.statement_timeout)}, true),
            set_config('idle_in_transaction_session_timeout', ${String(background ? holdMs : sql.options.connection.idle_in_transaction_session_timeout)}, true)
        `;
        const work = callback(scope(connection, key));
        return Array.isArray(work) ? Promise.all(work) : work;
      }]);
    } finally {
      clearTimeout(timer); clearTimeout(slow);
      observer.released(key); permit();
    }
  }

  async function reserve() {
    const lane = databaseLane();
    // Background callers must use begin(), which also bounds idle holds.
    if (isBackgroundLane(lane)) throw new Error('Background lanes must use a bounded transaction');
    const started = performance.now();
    const key = {};
    let expired = false;
    const slow = setTimeout(() => { void observer.snapshot('acquire-wait', lane); }, Math.min(1000, bounds.acquireMs));
    const timer = setTimeout(() => {
      expired = true;
      observer.failedAcquire(lane, started);
      void observer.snapshot('DB_ACQUIRE_TIMEOUT', lane);
    }, bounds.acquireMs);
    let connection: Reserved;
    try {
      connection = await sql.reserve();
      if (expired) { connection.release(); throw new DatabaseTimeoutError('DB_ACQUIRE_TIMEOUT'); }
    } finally { clearTimeout(slow); clearTimeout(timer); }
    observer.acquired(key, lane, queryFingerprint('reservation'), started);
    try { await configure(connection, lane); }
    catch (error) { connection.release(); observer.released(key); throw error; }
    const scoped = scope(connection as unknown as Sql, key);
    let released = false;
    const clearHolder = () => observer.released(key);
    return new Proxy(scoped, {
      get(reserved, property) {
        if (property === 'release') return () => {
          if (released) return;
          released = true;
          void release(connection, clearHolder).catch(clearHolder);
        };
        return Reflect.get(reserved, property);
      },
    });
  }

  return new Proxy(sql, {
    apply(target, thisArg, args) { return wrapQuery(Reflect.apply(target, thisArg, args)); },
    get(target, property) {
      if (property === 'begin') return (...args: unknown[]) => begin(args);
      if (property === 'reserve') return reserve;
      if (property === 'listen' || property === 'subscribe') {
        return () => { throw new Error(`${processName}: dedicated listeners are not part of the kernel pool budget`); };
      }
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function' || property === 'PostgresError') return value;
      return (...args: unknown[]) => wrapQuery(Reflect.apply(value, target, args));
    },
  });
}
