import { createHash } from 'node:crypto';
import type { DatabaseLane } from './lanes';

export interface LaneHolder {
  lane: DatabaseLane;
  fingerprint: string;
  acquiredAt: number;
}
export interface LaneMetric {
  acquires: number;
  failedAcquires: number;
  queries: number;
  waitMs: number;
  holdMs: number;
}

/** A digest only: raw SQL, comments, identifiers and parameters never leave this function. */
export function queryFingerprint(text: string): string {
  const normalized = text.replaceAll(/'[^']*'/g, '?')
    .replaceAll(/\$\d+|\b\d+(?:\.\d+)?\b/g, '?').replaceAll(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export class LaneObserver {
  readonly holders = new Map<object, LaneHolder>();
  readonly metrics = new Map<DatabaseLane, LaneMetric>();
  private lastSnapshot = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly sample: () => Promise<unknown>,
    private readonly log: (entry: object) => void = entry => console.warn(JSON.stringify(entry)),
    private readonly now: () => number = performance.now.bind(performance),
  ) {}

  acquired(key: object, lane: DatabaseLane, fingerprint: string, started: number): void {
    const metric = this.metric(lane);
    metric.acquires++;
    metric.waitMs += this.now() - started;
    this.holders.set(key, { lane, fingerprint, acquiredAt: this.now() });
  }

  released(key: object): void {
    this.holders.delete(key);
  }

  queryStarted(key: object, fingerprint: string): () => void {
    const holder = this.holders.get(key);
    if (!holder) return () => undefined;
    holder.fingerprint = fingerprint;
    const started = this.now();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      const metric = this.metric(holder.lane);
      metric.queries++;
      metric.holdMs += this.now() - started;
    };
  }

  failedAcquire(lane: DatabaseLane, started: number): void {
    const metric = this.metric(lane);
    metric.failedAcquires++;
    metric.waitMs += this.now() - started;
  }

  async snapshot(reason: string, lane: DatabaseLane): Promise<void> {
    const now = this.now();
    if (now - this.lastSnapshot < 60_000) return;
    this.lastSnapshot = now;
    const holders = [...this.holders.values()].map(holder => ({
      lane: holder.lane, fingerprint: holder.fingerprint, holdMs: Math.round(now - holder.acquiredAt),
    })).sort((a, b) => b.holdMs - a.holdMs).slice(0, 10);
    // Do not use the DB-backed logger here: diagnostics must not recurse into this pool.
    let activity: unknown;
    try { activity = await this.sample(); }
    catch { activity = { unavailable: true }; }
    this.log({ event: 'db.pool.snapshot', reason, lane, holders, metrics: Object.fromEntries(this.metrics), activity });
  }

  private metric(lane: DatabaseLane): LaneMetric {
    let metric = this.metrics.get(lane);
    if (!metric) { metric = { acquires: 0, failedAcquires: 0, queries: 0, waitMs: 0, holdMs: 0 }; this.metrics.set(lane, metric); }
    return metric;
  }
}
