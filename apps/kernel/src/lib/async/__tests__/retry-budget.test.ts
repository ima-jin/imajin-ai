import { expect, it, vi } from 'vitest';
import { RetryBudget, retryDelay } from '../retry-budget';
import { forEachSequential } from '../sequential';

it('backs off with jitter, rejects overlapping retries, and stops after eight attempts', async () => {
  let now = 0;
  const retries = new RetryBudget(() => now, () => 0);
  const work = vi.fn().mockResolvedValue(false);
  await forEachSequential(Array.from({ length: 8 }, (_, index) => index + 1), async attempt => {
    expect(await retries.run('item', work)).toBe(false);
    expect(await retries.run('item', work)).toBe(false);
    expect(work).toHaveBeenCalledTimes(attempt);
    now += retryDelay(attempt, () => 0);
  });
  now += 10_000_000;
  await retries.run('item', work);
  expect(work).toHaveBeenCalledTimes(8);
});

it('releases successful claims and retains exceptions as failed attempts', async () => {
  let now = 0;
  const retries = new RetryBudget(() => now, () => 1);
  const work = vi.fn().mockResolvedValue(true);
  await Promise.all([retries.run('item', work), retries.run('item', work)]);
  expect(work).toHaveBeenCalledOnce();
  expect(await retries.run('item', work)).toBe(true);
  await expect(retries.run('broken', async () => { throw new Error('unavailable'); })).rejects.toThrow('unavailable');
  expect(await retries.run('broken', work)).toBe(false);
  now = 60_000;
  expect(await retries.run('broken', work)).toBe(true);
});

it('never evicts exhausted entries to accidentally restart retry loops', async () => {
  const retries = new RetryBudget(() => 0, () => 0, 1);
  await retries.run('one', async () => false);
  const work = vi.fn();
  expect(await retries.run('two', work)).toBe(false);
  expect(work).not.toHaveBeenCalled();
});

it('has bounded exponential jitter without sleeping while a connection is held', () => {
  expect(retryDelay(1, () => 0)).toBe(30_000);
  expect(retryDelay(1, () => 1)).toBe(60_000);
  expect(retryDelay(8, () => 1)).toBe(3_600_000);
  expect(retryDelay(-1, () => 0)).toBe(30_000);
});
