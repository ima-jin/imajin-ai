import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boundSql, getPoolHealth, isPoolCheckoutStuck, timeoutSetting } from '../src/bounds';
import { deferAfterCommit } from '../src/transaction-effects';

const bounds = { acquireMs: 100, queryMs: 400 };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(assigned = false) {
  const pending = deferred<unknown>();
  const query = Object.assign(pending.promise, {
    state: assigned ? {} : null,
    cancel: vi.fn(() => pending.reject(new Error('cancelled'))),
    values() { return this; },
    raw() { return this; },
  });
  const sql = Object.assign(vi.fn(() => query), { unsafe: vi.fn(() => query), options: { max: 10 } });
  return { ...pending, query, sql: sql as unknown as ReturnType<typeof postgres> };
}
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('shared DB bounds', () => {
  it('counts only execution, reuses one entry, and resets to numeric zero after success', async () => {
    const f = fixture(true);
    const sql = boundSql(f.sql, bounds);
    const query = sql.unsafe('SELECT 1').raw();
    expect(getPoolHealth(sql)).toEqual({ max: 10, inFlight: 0, oldestCheckoutMs: 0 });
    const first = Promise.resolve(query);
    await vi.advanceTimersByTimeAsync(20);
    const second = Promise.resolve(query);
    await vi.advanceTimersByTimeAsync(30);
    expect(getPoolHealth(sql)).toEqual({ max: 10, inFlight: 1, oldestCheckoutMs: 50 });
    f.resolve([]);
    await Promise.all([first, second]);
    expect(getPoolHealth(sql)).toEqual({ max: 10, inFlight: 0, oldestCheckoutMs: 0 });
    await query;
    expect(getPoolHealth(sql).inFlight).toBe(0);
  });
  it('uses the oldest outstanding start, independently of wall-clock changes and other pools', async () => {
    const first = fixture(true);
    const second = fixture(true);
    const raw = Object.assign(vi.fn(), { options: { max: 2 } });
    raw.mockReturnValueOnce(first.query).mockReturnValueOnce(second.query);
    const sql = boundSql(raw as unknown as typeof first.sql, { acquireMs: 0, queryMs: 0 });
    const a = Promise.resolve(sql`SELECT 1`);
    await vi.advanceTimersByTimeAsync(100);
    const b = Promise.resolve(sql`SELECT 2`);
    await vi.advanceTimersByTimeAsync(50);
    vi.setSystemTime(new Date('2000-01-01'));
    expect(getPoolHealth(sql)).toEqual({ max: 2, inFlight: 2, oldestCheckoutMs: 150 });
    expect(getPoolHealth(boundSql(fixture().sql, bounds)).inFlight).toBe(0);
    first.resolve([]);
    await a;
    expect(getPoolHealth(sql).oldestCheckoutMs).toBe(50);
    second.resolve([]);
    await b;
    expect(getPoolHealth(sql).inFlight).toBe(0);
  });
  it.each(['error', 'acquire', 'query', 'cancel'])('removes the entry on %s settlement', async kind => {
    const f = fixture(kind !== 'acquire');
    const sql = boundSql(f.sql, bounds);
    const query = sql.unsafe('SELECT 1');
    const settled = expect(query).rejects.toThrow();
    expect(getPoolHealth(sql).inFlight).toBe(1);
    if (kind === 'error') f.reject(new Error('failed'));
    else if (kind === 'cancel') query.cancel();
    else await vi.advanceTimersByTimeAsync(401);
    await settled;
    expect(getPoolHealth(sql)).toEqual({ max: 10, inFlight: 0, oldestCheckoutMs: 0 });
  });
  it('removes deadline entries even when cancellation cannot settle the underlying query', async () => {
    const f = fixture(true);
    Object.assign(f.query, { canceller: () => new Promise(() => undefined) });
    const sql = boundSql(f.sql, bounds);
    const settled = expect(sql`SELECT 1`).rejects.toThrow('DB_QUERY_TIMEOUT');
    await vi.advanceTimersByTimeAsync(401);
    await settled;
    expect(getPoolHealth(sql).inFlight).toBe(0);
    f.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getPoolHealth(sql).inFlight).toBe(0);
  });
  it.each(['success', 'error', 'deadline', 'throw'])('tracks the whole transaction once through %s', async kind => {
    const f = fixture(true);
    const commit = deferred<unknown>();
    Object.assign(f.sql, {
      begin: (callback: (sql: typeof f.sql) => unknown) => {
        if (kind === 'throw') throw new Error('synchronous failure');
        return Promise.resolve(callback(f.sql)).then(() => commit.promise);
      },
      savepoint: (callback: (sql: typeof f.sql) => unknown) => Promise.resolve(callback(f.sql)),
    });
    const sql = boundSql(f.sql, bounds);
    if (kind === 'throw') {
      expect(() => sql.begin(() => undefined)).toThrow('synchronous failure');
    } else {
      const work = sql.begin(async tx => {
        await tx.savepoint(async nested => {
          const query = Promise.resolve(nested`SELECT 1`);
          await Promise.resolve();
          expect(getPoolHealth(sql).inFlight).toBe(1);
          f.resolve([]);
          await query;
        });
      });
      const settled = kind === 'success' ? work : expect(work).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(20);
      expect(getPoolHealth(sql)).toEqual({ max: 10, inFlight: 1, oldestCheckoutMs: 20 });
      if (kind === 'success') commit.resolve('committed');
      else if (kind === 'error') commit.reject(new Error('commit failed'));
      else await vi.advanceTimersByTimeAsync(401);
      await settled;
    }
    expect(getPoolHealth(sql).inFlight).toBe(0);
  });
  it.each(['release', 'reject', 'deadline'])('tracks reservations through %s without double counting queries', async kind => {
    const f = fixture(true);
    const connection = deferred<ReturnType<typeof postgres>>();
    const release = vi.fn();
    Object.assign(f.sql, { reserve: () => connection.promise, release });
    const sql = boundSql(f.sql, bounds);
    const reserved = sql.reserve();
    expect(getPoolHealth(sql).inFlight).toBe(1);
    if (kind === 'release') {
      connection.resolve(f.sql);
      const scoped = await reserved;
      const query = Promise.resolve(scoped`SELECT 1`);
      await vi.advanceTimersByTimeAsync(10);
      expect(getPoolHealth(sql).inFlight).toBe(1);
      f.resolve([]);
      await query;
      expect(getPoolHealth(sql).inFlight).toBe(1);
      scoped.release();
      expect(release).toHaveBeenCalledOnce();
    } else {
      const settled = expect(reserved).rejects.toThrow();
      if (kind === 'reject') connection.reject(new Error('checkout failed'));
      else await vi.advanceTimersByTimeAsync(101);
      await settled;
      if (kind === 'deadline') {
        connection.resolve(f.sql);
        await vi.advanceTimersByTimeAsync(0);
        expect(release).toHaveBeenCalledOnce();
      }
    }
    expect(getPoolHealth(sql)).toEqual({ max: 10, inFlight: 0, oldestCheckoutMs: 0 });
  });
  it('uses a strict five-minute default, supports overrides, and lets zero disable the signal', () => {
    const pool = { max: 10, inFlight: 1, oldestCheckoutMs: 300_000 };
    expect(isPoolCheckoutStuck(pool, {})).toBe(false);
    pool.oldestCheckoutMs++;
    expect(isPoolCheckoutStuck(pool, {})).toBe(true);
    expect(isPoolCheckoutStuck(pool, { DB_POOL_CHECKOUT_THRESHOLD_MS: '0' })).toBe(false);
    expect(isPoolCheckoutStuck({ ...pool, oldestCheckoutMs: 11 }, { DB_POOL_CHECKOUT_THRESHOLD_MS: '10' })).toBe(true);
  });
  it.each(['-1', '', '1.5', 'NaN', '2147483648'])('rejects invalid pool threshold %s', value => {
    expect(() => isPoolCheckoutStuck(
      { max: 10, inFlight: 0, oldestCheckoutMs: 0 }, { DB_POOL_CHECKOUT_THRESHOLD_MS: value },
    )).toThrow('DB_POOL_CHECKOUT_THRESHOLD_MS must be a non-negative integer');
  });
  it('preserves the native error constructor rather than wrapping it as a method', () => {
    const f = fixture();
    class DriverError extends Error {}
    Object.assign(f.sql, { PostgresError: DriverError });
    expect(boundSql(f.sql, bounds).PostgresError).toBe(DriverError);
  });
  it('refuses new and pre-created SQL after a transaction expires', async () => {
    const f = fixture();
    let late!: typeof f.sql;
    let query!: ReturnType<typeof f.sql.unsafe>;
    Object.assign(f.sql, { begin: (callback: (sql: typeof f.sql) => unknown) => Promise.resolve(callback(f.sql)) });
    const pending = expect(boundSql(f.sql, bounds).begin(async tx => {
      late = tx;
      query = tx.unsafe('SELECT 1');
      await new Promise(() => undefined);
    })).rejects.toMatchObject({ code: 'DB_QUERY_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(401);
    await pending;
    expect(() => late.unsafe('SELECT 2')).toThrow('DB_QUERY_TIMEOUT');
    await expect(Promise.resolve(query)).rejects.toThrow('DB_QUERY_TIMEOUT');
  });
  it.each(['reject', 'throw'])('observes cancellation transport %s without retaining the caller', async kind => {
    const f = fixture(true);
    const canceller = vi.fn(() => {
      if (kind === 'throw') throw new Error('cancel transport failed');
      return Promise.reject(new Error('cancel transport failed'));
    });
    Object.assign(f.query, { canceller });
    const pending = expect(boundSql(f.sql, bounds).unsafe('SELECT 1')).rejects.toMatchObject({ code: 'DB_QUERY_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(401);
    await pending;
    expect(canceller).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('delivers effects only after a successful transaction completes', async () => {
    const f = fixture();
    let committed = false;
    let sql: typeof f.sql;
    const deliver = vi.fn(async () => {
      expect(committed).toBe(true);
      expect(getPoolHealth(sql).inFlight).toBe(0);
    });
    Object.assign(f.sql, { begin: async (callback: (sql: typeof f.sql) => unknown) => {
      const value = await callback(f.sql);
      committed = true;
      return value;
    } });
    sql = boundSql(f.sql, bounds);
    expect(await sql.begin(async () => {
      deferAfterCommit(deliver);
      return 'result';
    })).toBe('result');
    expect(deliver).toHaveBeenCalledOnce();
  });
  it('never delivers queued self-HTTP on rollback', async () => {
    const f = fixture();
    Object.assign(f.sql, { begin: (callback: (sql: typeof f.sql) => unknown) => Promise.resolve(callback(f.sql)) });
    const deliver = vi.fn();
    await expect(boundSql(f.sql, bounds).begin(async () => {
      deferAfterCommit(deliver);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(deliver).not.toHaveBeenCalled();
  });
  it('bounds a stalled COMMIT even after the callback has completed', async () => {
    const f = fixture();
    const deliver = vi.fn();
    Object.assign(f.sql, { begin: async (callback: (sql: typeof f.sql) => unknown) => {
      await callback(f.sql);
      return new Promise(() => undefined);
    } });
    const pending = expect(boundSql(f.sql, bounds).begin(async () => { deferAfterCommit(deliver); }))
      .rejects.toMatchObject({ code: 'DB_QUERY_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(401);
    await pending;
    expect(deliver).not.toHaveBeenCalled();
  });
  it.each(['-1', 'NaN', '', '1.5', '1e4', 'Infinity', '2147483648', '9007199254740992'])('rejects invalid setting %s', value => {
    expect(() => timeoutSetting({ TIMEOUT: value }, 'TIMEOUT', 100)).toThrow('non-negative integer');
  });
  it('allows explicit zero opt-out and a positive override', () => {
    expect(timeoutSetting({}, 'TIMEOUT', 100)).toBe(100);
    expect(timeoutSetting({ TIMEOUT: '0' }, 'TIMEOUT', 100)).toBe(0);
    expect(timeoutSetting({ TIMEOUT: '250' }, 'TIMEOUT', 100)).toBe(250);
  });
  it('rejects queued work within the acquire bound and cancels it', async () => {
    const f = fixture();
    const sql = boundSql(f.sql, bounds);
    const pending = expect(sql.unsafe('SELECT 1').values()).rejects.toMatchObject({ code: 'DB_ACQUIRE_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(101);
    await pending;
    expect(f.query.cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('uses the total query bound for assigned work and cancels a stalled response', async () => {
    const f = fixture(true);
    const pending = expect(boundSql(f.sql, bounds)`SELECT 1`).rejects.toMatchObject({ code: 'DB_QUERY_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(101);
    expect(f.query.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    await pending;
    expect(f.query.cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps queries lazy, chainable, reusable, and cleans timers after success', async () => {
    const f = fixture();
    const query = boundSql(f.sql, bounds).unsafe('SELECT 1').raw();
    expect(vi.getTimerCount()).toBe(0);
    const first = Promise.resolve(query);
    await vi.advanceTimersByTimeAsync(0);
    f.resolve([{ value: 1 }]);
    expect(await first).toEqual([{ value: 1 }]);
    expect(await query).toEqual([{ value: 1 }]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('supports catch/finally/execute and explicit client opt-out', async () => {
    const f = fixture(true);
    const query = boundSql(f.sql, { acquireMs: 0, queryMs: 0 }).unsafe('SELECT 1').execute();
    const done = vi.fn();
    const pending = query.catch(() => []).finally(done);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.query.cancel).not.toHaveBeenCalled();
    f.reject(new Error('failure'));
    expect(await pending).toEqual([]);
    expect(done).toHaveBeenCalledOnce();
  });
  it('releases a reservation that arrives after the caller times out', async () => {
    const connection = deferred<ReturnType<typeof postgres>>();
    const release = vi.fn();
    const f = fixture();
    Object.assign(f.sql, { reserve: () => connection.promise });
    const pending = expect(boundSql(f.sql, bounds).reserve()).rejects.toMatchObject({ code: 'DB_ACQUIRE_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(101);
    await pending;
    connection.resolve(Object.assign(f.sql, { release }));
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledOnce();
  });
  it('never executes a transaction callback after a late checkout', async () => {
    const checkout = deferred<void>();
    const f = fixture();
    const begin = vi.fn(async (callback: (sql: typeof f.sql) => unknown) => {
      await checkout.promise;
      return callback(f.sql);
    });
    Object.assign(f.sql, { begin });
    const callback = vi.fn();
    const pending = expect(boundSql(f.sql, bounds).begin(callback)).rejects.toMatchObject({ code: 'DB_ACQUIRE_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(101);
    await pending;
    checkout.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(callback).not.toHaveBeenCalled();
  });
  it('does not apply the acquire timer to an already running transaction', async () => {
    const work = deferred<unknown>();
    const f = fixture();
    Object.assign(f.sql, { begin: (callback: (sql: typeof f.sql) => unknown) => Promise.resolve(callback(f.sql)) });
    const pending = boundSql(f.sql, bounds).begin(() => work.promise);
    await vi.advanceTimersByTimeAsync(200);
    work.resolve('committed');
    expect(await pending).toBe('committed');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('bounds a transaction callback that never finishes', async () => {
    const f = fixture();
    Object.assign(f.sql, { begin: (callback: (sql: typeof f.sql) => unknown) => Promise.resolve(callback(f.sql)) });
    const pending = expect(boundSql(f.sql, bounds).begin(() => new Promise(() => undefined)))
      .rejects.toMatchObject({ code: 'DB_QUERY_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(401);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });
});
