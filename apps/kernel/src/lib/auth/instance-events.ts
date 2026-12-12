import { canonicalize, crypto as authCrypto } from '@imajin/auth';
import type { InstanceLifecyclePayload, InstanceLifecycleType } from '@imajin/bus';
import { getKernelSigningKeyDocument } from './kernel-signing-key';

export const INSTANCE_TYPES = ['instance.created', 'instance.started', 'instance.stopped', 'instance.destroyed'] as const;
export type InstanceState = 'created' | 'started' | 'stopped' | 'destroyed';
export interface InstanceEvent {
  type: InstanceLifecycleType;
  issuer: string;
  subject: string;
  scope: 'instance';
  payload: InstanceLifecyclePayload;
}

/** Split the signature from the exact canonical bus envelope it authenticates. */
export function instanceEventProof(event: InstanceEvent) {
  const { signature, ...payload } = event.payload;
  return { signature, unsigned: { ...event, payload } };
}

/** Verify the exact bus envelope, not an unsigned status column. */
export function verifyInstanceEvent(event: InstanceEvent): boolean {
  try {
    const { signature, unsigned } = instanceEventProof(event);
    const payload = unsigned.payload;
    const document = getKernelSigningKeyDocument();
    const trustedKey = document?.keys.find(key => key.kid === document.current)?.publicKey;
    return !!trustedKey && INSTANCE_TYPES.includes(event.type)
      && event.scope === 'instance' && event.subject === payload.agentDid
      && payload.context_type === 'agent.instance' && payload.context_id === payload.instanceId
      && event.issuer === `did:imajin:${trustedKey.slice(0, 16)}`
      && signature.keyId === trustedKey
      && signature.alg === 'ed25519'
      && authCrypto.verifySync(signature.sig, canonicalize(unsigned), trustedKey);
  } catch {
    return false;
  }
}

/** The registry is a fold over immutable signed events, never a runtime lookup. */
export function projectInstance(events: InstanceEvent[]): InstanceEvent | null {
  let latest: InstanceEvent | null = null;
  for (const event of [...events].sort((a, b) => a.payload.sequence - b.payload.sequence)) {
    if (!verifyInstanceEvent(event)) throw new Error('Invalid instance signature');
    if (!latest) {
      if (event.type !== 'instance.created' || event.payload.sequence !== 0) throw new Error('Missing instance genesis');
    } else {
      const before = latest.payload;
      const after = event.payload;
      if (latest.type === 'instance.destroyed' || after.sequence !== before.sequence + 1
        || after.previousEventId !== before.eventId
        || ['instanceId', 'agentDid', 'ownerDid', 'template', 'target', 'harness', 'handle', 'name']
          .some(key => before[key] !== after[key])) throw new Error('Invalid instance history');
      if (event.type === 'instance.created') throw new Error('Duplicate instance genesis');
    }
    latest = event;
  }
  return latest;
}
