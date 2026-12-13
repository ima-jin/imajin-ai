import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { sealSecret, wrapFieldKey } from '@imajin/vault-core';
import { db, vaultDelegationGrants } from '@/src/db';
import { _applyDelegationGrant, sealAndGrantStaticSecret, vaultService } from './index';
import { getNodeSigningIdentity, getNodeXPrivateKey, getNodeXPublicKey, isVaultTier1 } from './sealing';
import { TAILNET_KEY_NAMESPACE } from './field-grammar';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type TailnetConfig = {
  configId: string; instanceId: string; ownerDid: string; tailnet: string; tag: string; generation: number;
};
const purpose = (config: TailnetConfig) => `box-tailnet:${config.instanceId}:${config.configId}`;
const field = (config: TailnetConfig) => `${TAILNET_KEY_NAMESPACE}:${config.ownerDid}:${config.instanceId}:${config.configId}`;

export async function stageTailnetKey(tx: Transaction, config: TailnetConfig, authKey: string) {
  if (isVaultTier1()) throw new Error('Tailnet custody unavailable');
  return sealAndGrantStaticSecret(field(config), authKey, {
    principalDid: config.ownerDid, granteeDid: getNodeSigningIdentity().senderDid,
    purpose: purpose(config), tx,
  });
}

/** The only release surface: caller holds the approved claim's instance lock. */
export async function sealTailnetKeyToBox(tx: Transaction, config: TailnetConfig, boxPublicKey: string) {
  if (isVaultTier1()) throw new Error('Tailnet custody unavailable');
  const grants = await tx.select().from(vaultDelegationGrants).where(and(
    eq(vaultDelegationGrants.subject, config.ownerDid), eq(vaultDelegationGrants.field, field(config)),
    eq(vaultDelegationGrants.grantedTo, getNodeSigningIdentity().senderDid),
    eq(vaultDelegationGrants.purpose, purpose(config)), eq(vaultDelegationGrants.status, 'active'),
  )).for('share');
  const grant = grants[0];
  const entry = await vaultService.get(field(config));
  if (grants.length !== 1 || grant.oneTime || (grant.expiresAt && grant.expiresAt.getTime() <= Date.now())
    || !entry || entry.deleted) throw new Error('Tailnet custody unavailable');
  const authKey = await _applyDelegationGrant(entry, grant, getNodeXPrivateKey(), entry.senderPubkey);
  if (!authKey) throw new Error('Tailnet custody unavailable');
  const key = randomBytes(32);
  try {
    return { sealed: sealSecret(JSON.stringify({ ...config, authKey }), key),
      wrappedKey: wrapFieldKey(key, boxPublicKey, getNodeXPrivateKey()), senderPublicKey: getNodeXPublicKey() };
  } finally { key.fill(0); }
}
