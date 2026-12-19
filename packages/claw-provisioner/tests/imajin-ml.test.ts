import { beforeEach, expect, it, vi } from 'vitest';
import { applyMlLifecycle, mlContainerName, MlProvisioningUnavailable, type ImajinMlHost, type MlInstance, type MlStartSpec } from '../src/imajin-ml';

const instance: MlInstance = {
  instanceId: 'inst_fixture', ownerDid: 'did:imajin:business', agentDid: 'did:imajin:agent',
  handle: 'business-jin', template: 'example-org/fictional-jin@main:templates/sample-jin', harness: 'nanoclaw',
};
let containers: Map<string, MlStartSpec>;
let host: ImajinMlHost;
beforeEach(() => {
  containers = new Map();
  host = {
    // Fictional test policy, NOT deployment defaults or spike findings.
    isolation: { nanoCpus: 1_000_000_000, memoryBytes: 536_870_912, egressPolicyId: 'fixture-egress', nestingPolicyId: 'fixture-nesting' },
    kernelBaseUrl: 'https://kernel.test',
    resolveTemplate: vi.fn(async () => ({
      intent: { scopes: [], busRoutes: [], brain: { placement: 'hosted', provider: 'fixture', via: 'kernel-passthrough' },
        purpose: 'Fictional template policy.' }, delegationGrants: [],
    })),
    ensureOne: vi.fn(async spec => { containers.set(spec.name, spec); }),
    remove: vi.fn(async name => { containers.delete(name); }),
    exists: vi.fn(async name => containers.has(name)),
  };
});

it('creation never implicitly boots a container', async () => {
  await applyMlLifecycle('created', instance);
  await applyMlLifecycle('created', instance, host);
  expect(host.ensureOne).not.toHaveBeenCalled();
  expect(host.resolveTemplate).not.toHaveBeenCalled();
});

it.each(['nanoclaw', 'openclaw'] as const)('renders the selected template and %s harness under the signed org identity', async harness => {
  await applyMlLifecycle('started', { ...instance, harness }, host);
  await applyMlLifecycle('started', { ...instance, harness }, host);
  expect(containers.size).toBe(1);
  expect(host.resolveTemplate).toHaveBeenCalledWith(instance.template, instance.ownerDid);
  const [spec] = [...containers.values()];
  expect(spec.host).toBe('192.168.1.234');
  expect(spec.isolation).toEqual(host.isolation);
  expect(spec.rendered.harness).toBe(harness);
  const files = JSON.stringify(spec.rendered.files);
  expect(files).toContain('Fictional template policy.');
  expect(files).toContain(instance.agentDid);
  expect(files).toContain(instance.ownerDid);
  expect(files).not.toContain('did:imajin:human');
  expect(Object.keys(spec).sort()).toEqual(['host', 'instance', 'isolation', 'name', 'rendered']);
  expect(Object.keys(spec.instance).sort()).toEqual(Object.keys(instance).sort());
});

it.each(['stopped', 'destroyed'] as const)('%s removes the deterministic container and checks absence, including retries', async state => {
  await applyMlLifecycle('started', instance, host);
  await applyMlLifecycle(state, instance, host);
  await applyMlLifecycle(state, instance, host);
  expect(containers.size).toBe(0);
  expect(host.exists).toHaveBeenCalledWith(mlContainerName(instance.instanceId));
});

it('reports incomplete teardown instead of claiming success', async () => {
  host.exists = vi.fn().mockResolvedValue(true);
  await expect(applyMlLifecycle('destroyed', instance, host)).rejects.toThrow('teardown incomplete');
});

it.each(['started', 'stopped', 'destroyed'] as const)('fails closed without a reviewed host transport for %s', async state => {
  await expect(applyMlLifecycle(state, instance)).rejects.toBeInstanceOf(MlProvisioningUnavailable);
});

it.each([
  { nanoCpus: 0 }, { nanoCpus: -1 }, { nanoCpus: 1.5 }, { nanoCpus: Number.NaN },
  { memoryBytes: 0 }, { memoryBytes: -1 }, { memoryBytes: 1.5 }, { memoryBytes: Number.POSITIVE_INFINITY },
  { egressPolicyId: '' }, { egressPolicyId: '../unreviewed' }, { egressPolicyId: 'a'.repeat(129) },
  { nestingPolicyId: '' }, { nestingPolicyId: 'socket mount' }, { nestingPolicyId: 'a'.repeat(129) },
])('refuses invalid or absent isolation policy %j before render/start', async patch => {
  Object.assign(host.isolation, patch);
  await expect(applyMlLifecycle('started', instance, host)).rejects.toBeInstanceOf(MlProvisioningUnavailable);
  expect(host.resolveTemplate).not.toHaveBeenCalled();
  expect(host.ensureOne).not.toHaveBeenCalled();
});

it('refuses direct credential-bearing brain mode and does not boot', async () => {
  const config = await host.resolveTemplate(instance.template, instance.ownerDid);
  config.intent.brain.via = 'direct';
  host.resolveTemplate = vi.fn().mockResolvedValue(config);
  await expect(applyMlLifecycle('started', instance, host)).rejects.toBeInstanceOf(MlProvisioningUnavailable);
  expect(host.ensureOne).not.toHaveBeenCalled();
});

it('propagates template/start/removal failures for signed reporting by the kernel', async () => {
  for (const key of ['resolveTemplate', 'ensureOne', 'remove'] as const) {
    const previous = host[key];
    host[key] = vi.fn().mockRejectedValue(new Error('fixture failure'));
    await expect(applyMlLifecycle(key === 'remove' ? 'destroyed' : 'started', instance, host)).rejects.toThrow('fixture failure');
    Object.assign(host, { [key]: previous });
  }
});

it('keys names by immutable instance ID, not owner handles or untrusted path fragments', () => {
  expect(mlContainerName('../other/$(fixture)')).toMatch(/^imajin-instance-[a-f0-9]{64}$/);
  expect(mlContainerName('one')).not.toBe(mlContainerName('two'));
  expect(mlContainerName('one')).toBe(mlContainerName('one'));
});
