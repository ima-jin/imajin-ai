import { createLogger } from '@imajin/logger';

const log = createLogger('auth');
const STATE = Symbol.for('@imajin/auth/required-vault-loads');
interface LoadState {
  ready: boolean;
  pending?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  delayMs: number;
}
const registry = globalThis as { [STATE]?: Map<string, LoadState> };

function states(): Map<string, LoadState> {
  registry[STATE] ??= new Map();
  return registry[STATE];
}

/** Counts only load state, never secret names, values or provider errors. */
export function pendingRequiredVaultLoads(): number {
  return [...states().values()].filter(state => !state.ready).length;
}

/**
 * One in-flight attempt and one timer per process/name, including across Next
 * bundles. The first attempt is awaited; failures release boot and retry at
 * 1/2/4/8/16/30 seconds, then every 30 seconds. No retained recursive promises.
 * Callers must throw if any required value is absent and publish only complete
 * results. Each failed attempt is loud but logs no provider error/secret.
 */
export function retryRequiredVaultLoad(name: string, load: () => Promise<void>): Promise<void> {
  const all = states();
  let state = all.get(name);
  if (!state) {
    state = { ready: false, delayMs: 1_000 };
    all.set(name, state);
  }
  if (state.pending) return state.pending;
  if (state.timer) clearTimeout(state.timer);
  state.timer = undefined;
  state.ready = false;
  const current = state;
  current.pending = Promise.resolve().then(load).then(() => {
    current.ready = true;
    current.delayMs = 1_000;
    log.info({}, 'Required vault load recovered');
  }).catch(() => {
    const retryInMs = current.delayMs;
    current.delayMs = Math.min(retryInMs * 2, 30_000);
    log.error({ retryInMs }, 'Required vault load unavailable — not ready; retry scheduled');
    current.timer = setTimeout(() => {
      current.timer = undefined;
      void retryRequiredVaultLoad(name, load);
    }, retryInMs);
    current.timer.unref?.();
  }).finally(() => {
    current.pending = undefined;
  });
  return current.pending;
}
