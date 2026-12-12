import { canonicalize, crypto as authCrypto } from '@imajin/auth';
import type { InstanceLifecycleData, InstanceLifecycleType } from '@imajin/bus';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import type { InstanceEvent, InstanceState } from './instance-events';

export async function prepareInstanceEvent(payload: InstanceLifecycleData, state: InstanceState) {
  const signer = getNodeSigningIdentity();
  const event = {
    type: `instance.${state}` as InstanceLifecycleType,
    issuer: signer.senderDid, subject: payload.agentDid, scope: 'instance' as const, payload,
  };
  const signed: InstanceEvent = {
    ...event,
    payload: { ...payload, signature: {
      keyId: signer.senderPubkey, alg: 'ed25519',
      sig: authCrypto.signSync(canonicalize(event), signer.privateKeyHex),
    } },
  };
  const row = await prepareMechanicalAttestation({
    subjectDid: event.subject, type: event.type, contextId: payload.instanceId,
    contextType: 'agent.instance', payload: signed.payload,
  }, undefined, { issuerDid: signer.senderDid, privateKey: signer.privateKeyHex });
  return { event: signed, row };
}
