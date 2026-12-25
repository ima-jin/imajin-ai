import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseTimeoutError } from './bounds';

export const DATABASE_LANES = [
  'request', 'run-history', 'warp-meter-replay', 'dfos-emit', 'mail-audit',
  'cron', 'warp-watch', 'tailnet-poll', 'relay-index', 'relay-sync', 'log-sink',
] as const;
export type DatabaseLane = typeof DATABASE_LANES[number];
const CONTEXT = Symbol.for('imajin.db.lane-context');
const shared = globalThis as typeof globalThis & { [CONTEXT]?: AsyncLocalStorage<DatabaseLane> };
const context = shared[CONTEXT] ??= new AsyncLocalStorage<DatabaseLane>();

export function databaseLane(): DatabaseLane { return context.getStore() ?? 'request'; }
export function withDatabaseLane<T>(lane: DatabaseLane, work: () => T): T {
  return context.run(lane, work);
}
export function inDatabaseLane<Args extends unknown[], Result>(
  lane: DatabaseLane, work: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => withDatabaseLane(lane, () => work(...args));
}
export function isBackgroundLane(lane: DatabaseLane): boolean {
  return lane !== 'request' && lane !== 'run-history';
}

/** One physical pool, never an additional pool per lane. */
export function backgroundBudget(max: number): number { return Math.max(0, Math.min(2, max - 1)); }

/** Bounded queue; queued work has not asked postgres.js for a connection. */
export class LaneAdmission {
  private active = 0;
  private readonly lanes = new Set<DatabaseLane>();
  private readonly waiters = new Set<() => void>();

  constructor(private readonly max: number) {}

  async acquire(lane: DatabaseLane, signal: AbortSignal): Promise<() => void> {
    if (!isBackgroundLane(lane)) return () => undefined;
    if (backgroundBudget(this.max) === 0 || this.waiters.size >= 100) {
      throw new DatabaseTimeoutError('DB_ACQUIRE_TIMEOUT');
    }
    while (this.active >= backgroundBudget(this.max) || this.lanes.has(lane)) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => { this.waiters.delete(wake); signal.removeEventListener('abort', abort); };
        const wake = () => { cleanup(); resolve(); };
        const abort = () => { cleanup(); reject(new DatabaseTimeoutError('DB_ACQUIRE_TIMEOUT')); };
        this.waiters.add(wake);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
    }
    if (signal.aborted) throw new DatabaseTimeoutError('DB_ACQUIRE_TIMEOUT');
    this.active++;
    this.lanes.add(lane);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.lanes.delete(lane);
      for (const wake of [...this.waiters]) wake();
    };
  }
}
