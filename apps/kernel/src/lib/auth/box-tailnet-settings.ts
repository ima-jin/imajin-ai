import { randomBytes } from 'node:crypto';
import { db } from '@/src/db';
import { vaultService } from '@/src/lib/vault';
import { stageTailnetKey, type TailnetConfig } from '@/src/lib/vault/tailnet-key';
import { claims, claimObject, claimString, lockInstance, requireLiveOwner } from './box-claims';
import { InstanceError } from './instance-registry';
import { latestTailnetConfig, recordTailnet, tailnetHistory } from './box-tailnet-history';

export function parseTailnetSettings(raw: unknown) {
  const input = claimObject(raw, ['tailnet', 'tag', 'authKey', 'tagged', 'preauthorized']);
  const tailnet = claimString(input.tailnet, /^[a-zA-Z0-9][a-zA-Z0-9.@_-]{0,252}$/);
  const tag = claimString(input.tag, /^tag:[a-z][a-z0-9-]{0,62}$/);
  // Opaque enrollment credential only. API tokens and OAuth credentials are not accepted.
  const authKey = claimString(input.authKey, /^tskey-auth-[a-zA-Z0-9-]{10,250}$/);
  if (input.tagged !== true || input.preauthorized !== true) {
    throw new InstanceError('Confirm the key is tagged and pre-authorized', 400);
  }
  return { tailnet, tag, authKey };
}

export function saveTailnetSettings(ownerDid: string, actorDid: string, instanceId: string, raw: unknown) {
  const input = parseTailnetSettings(raw);
  return db.transaction(async tx => {
    const instance = await lockInstance(tx, instanceId, ownerDid);
    await requireLiveOwner(tx, ownerDid, actorDid);
    if ((await claims(tx, instanceId)).some(row => row.type !== 'instance.claim.issued')) {
      throw new InstanceError('Seal the tailnet key before approving a claim', 409);
    }
    const previous = latestTailnetConfig(await tailnetHistory(tx, instanceId));
    const config: TailnetConfig = { instanceId, ownerDid, tailnet: input.tailnet, tag: input.tag,
      configId: `tnet_${randomBytes(16).toString('hex')}`, generation: (previous?.generation ?? 0) + 1 };
    const { entry } = await stageTailnetKey(tx, config, input.authKey);
    await recordTailnet(tx, instance, 'instance.tailnet.sealed', { ...config, actorDid });
    // Unique immutable field: rollback leaves at most inaccessible ciphertext.
    await vaultService.set(entry);
    return { ...config, sealed: true };
  });
}
