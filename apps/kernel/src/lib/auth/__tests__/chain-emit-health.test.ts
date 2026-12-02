import { beforeEach, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock('@imajin/logger', () => ({ createLogger: () => log }));

beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); });

it('alerts at three consecutive failures and on each subsequent failure', async () => {
  const { recordChainEmitResult } = await import('../chain-emit-health');
  recordChainEmitResult(false);
  recordChainEmitResult(false);
  expect(log.error).not.toHaveBeenCalled();
  recordChainEmitResult(false);
  expect(log.error).toHaveBeenCalledWith(
    { event: 'chain.emit.degraded', consecutiveFailures: 3, threshold: 3 }, expect.any(String),
  );
  recordChainEmitResult(false);
  expect(log.error).toHaveBeenCalledTimes(2);
});

it('resets the streak on success and reports recovery only after an alert', async () => {
  const { recordChainEmitResult } = await import('../chain-emit-health');
  recordChainEmitResult(false);
  recordChainEmitResult(true);
  expect(log.info).not.toHaveBeenCalled();
  recordChainEmitResult(false);
  recordChainEmitResult(false);
  expect(log.error).not.toHaveBeenCalled();
  recordChainEmitResult(false);
  recordChainEmitResult(true);
  expect(log.info).toHaveBeenCalledWith(
    { event: 'chain.emit.recovered', consecutiveFailures: 3 }, expect.any(String),
  );
  recordChainEmitResult(false);
  expect(log.error).toHaveBeenCalledTimes(1);
});
