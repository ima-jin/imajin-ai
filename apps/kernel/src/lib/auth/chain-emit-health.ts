import { createLogger } from '@imajin/logger';

const log = createLogger('kernel');
export const CHAIN_EMIT_FAILURE_THRESHOLD = 3;
let consecutiveFailures = 0;

/** Process-local alert across all emit callers, including audited kernel mail. */
export function recordChainEmitResult(ok: boolean): void {
  if (ok) {
    if (consecutiveFailures >= CHAIN_EMIT_FAILURE_THRESHOLD) {
      log.info({ event: 'chain.emit.recovered', consecutiveFailures }, 'DFOS chain emission recovered');
    }
    consecutiveFailures = 0;
    return;
  }
  consecutiveFailures += 1;
  if (consecutiveFailures >= CHAIN_EMIT_FAILURE_THRESHOLD) {
    log.error(
      { event: 'chain.emit.degraded', consecutiveFailures, threshold: CHAIN_EMIT_FAILURE_THRESHOLD },
      'DFOS chain emission repeatedly failed; follow the relay recovery runbook',
    );
  }
}
