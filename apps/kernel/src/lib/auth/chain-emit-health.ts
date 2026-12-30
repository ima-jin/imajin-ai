import { createLogger } from '@imajin/logger';

const log = createLogger('kernel');
export const CHAIN_EMIT_FAILURE_THRESHOLD = 3;
// Next route bundles may instantiate this module separately in one process.
const HEALTH = Symbol.for('imajin.dfos.chain-emit-health');
const shared = globalThis as typeof globalThis & { [HEALTH]?: { consecutiveFailures: number } };
const health = shared[HEALTH] ??= { consecutiveFailures: 0 };

/** Same-process operator/monitor projection; never expose payloads or identities. */
export function getChainEmitHealth() {
  return {
    status: health.consecutiveFailures >= CHAIN_EMIT_FAILURE_THRESHOLD ? 'degraded' : 'ok',
    consecutiveFailures: health.consecutiveFailures,
    threshold: CHAIN_EMIT_FAILURE_THRESHOLD,
  };
}

/** Process-local alert across all emit callers, including audited kernel mail. */
export function recordChainEmitResult(ok: boolean): void {
  const { consecutiveFailures } = health;
  if (ok) {
    if (consecutiveFailures >= CHAIN_EMIT_FAILURE_THRESHOLD) {
      log.info({ event: 'chain.emit.recovered', consecutiveFailures }, 'DFOS chain emission recovered');
    }
    health.consecutiveFailures = 0;
    return;
  }
  health.consecutiveFailures += 1;
  if (health.consecutiveFailures >= CHAIN_EMIT_FAILURE_THRESHOLD) {
    log.error(
      { event: 'chain.emit.degraded', consecutiveFailures: health.consecutiveFailures, threshold: CHAIN_EMIT_FAILURE_THRESHOLD },
      'DFOS chain emission repeatedly failed; follow the relay recovery runbook',
    );
  }
}
