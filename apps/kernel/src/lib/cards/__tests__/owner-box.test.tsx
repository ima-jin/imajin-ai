import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Identity } from '@imajin/auth';
import { createOwnerBoxCard, ownerBoxView, type OwnerBoxState } from '../owner-box';
import { CardRegistry } from '../registry';
import { boxFixture, boxId, boxOwner, boxTemplate } from './owner-box-fixture';

const now = Date.parse('2026-12-13T01:00:00Z');
const person: Identity = { id: 'did:imajin:human', subtype: 'human', scope: 'actor', handle: 'personal-handle' };
const org: Identity = { ...person, actingAs: boxOwner, actingAsRole: 'owner' };
const state = (): OwnerBoxState => ({ ...boxFixture(now), now });
const row = (value: OwnerBoxState, id: string) => ownerBoxView(value).rows.find(item => item.id === id)!;

describe('staff-Jin box CardKind', () => {
  it('registers resolve/requirements/render and re-reads only the verified acting owner', async () => {
    const read = vi.fn(async () => boxFixture(now));
    const card = createOwnerBoxCard(read, () => now);
    const registry = new CardRegistry(); registry.register(card);
    expect(registry.describe()[0].kind).toBe('staff-jin-box');
    const result = await registry.resolve('staff-jin-box', boxId, org);
    expect(read).toHaveBeenCalledWith(boxOwner, boxId);
    expect(result.requirements.filter(item => item.met).map(item => item.id))
      .toEqual(['box:claim', 'box:install', 'template:plugin-health', 'template:owner-profile']);
    expect(result.requirements.find(item => item.id === 'box:access')?.met).toBe(false);
    expect(result.requirements.some(item => item.id === 'template:runtime' || item.id === 'template:advisory')).toBe(false);
    const html = renderToStaticMarkup(result.component);
    expect(html).toContain('Sample owner setup');
    expect(html).toContain('Plain template step; no live check declared.');
    expect(html).toContain('Who: did:imajin:sample-business');
    expect(html).not.toContain('personal-handle');
    Object.assign(result.requirements[0], { met: false });
    expect((await registry.resolve('staff-jin-box', boxId, org)).requirements[0].met).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('uses the personal identity without silently borrowing an organization', async () => {
    const read = vi.fn(async () => ({ ...boxFixture(now), instance: { ...boxFixture(now).instance, ownerDid: person.id } }));
    await createOwnerBoxCard(read).resolve(boxId, person);
    expect(read).toHaveBeenCalledWith(person.id, boxId);
  });

  it.each([null, { ...person, subtype: 'agent' }, { ...org, actingFor: boxOwner },
    { ...org, actingAsRole: 'member' }, { ...org, actingAsRole: undefined }])('refuses viewer %j before source access', async viewer => {
    const read = vi.fn();
    await expect(createOwnerBoxCard(read).resolve(boxId, viewer as Identity)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
  it.each(['bad', 'inst_', `inst_${'a'.repeat(101)}`, 'inst_../bad'])('refuses invalid instance %s', async id => {
    const read = vi.fn();
    await expect(createOwnerBoxCard(read).resolve(id, org)).rejects.toThrow('Invalid instance');
    expect(read).not.toHaveBeenCalled();
  });
  it.each([{ ownerDid: person.id }, { instanceId: 'inst_other' }, { target: 'imajin-ml' },
    { harness: 'nanoclaw' }, { state: 'destroyed' }])('refuses a foreign/non-box snapshot %j', async patch => {
    const data = boxFixture(now); Object.assign(data.instance, patch);
    await expect(createOwnerBoxCard(async () => data).resolve(boxId, org)).rejects.toThrow('Box not found');
  });
  it('propagates failed or invalid sources instead of assuming readiness', async () => {
    await expect(createOwnerBoxCard(async () => { throw new Error('unavailable'); }).resolve(boxId, org)).rejects.toThrow('unavailable');
    const data = state(); data.observations[1].payload.steps = [{ name: 'bad', check: { kind: 'shell' } } as never];
    expect(() => ownerBoxView(data)).toThrow();
  });
});

describe('live owner-box observations', () => {
  it.each(['ready', 'missing-event', 'failed-event', 'expired-provider', 'new-run'])(
    'resolves declared access from signed lifecycle events and the live provider: %s', mode => {
      const data = state();
      data.observations[1].payload.steps!.push({
        name: 'custom-owner-access', label: 'Fictional owner connection',
        check: { kind: 'owner-tailnet-ssh', maxAgeSeconds: 150 },
        who: 'owner', fix: { href: '/profile/edit' },
      });
      data.ownerSshReachable = mode !== 'expired-provider';
      for (const step of ['tailnet-join', 'ssh-keys', 'ssh-reachable']) {
        if (mode === 'missing-event' && step === 'ssh-reachable') continue;
        data.observations.push({
          type: 'instance.install.step', receivedAt: now - 1,
          payload: { ...data.observations[0].payload, step,
            status: mode === 'failed-event' && step === 'ssh-reachable' ? 'failed' : 'ok' },
        });
      }
      if (mode === 'new-run') data.observations.push({
        type: 'instance.install.step', receivedAt: now,
        payload: { ...data.observations[0].payload, step: 'tailnet-join', runId: 'new-run' },
      });
      const status = mode === 'ready' ? 'Ready' : 'Pending';
      expect(row(data, 'box:access').status).toBe(status);
      expect(row(data, 'template:custom-owner-access')?.status ?? 'Pending').toBe(status);
      // An unconfirmed SSH connection is not a failed template installation.
      if (mode === 'failed-event') expect(row(data, 'template:plugin-health').status).toBe('Ready');
    },
  );

  it.each(['stale', 'future', 'missing', 'failed', 'started', 'stopped', 'unclaimed', 'approved'])('does not treat %s health as ready', mode => {
    const data = state();
    const health = data.observations[3];
    if (mode === 'stale') data.now += 300_001;
    if (mode === 'future') health.payload.at = new Date(now + 1).toISOString();
    if (mode === 'missing') data.observations.splice(3, 1);
    if (mode === 'failed' || mode === 'started') health.payload.status = mode;
    if (mode === 'stopped') data.instance.state = 'stopped';
    if (mode === 'unclaimed' || mode === 'approved') data.claim = mode;
    expect(row(data, 'template:plugin-health').status).toBe('Pending');
  });
  it('keeps the exact freshness boundary inclusive and recomputes after it', () => {
    const data = state();
    data.now = Date.parse(data.observations[3].payload.at!) + 300_000;
    expect(row(data, 'template:plugin-health').status).toBe('Ready');
    data.now++;
    expect(row(data, 'template:plugin-health').status).toBe('Pending');
  });
  it.each(['request', 'template', 'run', 'ambiguous', 'future-receipt'])('ignores old/ambiguous %s success', mode => {
    const data = state();
    if (mode === 'request' || mode === 'template') data.observations.push({
      type: 'instance.install.requested', receivedAt: now,
      payload: { template: mode === 'template' ? boxTemplate.replace('a'.repeat(40), 'b'.repeat(40)) : boxTemplate,
        requestId: 'att_new', generation: 1 },
    });
    if (mode === 'run' || mode === 'ambiguous') data.observations.push({
      ...data.observations[0], receivedAt: mode === 'ambiguous' ? data.observations[0].receivedAt : now,
      payload: { ...data.observations[0].payload, runId: 'new-run' },
    });
    if (mode === 'future-receipt') data.observations[1].receivedAt = now + 1;
    expect(row(data, 'template:plugin-health')?.status ?? 'Pending').toBe('Pending');
  });
  it('shows claim exchange waiting and refuses to infer health from deployment or a health-like label', () => {
    const data = state(); data.claim = 'approved';
    expect(row(data, 'box:claim')).toMatchObject({ status: 'Pending', fix: { who: 'kernel' } });
    expect(row(data, 'box:claim').detail).toContain('exchange');
    data.claim = 'claimed';
    data.observations[1].payload.steps = [{ name: 'runtime', label: 'Plugin healthy' }];
    expect(row(data, 'box:install').status).toBe('Ready');
    expect(row(data, 'box:access').status).toBe('Pending');
    data.claim = 'unclaimed';
    expect(row(data, 'box:claim').fix).toEqual({ who: 'owner', href: `#box-claim-${boxId}` });
  });
  it('never manufactures a fix for partial metadata or treats plain steps as ready', () => {
    const data = state();
    expect(row(data, 'template:runtime')).toMatchObject({ status: 'Step', fix: undefined });
    expect(row(data, 'template:advisory').fix).toBeUndefined();
    expect(row(data, 'box:access').detail).toContain('signed access events');
  });
});
