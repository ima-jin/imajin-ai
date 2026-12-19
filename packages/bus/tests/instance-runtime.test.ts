import { afterEach, expect, it, vi } from 'vitest';
import { instanceRuntimeReactor, registerInstanceRuntime } from '../src/reactors/instance-runtime';
import type { BusEvent } from '../src/types';

afterEach(() => {
  registerInstanceRuntime('imajin-ml', null);
  registerInstanceRuntime('owner-box', null);
});
const event = (type = 'instance.started', target = 'imajin-ml'): BusEvent => ({
  type, scope: 'instance', issuer: 'node', subject: 'agent', payload: { target },
  timestamp: new Date().toISOString(), correlationId: 'bus-only',
});

it.each(['created', 'started', 'stopped', 'destroyed'])('dispatches instance.%s only to its target', async state => {
  const ml = vi.fn();
  const owner = vi.fn();
  registerInstanceRuntime('imajin-ml', ml);
  registerInstanceRuntime('owner-box', owner);
  await instanceRuntimeReactor(event(`instance.${state}`), {});
  expect(ml).toHaveBeenCalledWith({
    type: `instance.${state}`, scope: 'instance', issuer: 'node', subject: 'agent', payload: { target: 'imajin-ml' },
  });
  expect(owner).not.toHaveBeenCalled();
  await instanceRuntimeReactor(event(`instance.${state}`, 'owner-box'), {});
  expect(owner).toHaveBeenCalledOnce();
  expect(ml).toHaveBeenCalledOnce();
});

it('ignores unregistered targets, non-lifecycle events and wrong scopes', async () => {
  const ml = vi.fn();
  registerInstanceRuntime('imajin-ml', ml);
  for (const input of [event('instance.runtime.failed'), event('instance.started', 'other'),
    { ...event(), scope: 'auth' }, { ...event(), payload: {} }]) {
    await instanceRuntimeReactor(input, {});
  }
  registerInstanceRuntime('imajin-ml', null);
  await instanceRuntimeReactor(event(), {});
  expect(ml).not.toHaveBeenCalled();
});

it('propagates persistence failure without swallowing or serializing its details', async () => {
  registerInstanceRuntime('imajin-ml', async () => { throw new Error('persistence unavailable'); });
  await expect(instanceRuntimeReactor(event(), {})).rejects.toThrow('persistence unavailable');
});
