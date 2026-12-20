import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../service', () => ({ pollInventory: vi.fn() }));
vi.mock('@imajin/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
import { startTailnetPoller } from '../poller';

const runtime = globalThis as typeof globalThis & { tailscalePoller?: ReturnType<typeof setInterval> };
afterEach(() => {
  clearInterval(runtime.tailscalePoller);
  delete runtime.tailscalePoller;
  vi.useRealTimers();
});
describe('boot poller', () => {
  it('runs immediately, once per minute, and registers only once', async () => {
    vi.useFakeTimers();
    const poll = vi.fn().mockResolvedValue(undefined);
    startTailnetPoller(poll);
    startTailnetPoller(poll);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(poll).toHaveBeenCalledTimes(2);
  });
  it('does not overlap slow sweeps and recovers from failed sweeps', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const poll = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(undefined);
    startTailnetPoller(poll);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(poll).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(poll).toHaveBeenCalledTimes(3);
  });
});
