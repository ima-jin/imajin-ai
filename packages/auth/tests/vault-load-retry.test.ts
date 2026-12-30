import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { retryRequiredVaultLoad, pendingRequiredVaultLoads } from '../src/vault-load-retry';
import { resetVaultRetries } from './support/vault-retry-test-env';

const log = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn() }));
vi.mock('@imajin/logger', () => ({ createLogger: () => log }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetVaultRetries();
});
afterEach(() => {
  vi.clearAllTimers();
  resetVaultRetries();
  vi.useRealTimers();
});

describe('required vault recovery', () => {
  it('releases boot after failure, caps backoff, recovers without events and stops retrying', async () => {
    let available = false;
    const load = vi.fn(async () => { if (!available) throw new Error('DB unavailable'); });
    await retryRequiredVaultLoad('required', load);
    expect(pendingRequiredVaultLoads()).toBe(1);
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      const attempts = load.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(load).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(1);
      expect(load).toHaveBeenCalledTimes(attempts + 1);
      expect(vi.getTimerCount()).toBe(1);
    }
    available = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pendingRequiredVaultLoads()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const attempts = load.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(load).toHaveBeenCalledTimes(attempts);
    expect(log.error).toHaveBeenCalledWith({ retryInMs: 30_000 }, expect.any(String));
  });

  it('coalesces concurrent loads across module bundles without overlapping attempts', async () => {
    let finish!: () => void;
    const load = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = retryRequiredVaultLoad('required', load);
    vi.resetModules();
    const otherBundle = await import('../src/vault-load-retry');
    const second = otherBundle.retryRequiredVaultLoad('required', load);
    expect(first).toBe(second);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(load).toHaveBeenCalledOnce();
    expect(otherBundle.pendingRequiredVaultLoads()).toBe(1);
    finish();
    await first;
    expect(pendingRequiredVaultLoads()).toBe(0);
  });

  it('tracks every required load independently and replaces a pending timer on an explicit reload', async () => {
    const load = vi.fn().mockRejectedValue(new Error('unavailable'));
    await retryRequiredVaultLoad('first', load);
    await retryRequiredVaultLoad('second', async () => undefined);
    expect(pendingRequiredVaultLoads()).toBe(1);
    await retryRequiredVaultLoad('first', async () => undefined);
    expect(pendingRequiredVaultLoads()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never logs provider errors or arbitrary thrown values', async () => {
    const marker = crypto.randomUUID();
    await retryRequiredVaultLoad('required', async () => { throw new Error(marker); });
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(marker);
  });
});
