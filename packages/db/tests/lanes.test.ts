import { describe, expect, it, vi } from 'vitest';
import { backgroundBudget, databaseLane, inDatabaseLane, LaneAdmission, withDatabaseLane } from '../src/lanes';
import { backgroundTimeout } from '../src/lane-pool';
import { LaneObserver, queryFingerprint } from '../src/lane-observer';

describe('kernel lanes', () => {
  it.each([1, 2, 3, 4, 5])('reserves request-only capacity at max %s', max => {
    expect(backgroundBudget(max)).toBeLessThan(max);
    expect(backgroundBudget(max)).toBeLessThanOrEqual(2);
  });

  it('inherits context across awaits and restores the request default, including rejected work', async () => {
    const wrapped = inDatabaseLane('mail-audit', async (input: number) => {
      await Promise.resolve();
      expect(databaseLane()).toBe('mail-audit');
      return input;
    });
    expect(await wrapped(4)).toBe(4);
    await expect(withDatabaseLane('cron', async () => { throw new Error('test failure'); })).rejects.toThrow('test failure');
    expect(databaseLane()).toBe('request');
  });

  it('caps each lane at one and all background lanes at two without blocking request or run-history', async () => {
    const pool = new LaneAdmission(5);
    const signal = new AbortController().signal;
    const release = await pool.acquire('mail-audit', signal);
    const releaseOther = await pool.acquire('dfos-emit', signal);
    let admitted = false;
    const third = pool.acquire('warp-meter-replay', signal).then(done => { admitted = true; return done; });
    const same = pool.acquire('mail-audit', signal);
    await Promise.resolve();
    expect(admitted).toBe(false);
    (await pool.acquire('request', signal))();
    (await pool.acquire('run-history', signal))();
    release(); release(); // idempotent release must not widen the budget
    (await third)();
    (await same)();
    releaseOther();
  });

  it('removes canceled waiters and refuses background work at a one-slot maximum', async () => {
    const signal = new AbortController();
    const pool = new LaneAdmission(2);
    const release = await pool.acquire('cron', signal.signal);
    const controller = new AbortController();
    const waiting = pool.acquire('dfos-emit', controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'DB_ACQUIRE_TIMEOUT' });
    release();
    await expect(pool.acquire('cron', controller.signal)).rejects.toMatchObject({ code: 'DB_ACQUIRE_TIMEOUT' });
    await expect(new LaneAdmission(1).acquire('cron', signal.signal)).rejects.toMatchObject({ code: 'DB_ACQUIRE_TIMEOUT' });
  });

  it('bounds the admission queue without reserving a physical slot for overflow', async () => {
    const pool = new LaneAdmission(5);
    const controller = new AbortController();
    const release = await pool.acquire('cron', controller.signal);
    const waiting = Array.from({ length: 100 }, () => pool.acquire('cron', controller.signal).catch(error => error));
    await expect(pool.acquire('cron', controller.signal)).rejects.toMatchObject({ code: 'DB_ACQUIRE_TIMEOUT' });
    controller.abort();
    await Promise.all(waiting);
    release();
  });

  it.each([2, 100, 10_000, 60_000])('keeps background hold bounds below acquire %s', acquire => {
    expect(backgroundTimeout(acquire)).toBeGreaterThan(0);
    expect(backgroundTimeout(acquire)).toBeLessThan(acquire);
  });
  it.each([0, 1])('rejects an unbounded or unusably short kernel acquire deadline %s', acquire => {
    expect(() => backgroundTimeout(acquire)).toThrow('DB_ACQUIRE_TIMEOUT_MS');
  });

  it('counts failed waits separately and does not create phantom holders for unknown scopes', () => {
    const observer = new LaneObserver(async () => [], vi.fn(), () => 20);
    observer.failedAcquire('cron', 5);
    observer.queryStarted({}, 'unknown')();
    expect(observer.metrics.get('cron')).toEqual({ acquires: 0, failedAcquires: 1, queries: 0, waitMs: 15, holdMs: 0 });
    expect(observer.holders.size).toBe(0);
  });
});

describe('safe holder measurements', () => {
  it('records acquire wait separately from physical hold and rate limits concurrent snapshots', async () => {
    let now = 20;
    const log = vi.fn();
    const sample = vi.fn().mockResolvedValue([{ pid: 5 }]);
    const observer = new LaneObserver(sample, log, () => now);
    const key = {};
    observer.acquired(key, 'dfos-emit', queryFingerprint("SELECT 'private-marker'"), 5);
    const finished = observer.queryStarted(key, queryFingerprint('SELECT ?'));
    now = 70;
    await Promise.all([observer.snapshot('acquire-wait', 'request'), observer.snapshot('DB_ACQUIRE_TIMEOUT', 'request')]);
    expect(sample).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toMatchObject({
      holders: [{ lane: 'dfos-emit', holdMs: 50 }],
      metrics: { 'dfos-emit': { acquires: 1, waitMs: 15, queries: 0, holdMs: 0 } },
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-marker');
    finished(); finished();
    observer.released(key);
    observer.released(key);
    expect(observer.metrics.get('dfos-emit')).toEqual({ acquires: 1, failedAcquires: 0, queries: 1, waitMs: 15, holdMs: 50 });
    expect(observer.holders.size).toBe(0);
    now += 60_000;
    await observer.snapshot('DB_ACQUIRE_TIMEOUT', 'request');
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('sorts and truncates holders and never logs a sample exception', async () => {
    const log = vi.fn();
    const observer = new LaneObserver(async () => { throw new Error('private-marker'); }, log, () => 100);
    for (let i = 0; i < 12; i++) observer.acquired({}, 'cron', queryFingerprint(`select ${i}`), 0);
    await observer.snapshot('acquire-wait', 'request');
    expect(log.mock.calls[0][0].holders).toHaveLength(10);
    expect(log.mock.calls[0][0].activity).toEqual({ unavailable: true });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-marker');
  });

  it('fingerprints query shapes, not literal values or parameter values', () => {
    expect(queryFingerprint("SELECT 'secret-one', 123")).toBe(queryFingerprint("SELECT 'secret-two', 456"));
    expect(queryFingerprint('SELECT $1')).toMatch(/^[a-f0-9]{16}$/);
    expect(queryFingerprint('SELECT $1')).not.toBe(queryFingerprint('UPDATE t SET v=$1'));
  });
});
