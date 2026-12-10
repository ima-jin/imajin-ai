import { AsyncLocalStorage } from 'node:async_hooks';
import { connectionSlot } from './connection-slots';

interface ConnectionContext {
  provider: string;
  ownerDid: string;
  slot: string;
  pinned?: boolean;
}

const context = new AsyncLocalStorage<ConnectionContext>();

/** Provider + owner binding prevents a nested connector call from borrowing another grant. */
export function currentConnectionSlot(provider: string, ownerDid: string): string {
  const selected = context.getStore();
  return selected?.provider === provider && selected.ownerDid === ownerDid ? selected.slot : 'primary';
}

export function withConnectorConnection<T>(
  provider: string,
  ownerDid: string,
  slot: string,
  run: () => T,
  pinned = false,
): T {
  const inherited = context.getStore();
  if (inherited?.pinned && inherited.provider === provider && inherited.ownerDid === ownerDid) {
    if (slot !== inherited.slot) throw new Error('connection_pin_mismatch: cannot override the granted connection');
    pinned = true;
  }
  return context.run({ provider, ownerDid, slot: connectionSlot(slot), pinned }, run);
}
