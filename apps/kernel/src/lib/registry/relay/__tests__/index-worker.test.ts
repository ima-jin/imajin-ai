import { afterEach, describe, expect, it, vi } from 'vitest';
import { INDEX_INTERVAL_MS, startIndexWorker } from '../index-worker';
import type { IndexProjectionRun } from '@metalabel/dfos-web-relay';

vi.mock('@imajin/logger', () => ({ createLogger: () => ({ error: vi.fn() }) }));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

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

  it('retries the next tick after a rejected projection rather than stalling or spinning', async () => {
    vi.useFakeTimers();
    const project = vi.fn().mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValue({ projected: 0, swept: 0, caughtUp: true });
    startIndexWorker(project);
    await vi.advanceTimersByTimeAsync(INDEX_INTERVAL_MS * 2);
    expect(project).toHaveBeenCalledTimes(2);
  });
});
