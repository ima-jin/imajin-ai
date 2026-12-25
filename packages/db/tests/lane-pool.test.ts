import { afterEach, expect, it, vi } from 'vitest';
import type { getClient } from '../src/client';
import { boundSql } from '../src/bounds';
import { laneSql } from '../src/lane-pool';
import { LaneObserver } from '../src/lane-observer';
import { withDatabaseLane } from '../src/lanes';

type Sql = ReturnType<typeof getClient>;
type Values = readonly unknown[];

class LazyQuery extends Promise<unknown> {
  static get [Symbol.species]() { return Promise; }
  state: object | null = null;
  cancelled = false;
  executed = false;
  resolve!: (value: unknown) => void;
  reject!: (error: unknown) => void;
  constructor(readonly strings: readonly string[], readonly args: Values, public handler: (query: LazyQuery) => void) {
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    super((yes, no) => { resolve = yes; reject = no; });
    this.resolve = resolve; this.reject = reject;
  }
  handle() {
    if (!this.executed) { this.executed = true; this.handler(this); }
  }
  then<TResult1 = unknown, TResult2 = never>(
    yes?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
    no?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    this.handle();
    return super.then(yes, no);
  }
  cancel() { this.cancelled = true; this.reject(new Error('cancelled')); }
  values() { return this; }
  execute() { this.handle(); return this; }
}

function fixture() {
  const held: LazyQuery[] = [];
  const sent: string[] = [];
  const settings: Values[] = [];
  let sockets = 0;
  let maxSockets = 0;
  const waiting: Array<() => void> = [];
  const handler = (query: LazyQuery) => {
    query.state = {};
    const text = query.strings.join('?');
    sent.push(text);
    if (text.includes('set_config')) { settings.push(query.args); query.resolve([]); }
    else if (text.includes('slow')) held.push(query);
    else query.resolve([{ value: 1 }]);
  };
  function makeSql() {
    const sql = Object.assign((strings: TemplateStringsArray | string, ...args: unknown[]) =>
      Array.isArray(strings) ? new LazyQuery(strings, args, handler) : { identifier: strings }, {
      options: { max: 5, connection: { statement_timeout: 30_000, idle_in_transaction_session_timeout: 60_000 } },
      unsafe: (text: string, args: Values = []) => new LazyQuery([text], args, handler),
      json: (value: unknown) => ({ json: value }),
      release: vi.fn(() => { sockets--; waiting.shift()?.(); }),
      PostgresError: Error,
    });
    return sql;
  }
  const raw = Object.assign(makeSql(), {
    reserve: vi.fn(async () => {
      if (sockets >= 5) await new Promise<void>(resolve => waiting.push(resolve));
      sockets++; maxSockets = Math.max(maxSockets, sockets);
      return makeSql();
    }),
    begin: vi.fn(async (...args: unknown[]) => {
      const connection = await raw.reserve();
      const callback = args.at(-1) as (connection: unknown) => Promise<unknown>;
      try { return await callback(connection); }
      finally { connection.release(); }
    }),
    end: vi.fn(),
  });
  const log = vi.fn();
  const observer = new LaneObserver(async () => [], log);
  const sql = boundSql(laneSql(raw as unknown as Sql, { acquireMs: 100, queryMs: 1000 }, observer), { acquireMs: 100, queryMs: 1000 });
  return { sql, raw, held, sent, settings, observer, log, sockets: () => sockets, maxSockets: () => maxSockets };
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
afterEach(() => vi.useRealTimers());

it('saturates background work while three request checkouts still acquire without waiting for it', async () => {
  const f = fixture();
  const one = withDatabaseLane('dfos-emit', () => Promise.resolve(f.sql`slow one`));
  const two = withDatabaseLane('mail-audit', () => Promise.resolve(f.sql`slow two`));
  const queued = withDatabaseLane('warp-meter-replay', () => Promise.resolve(f.sql`slow queued`));
  await flush();
  expect(f.held).toHaveLength(2);
  expect(await Promise.all([f.sql`request one`, f.sql`request two`, f.sql`request three`])).toHaveLength(3);
  expect(f.maxSockets()).toBe(5);
  expect(f.sent).not.toContain('slow queued');
  f.held[0].resolve([]);
  await one; await flush();
  expect(f.held).toHaveLength(3);
  f.held[1].resolve([]); f.held[2].resolve([]);
  await Promise.all([two, queued]); await flush();
  expect(f.sockets()).toBe(0);
  expect(f.observer.holders.size).toBe(0);
  expect(f.settings.some(values => values[0] === `kernel:mail-audit:${process.pid}` && values[1] === '50')).toBe(true);
  expect(f.settings.at(-1)).toEqual([`kernel:request:${process.pid}`, '30000', '60000']);
});

it('retains the lane of a lazy query even when a request awaits it outside the context', async () => {
  const f = fixture();
  const lazy = withDatabaseLane('mail-audit', () => f.sql`select 1`);
  await lazy;
  expect(f.settings[0][0]).toBe(`kernel:mail-audit:${process.pid}`);
});

it('a timed-out background query releases its physical slot before admitting the next same-lane query', async () => {
  const f = fixture();
  const one = withDatabaseLane('dfos-emit', () => Promise.resolve(f.sql`slow one`));
  await flush();
  const failed = expect(one).rejects.toThrow('statement timeout');
  const two = withDatabaseLane('dfos-emit', () => Promise.resolve(f.sql`second`));
  await flush();
  expect(f.sent).not.toContain('second');
  f.held[0].reject(new Error('statement timeout'));
  await failed;
  await expect(two).resolves.toEqual([{ value: 1 }]);
  await flush();
  expect(f.sockets()).toBe(0);
});

it('cancels queued admission on deadline and never dispatches the expired query', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const first = withDatabaseLane('cron', () => Promise.resolve(f.sql`slow first`));
  await flush();
  const queued = withDatabaseLane('cron', () => Promise.resolve(f.sql`must not execute`));
  const rejected = expect(queued).rejects.toMatchObject({ code: 'DB_ACQUIRE_TIMEOUT' });
  await flush(); await vi.advanceTimersByTimeAsync(101);
  await rejected;
  f.held[0].resolve([]);
  await first; await flush();
  expect(f.sent).not.toContain('must not execute');
  expect(f.log).toHaveBeenCalledOnce();
});

