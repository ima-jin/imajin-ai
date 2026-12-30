import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  resolve: vi.fn(), principal: vi.fn(), speaker: vi.fn(), select: vi.fn(), instance: vi.fn(),
}));
vi.mock('@/src/db', () => ({
  identities: { id: 'id' },
  db: { select: () => ({ from: () => ({ where: () => ({ limit: h.select }) }) }) },
}));
vi.mock('@/src/lib/kernel/connection-principal', () => ({ resolveConnectionPrincipal: h.principal }));
vi.mock('../turn-speaker', () => ({ resolveTurnSpeaker: h.speaker }));
vi.mock('../hosted-instance', () => ({ hostedInferenceInstance: h.instance }));
vi.mock('../brain', () => ({
  resolveBrain: h.resolve,
  NoBrainSealedError: class extends Error {},
  NoModelSelectedError: class extends Error {},
}));
import { resolveTurnBrain } from '../turn-brain';
import { ExternalMcpError } from '@/src/lib/kernel/external-mcp-policy';

const BOT = 'did:imajin:bot', ORG = 'did:imajin:org', HUMAN = 'did:imajin:speaker';
const context = { ownerDid: ORG, caller: { actorDid: BOT, actingAs: ORG }, turn: { reference: 'msg_prompt' } };
const orgContext = { memberDid: BOT, orgDid: ORG, assignedAgentDid: BOT };
const speaker = { speakerDid: HUMAN, speakerReferenceId: 'msg_prompt' };
const brain = (credentialDid: string) => ({ credentialDid, connector: 'anthropic', modelId: 'chosen', apiKey: 'fixture' });
beforeEach(() => {
  vi.resetAllMocks();
  h.principal.mockResolvedValue({ ownerDid: ORG, actorDid: BOT, orgContext });
  h.select.mockResolvedValue([{ subtype: 'agent', suspendedAt: null }]);
  h.speaker.mockResolvedValue(speaker);
  h.resolve.mockImplementation(async ({ ownerDid, orgContext: org }) => {
    throw new ExternalMcpError(403, 'Not loaded', org ? 'org_grant_required' : 'connection_not_loaded');
  });
});
describe('strict relationship priority', () => {
  it('hosted instances use only their owning org even when speaker and agent keys exist', async () => {
    h.instance.mockResolvedValue({ ownerDid: ORG, instanceId: 'inst_hosted' });
    h.resolve.mockResolvedValue(brain(ORG));
    expect(await resolveTurnBrain(context)).toMatchObject({
      credentialDid: ORG, actorDid: BOT, instanceId: 'inst_hosted', keySource: 'org',
    });
    expect(h.resolve.mock.calls).toEqual([[{ orgContext: { ...orgContext, instanceId: 'inst_hosted' } }, undefined]]);
    expect(h.speaker).not.toHaveBeenCalled();
  });
  it('hosted binding without a live assignment is not credential authority', async () => {
    h.instance.mockResolvedValue({ ownerDid: ORG, instanceId: 'inst_hosted' });
    h.principal.mockResolvedValue({ ownerDid: ORG, orgContext: { memberDid: BOT, orgDid: ORG } });
    await expect(resolveTurnBrain(context)).rejects.toMatchObject({ status: 403 });
    expect(h.resolve).not.toHaveBeenCalled();
  });
  it.each([{ rows: [] }, { rows: [{ subtype: 'agent', suspendedAt: new Date() }] }])(
    'refuses a missing or suspended actor before credential access', async ({ rows }) => {
      h.select.mockResolvedValue(rows);
      await expect(resolveTurnBrain(context)).rejects.toMatchObject({ status: 403, code: 'identity_inactive' });
      expect(h.resolve).not.toHaveBeenCalled();
      expect(h.speaker).not.toHaveBeenCalled();
    },
  );
  it.each(['connection_not_loaded', 'credential_unavailable', 'connection_suspended'] as const)(
    'hosted %s never attempts another identity or key', async code => {
      h.instance.mockResolvedValue({ ownerDid: ORG, instanceId: 'inst_hosted' });
      h.resolve.mockRejectedValue(new ExternalMcpError(403, 'Org credential refused', code));
      await expect(resolveTurnBrain(context)).rejects.toThrow('Org credential refused');
      expect(h.resolve.mock.calls).toEqual([[{ orgContext: { ...orgContext, instanceId: 'inst_hosted' } }, undefined]]);
      expect(h.speaker).not.toHaveBeenCalled();
    },
  );
  it('speaker personal wins before every other key, regardless of requested model', async () => {
    h.resolve.mockResolvedValue(brain(HUMAN));
    expect(await resolveTurnBrain(context, { model: 'different-model' })).toMatchObject({ ...speaker, keySource: 'speaker_personal', credentialDid: HUMAN });
    expect(h.resolve.mock.calls).toEqual([[{ ownerDid: HUMAN, exclusive: true }, { model: 'different-model' }]]);
  });
  it('agent own is second and never considers an owner/controller/registrant personal key', async () => {
    h.resolve.mockImplementation(async ctx => {
      if (ctx.ownerDid === BOT) return brain(BOT);
      throw new ExternalMcpError(403, 'Not loaded', 'connection_not_loaded');
    });
    expect(await resolveTurnBrain(context)).toMatchObject({ ...speaker, keySource: 'agent_own', credentialDid: BOT });
    expect(h.resolve.mock.calls.map(([ctx]) => ctx.ownerDid)).toEqual([HUMAN, BOT]);
  });
  it('speaker org grant is third, with the exact speaker and serving org', async () => {
    h.resolve.mockImplementation(async ctx => {
      if (ctx.orgContext) return brain(ORG);
      throw new ExternalMcpError(403, 'Not loaded', 'connection_not_loaded');
    });
    expect(await resolveTurnBrain(context)).toMatchObject({ keySource: 'speaker_org_grant', credentialDid: ORG, ...speaker });
    expect(h.resolve).toHaveBeenLastCalledWith({ orgContext: { memberDid: HUMAN, orgDid: ORG } }, undefined);
  });
  it('authorized org is last, and never bills the speaker for its key', async () => {
    h.resolve.mockImplementation(async ctx => {
      if (ctx.orgContext?.assignedAgentDid) return brain(ORG);
      throw new ExternalMcpError(403, 'Not loaded', ctx.orgContext ? 'org_grant_required' : 'connection_not_loaded');
    });
    expect(await resolveTurnBrain(context)).toMatchObject({ keySource: 'org', credentialDid: ORG, ...speaker });
    expect(h.resolve).toHaveBeenLastCalledWith({ orgContext }, undefined);
  });
  it('without verified speaker considers only agent then authorized org', async () => {
    h.speaker.mockResolvedValue(undefined);
    h.resolve.mockRejectedValueOnce(new ExternalMcpError(403, 'Not loaded', 'connection_not_loaded')).mockResolvedValueOnce(brain(ORG));
    expect(await resolveTurnBrain(context)).toMatchObject({ keySource: 'org', credentialDid: ORG });
    expect(h.resolve.mock.calls).toEqual([[{ ownerDid: BOT, exclusive: true }, undefined], [{ orgContext }, undefined]]);
  });
  it.each(['connection_suspended', 'credential_unavailable'])('never bypasses %s via org fallback', async code => {
    h.resolve.mockRejectedValueOnce(new ExternalMcpError(403, 'Not loaded', 'connection_not_loaded'))
      .mockRejectedValueOnce(new ExternalMcpError(403, 'Not loaded', 'connection_not_loaded'))
      .mockRejectedValueOnce(new ExternalMcpError(403, 'Denied', code as 'connection_suspended'));
    await expect(resolveTurnBrain(context)).rejects.toThrow('Denied');
    expect(h.resolve).toHaveBeenCalledTimes(3);
  });
  it('checks live assignment/service authority before any credential access', async () => {
    h.principal.mockRejectedValue(new Error('service not allowed'));
    await expect(resolveTurnBrain(context)).rejects.toThrow('service not allowed');
    expect(h.resolve).not.toHaveBeenCalled();
  });
  it.each([undefined, 'did:imajin:org'])('human effective context remains canonical (actingAs=%s)', async actingAs => {
    h.select.mockResolvedValue([{ subtype: 'human', suspendedAt: null }]);
    const principal = { ownerDid: actingAs ?? HUMAN, actorDid: HUMAN, ...(actingAs ? { orgContext: { memberDid: HUMAN, orgDid: ORG } } : {}) };
    h.principal.mockResolvedValue(principal);
    h.resolve.mockResolvedValue(brain(principal.ownerDid));
    await resolveTurnBrain({ ownerDid: principal.ownerDid, caller: { actorDid: HUMAN, actingAs }, turn: { reference: null } });
    expect(h.resolve).toHaveBeenCalledWith({ ...principal, exclusive: true }, undefined);
    expect(h.speaker).not.toHaveBeenCalled();
  });
});
