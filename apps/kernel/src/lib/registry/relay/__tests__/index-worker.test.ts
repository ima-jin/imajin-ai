import { afterEach, describe, expect, it, vi } from 'vitest';
import { INDEX_INTERVAL_MS, startIndexWorker } from '../index-worker';
import type { IndexProjectionRun } from '@metalabel/dfos-web-relay';
import { databaseLane } from '@imajin/db/server';

vi.mock('@imajin/logger', () => ({ createLogger: () => ({ error: vi.fn() }) }));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('external index worker', () => {
  it('does no work on startup, spends one budget per tick and skips overlapping ticks', async () => {
    vi.useFakeTimers();
    let finish!: (run: IndexProjectionRun) => void;
    const pending = new Promise<IndexProjectionRun>((resolve) => { finish = resolve; });
    const project = vi.fn().mockReturnValue(pending);
    const timer = startIndexWorker(project);
    expect(timer.hasRef()).toBe(false);
    expect(project).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(INDEX_INTERVAL_MS * 4);
    expect(project).toHaveBeenCalledTimes(1);
    finish({ projected: 1, swept: 0, caughtUp: false });
    await vi.advanceTimersByTimeAsync(INDEX_INTERVAL_MS);
    expect(project).toHaveBeenCalledTimes(2);
  });

  it('attributes projection queries to the bounded relay-index lane', async () => {
    vi.useFakeTimers();
    const project = vi.fn(async () => {
      expect(databaseLane()).toBe('relay-index');
      return { projected: 0, swept: 0, caughtUp: true };
    });
    startIndexWorker(project);
    await vi.advanceTimersByTimeAsync(INDEX_INTERVAL_MS);
    expect(project).toHaveBeenCalledOnce();
  });

  it('backs off with jitter after a rejected projection instead of retrying every tick', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const project = vi.fn().mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValue({ projected: 0, swept: 0, caughtUp: true });
    startIndexWorker(project);
    await vi.advanceTimersByTimeAsync(INDEX_INTERVAL_MS * 2);
    expect(project).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(project).toHaveBeenCalledTimes(2);
  });
});
