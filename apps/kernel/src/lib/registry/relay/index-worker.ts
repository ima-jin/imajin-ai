import type { CreatedRelay } from '@metalabel/dfos-web-relay';
import { createLogger } from '@imajin/logger';
import { withDatabaseLane } from '@imajin/db/server';
import { RetryBudget } from '@/src/lib/async/retry-budget';

const log = createLogger('kernel');
export const INDEX_INTERVAL_MS = 1_000;

/** One upstream budget per tick; slow passes skip ticks rather than queue work. */
export function startIndexWorker(project: CreatedRelay['projectIndex']) {
  let running = false;
  const retries = new RetryBudget();
  const attempt = async () => { await withDatabaseLane('relay-index', project); return true; };
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await retries.run('projection', attempt);
    } catch (err) {
      log.error({ err }, '[relay] Index projection failed; next tick retries');
    } finally {
      running = false;
    }
  }, INDEX_INTERVAL_MS);
  timer.unref();
  return timer;
}
