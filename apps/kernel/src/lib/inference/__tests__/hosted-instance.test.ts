import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: vi.fn(), get: vi.fn(), history: vi.fn(), project: vi.fn() }));
vi.mock('@/src/db', () => ({
  attestations: { subjectDid: 'subject', contextType: 'context', type: 'type', payload: 'payload' },
  db: { select: () => ({ from: () => ({ where: h.rows }) }) },
}));
vi.mock('@/src/lib/auth/instance-registry', () => ({ getInstance: h.get, instanceHistory: h.history }));
vi.mock('@/src/lib/auth/instance-events', () => ({ projectInstance: h.project }));

import { hostedInferenceInstance } from '../hosted-instance';

const actorDid = 'did:imajin:instance-agent';
const ownerDid = 'did:imajin:business';
const instanceId = 'inst_hosted';
beforeEach(() => {
  vi.resetAllMocks();
  h.rows.mockResolvedValue([{ payload: { ownerDid, instanceId } }]);
  h.get.mockResolvedValue({ instance: { agentDid: actorDid, ownerDid, instanceId, state: 'started' } });
});

describe('hosted inference registry admission', () => {
  it('only exempts binding-only events after signed history verification', async () => {
    h.rows.mockResolvedValue([{ payload: { ownerDid, instanceId, template: 'existing-agent' } }]);
    h.history.mockResolvedValue([]);
    h.project.mockReturnValue({ payload: { template: 'existing-agent', agentDid: actorDid } });
    expect(await hostedInferenceInstance({ actorDid })).toBeUndefined();
    expect(h.history).toHaveBeenCalledWith(ownerDid, expect.anything(), instanceId);
    expect(h.project).toHaveBeenCalledWith([]);
    expect(h.get).not.toHaveBeenCalled();
  });
  it.each([null, { payload: { template: 'hosted-template', agentDid: actorDid } },
    { payload: { template: 'existing-agent', agentDid: 'did:imajin:other' } }])(
    'refuses an invalid binding-only projection %j', async projection => {
      h.rows.mockResolvedValue([{ payload: { ownerDid, instanceId, template: 'existing-agent' } }]);
      h.project.mockReturnValue(projection);
      await expect(hostedInferenceInstance({ actorDid })).rejects.toMatchObject({ status: 403 });
    },
  );
  it('does not exempt a tampered binding-only signature', async () => {
    h.rows.mockResolvedValue([{ payload: { ownerDid, instanceId, template: 'existing-agent' } }]);
    h.project.mockImplementation(() => { throw new Error('Invalid instance signature'); });
    await expect(hostedInferenceInstance({ actorDid })).rejects.toMatchObject({ status: 403 });
  });
  it('discovers the owner from verified registry history without a request selector', async () => {
    expect(await hostedInferenceInstance({ actorDid })).toMatchObject({ ownerDid, instanceId });
    expect(h.get).toHaveBeenCalledWith(ownerDid, instanceId);
  });
  it('does not classify an ordinary personal caller as an instance', async () => {
    h.rows.mockResolvedValue([]);
    expect(await hostedInferenceInstance({ actorDid })).toBeUndefined();
    expect(h.get).not.toHaveBeenCalled();
  });
  it.each(['created', 'stopped', 'destroyed'])('refuses %s without falling back to personal keys', async state => {
    h.get.mockResolvedValue({ instance: { agentDid: actorDid, ownerDid, instanceId, state } });
    await expect(hostedInferenceInstance({ actorDid })).rejects.toMatchObject({ status: 403 });
  });
  it.each([
    { actingAs: 'did:imajin:other-org' },
    { actingFor: 'did:imajin:personal' },
  ])('refuses a conflicting selector %j', async selector => {
    await expect(hostedInferenceInstance({ actorDid, ...selector })).rejects.toMatchObject({ status: 403 });
  });
  it('refuses an instance belonging to another authenticated agent', async () => {
    h.get.mockResolvedValue({ instance: { agentDid: 'did:imajin:other', state: 'started' } });
    await expect(hostedInferenceInstance({ actorDid })).rejects.toMatchObject({ status: 403 });
  });
  it('refuses ambiguous registry bindings', async () => {
    h.rows.mockResolvedValue([{ payload: { ownerDid, instanceId } }, { payload: { ownerDid, instanceId } }]);
    await expect(hostedInferenceInstance({ actorDid })).rejects.toMatchObject({ status: 403 });
  });
  it.each([null, [], 'invalid', { ownerDid }, { instanceId }, { ownerDid: 42, instanceId }])('refuses malformed genesis %j', async payload => {
    h.rows.mockResolvedValue([{ payload }]);
    await expect(hostedInferenceInstance({ actorDid })).rejects.toMatchObject({ status: 403 });
  });
  it('sanitizes invalid signatures, history and unavailable business errors', async () => {
    h.get.mockRejectedValue(new Error('Registry internal diagnostic'));
    await expect(hostedInferenceInstance({ actorDid })).rejects.toMatchObject({
      status: 403, message: 'Hosted instance is not started or its owning organization is unavailable',
    });
  });
});
