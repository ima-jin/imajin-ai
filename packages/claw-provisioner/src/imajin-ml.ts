import { createHash } from 'node:crypto';
import {
  generateEnvelope, renderNanoClaw, renderOpenClaw,
  type ContextEnvelopeInput, type RenderedTree,
} from '@imajin/claw-envelope';

/** Signed registry selectors, not a session identity or a caller-selected owner. */
export interface MlInstance {
  instanceId: string;
  ownerDid: string;
  agentDid: string;
  handle: string;
  template: string;
  harness: 'nanoclaw' | 'openclaw';
}

export interface MlIsolationPolicy {
  /** Supplied by the reviewed spike, never inferred or defaulted by this adapter. */
  nanoCpus: number;
  memoryBytes: number;
  egressPolicyId: string;
  nestingPolicyId: string;
}

export interface MlStartSpec {
  name: string;
  /** Logical placement; the trusted provisioning backend owns connection details. */
  host: 'imajin-ml';
  instance: MlInstance;
  isolation: MlIsolationPolicy;
  rendered: RenderedTree;
}

/**
 * Trusted host-side provisioning boundary. No shell, token, env, mount, image or
 * command override can arrive in an instance event. The implementation must
 * enforce isolation and reconcile one deterministic container, not append one.
 * There is deliberately no Docker socket/SSH fallback while #3114 is open.
 */
export interface ImajinMlHost {
  isolation: MlIsolationPolicy;
  kernelBaseUrl: string;
  resolveTemplate(template: string, ownerDid: string): Promise<Pick<ContextEnvelopeInput, 'intent' | 'staffWorkspace' | 'delegationGrants'>>;
  ensureOne(spec: MlStartSpec): Promise<void>;
  remove(name: string): Promise<void>;
  exists(name: string): Promise<boolean>;
}

export class MlProvisioningUnavailable extends Error {
  constructor() { super('Reviewed imajin-ml provisioning is unavailable'); }
}

/** Full digest avoids path injection and handle collisions across organizations. */
export function mlContainerName(instanceId: string): string {
  return `imajin-instance-${createHash('sha256').update(instanceId).digest('hex')}`;
}

function isolationPolicy(policy: MlIsolationPolicy): MlIsolationPolicy {
  if (!Number.isSafeInteger(policy.nanoCpus) || policy.nanoCpus <= 0
    || !Number.isSafeInteger(policy.memoryBytes) || policy.memoryBytes <= 0
    || !/^[a-zA-Z0-9._:-]{1,128}$/.test(policy.egressPolicyId)
    || !/^[a-zA-Z0-9._:-]{1,128}$/.test(policy.nestingPolicyId)) {
    throw new MlProvisioningUnavailable();
  }
  // Copy only the closed public policy, never host connection configuration.
  return { nanoCpus: policy.nanoCpus, memoryBytes: policy.memoryBytes,
    egressPolicyId: policy.egressPolicyId, nestingPolicyId: policy.nestingPolicyId };
}

export async function applyMlLifecycle(
  state: 'created' | 'started' | 'stopped' | 'destroyed',
  instance: MlInstance,
  host?: ImajinMlHost,
): Promise<void> {
  if (state === 'created') return; // Minting is not permission to boot.
  if (!host) throw new MlProvisioningUnavailable();
  const name = mlContainerName(instance.instanceId);
  if (state !== 'started') {
    await host.remove(name);
    if (await host.exists(name)) throw new Error('Container teardown incomplete');
    return;
  }
  const isolation = isolationPolicy(host.isolation);
  const template = await host.resolveTemplate(instance.template, instance.ownerDid);
  if (template.intent.brain.via === 'direct') throw new MlProvisioningUnavailable();
  const envelope = generateEnvelope({
    ...template, agentDid: instance.agentDid, ownerDid: instance.ownerDid, handle: instance.handle,
  });
  const rendered = instance.harness === 'nanoclaw'
    ? renderNanoClaw(envelope) : renderOpenClaw(envelope, { kernelBaseUrl: host.kernelBaseUrl });
  await host.ensureOne({
    name, host: 'imajin-ml',
    instance: { instanceId: instance.instanceId, ownerDid: instance.ownerDid, agentDid: instance.agentDid,
      handle: instance.handle, template: instance.template, harness: instance.harness },
    isolation, rendered,
  });
}
