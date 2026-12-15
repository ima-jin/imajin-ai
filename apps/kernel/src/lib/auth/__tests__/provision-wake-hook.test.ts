import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentProvisionRow } from '@/src/db';

const mocks = vi.hoisted(() => ({
  provision: {} as Record<string, unknown> | undefined,
  grants: [] as Record<string, unknown>[],
  mint: vi.fn(), get: vi.fn(), attest: vi.fn(), update: vi.fn(), execute: vi.fn(),
}));
vi.mock('@/src/lib/vault/mint', () => ({ mintProvisionHookToken: mocks.mint }));
vi.mock('@/src/lib/vault', () => ({ vaultService: { get: mocks.get } }));
vi.mock('@/src/lib/vault/sealing', () => ({ getNodeSigningIdentity: () => ({ senderDid: 'did:imajin:node' }) }));
vi.mock('@imajin/auth', () => ({ emitAttestation: mocks.attest }));
vi.mock('@/src/db', () => {
  const agentProvisions = { id: 'provision-id' };
  const vaultDelegationGrants = { field: 'field', subject: 'subject', grantedTo: 'grantedTo' };
  const tx = {
    execute: mocks.execute,
    select: () => ({ from: (table: unknown) => ({ where: () => ({
      for: async () => mocks.provision ? [mocks.provision] : [],
      limit: async () => table === vaultDelegationGrants ? mocks.grants : [],
    }) }) }),
    update: () => ({ set: (data: unknown) => ({ where: () => mocks.update(data) }) }),
  };
  return { db: { transaction: (fn: (arg: typeof tx) => unknown) => fn(tx) }, agentProvisions, vaultDelegationGrants };
});
import { needsProvisionWakeHook, prepareProvisionWakeHook } from '../provision-wake-hook';

const agentDid = 'did:imajin:staff';
const purpose = `openclaw-wake:${agentDid}`;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.provision = { id: 'prov_fake', servingDid: 'did:imajin:personal', agentDid,
    harness: 'openclaw', placement: 'local', model: {}, steps: [], status: 'envelope_rendered' };
  mocks.grants = [];
  mocks.get.mockResolvedValue(null);
  mocks.mint.mockImplementation(async params => {
    await params.record('vdg_fake_ref');
    return { grantId: 'vdg_fake_ref' };
  });
  mocks.attest.mockResolvedValue({});
});

describe('sealed provision wake hook', () => {
  it.each(['did:imajin:personal', 'did:imajin:org'])('seals only for effective owner %s and grants only to the agent', async ownerDid => {
    mocks.provision!.servingDid = ownerDid;
    expect(await prepareProvisionWakeHook('prov_fake', ownerDid)).toEqual({ grantId: 'vdg_fake_ref' });
    expect(mocks.execute).toHaveBeenCalledOnce();
    expect(mocks.mint).toHaveBeenCalledWith(expect.objectContaining({
      field: purpose, purpose, principalDid: ownerDid, agentDid,
    }));
    expect(mocks.attest).toHaveBeenCalledWith(expect.objectContaining({
      issuer_did: 'did:imajin:node', subject_did: agentDid,
      payload: { purpose, grantId: 'vdg_fake_ref', provisionId: 'prov_fake', ownerDid },
    }));
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({
      steps: [expect.objectContaining({ step: 'seal_wake_hook', status: 'ok' })],
    }));
  });

  it('reuses the sealed grant on replay, never rotating it', async () => {
    mocks.grants = [{ id: 'vdg_fake_ref', status: 'active', purpose }];
    expect(await prepareProvisionWakeHook('prov_fake', 'did:imajin:personal')).toEqual({ grantId: 'vdg_fake_ref' });
    expect(mocks.mint).not.toHaveBeenCalled();
    expect(mocks.attest).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'revoked' }, { purpose: 'other' }, { expiresAt: new Date(0) },
    { oneTime: true, consumedAt: new Date() },
  ])('refuses unavailable grants rather than silently rekeying %#', async patch => {
    mocks.grants = [{ id: 'vdg_fake_ref', status: 'active', purpose, ...patch }];
    await expect(prepareProvisionWakeHook('prov_fake', 'did:imajin:personal')).rejects.toThrow('renewal');
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it.each([
    { servingDid: 'did:imajin:other' }, { status: 'revoked' }, { agentDid: null },
    { harness: 'nanoclaw' },
  ])('refuses invalid or unauthorized provisions %#', async patch => {
    Object.assign(mocks.provision!, patch);
    await expect(prepareProvisionWakeHook('prov_fake', 'did:imajin:personal')).rejects.toThrow();
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('refuses a missing provision and an orphaned field without mutating anything', async () => {
    const row = mocks.provision;
    mocks.provision = undefined;
    await expect(prepareProvisionWakeHook('prov_fake', 'did:imajin:personal')).rejects.toThrow();
    mocks.provision = row;
    mocks.get.mockResolvedValue({ field: purpose });
    await expect(prepareProvisionWakeHook('prov_fake', 'did:imajin:personal')).rejects.toThrow('renewal');
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it('supports pinned hosted staff and propagates vault failure without reporting success', async () => {
    Object.assign(mocks.provision!, { placement: 'hosted', model: { workspace: {} } });
    expect(needsProvisionWakeHook(mocks.provision as unknown as AgentProvisionRow)).toBe(true);
    mocks.mint.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(prepareProvisionWakeHook('prov_fake', 'did:imajin:personal')).rejects.toThrow();
    expect(mocks.attest).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
