import { createLogger } from '@imajin/logger';
import { pollInventory } from './service';
import { withDatabaseLane } from '@imajin/db/server';

const log = createLogger('kernel');
const runtime = globalThis as typeof globalThis & { tailscalePoller?: ReturnType<typeof setInterval> };

/** Boot-wired backstop; catch up immediately after restart, then check due principals each minute. */
export function startTailnetPoller(poll = pollInventory): void {
  if (runtime.tailscalePoller) return;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await withDatabaseLane('tailnet-poll', poll); } catch { log.warn({}, 'Tailscale poll unavailable'); }
    finally { busy = false; }
  };
  runtime.tailscalePoller = setInterval(() => { void tick(); }, 60_000);
  runtime.tailscalePoller.unref();
  void tick();
}