it('applies transaction-local bounds without double-admitting transaction queries or changing identity', async () => {
  const f = fixture();
  await withDatabaseLane('mail-audit', () => f.sql.begin(async tx => {
    await tx`select ${'parameter-marker'}`;
    await tx.unsafe('select 1');
  }));
  expect(f.settings[0]).toEqual([`kernel:mail-audit:${process.pid}`, '50', '50']);
  expect(f.raw.begin).toHaveBeenCalledOnce();
  expect(f.raw.reserve).toHaveBeenCalledOnce();
  expect(f.observer.metrics.get('mail-audit')?.queries).toBe(3);
  expect(f.sockets()).toBe(0);
  expect(JSON.stringify(f.log.mock.calls)).not.toContain('parameter-marker');
});

it('preserves SQL fragments, helpers, row modes and explicit request reservations', async () => {
  const f = fixture();
  expect(f.sql('identifier')).toEqual({ identifier: 'identifier' });
  expect(f.sql.json({ key: 'value' })).toEqual({ json: { key: 'value' } });
  expect(f.sql.PostgresError).toBe(Error);
  await f.sql`select ${f.sql('identifier')}`.values();
  const reserved = await f.sql.reserve();
  await reserved`select 1`;
  reserved.release();
  await flush();
  expect(f.sockets()).toBe(0);
  await expect(withDatabaseLane('cron', () => f.sql.reserve())).rejects.toThrow('bounded transaction');
  expect(() => f.sql.listen('channel', () => undefined)).toThrow('budget');
  expect(() => f.sql.subscribe('*', () => undefined)).toThrow('budget');
});
