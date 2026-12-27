import { sql } from 'drizzle-orm';
import { db, identities, identityMembers, profiles, attestations } from '@/src/db';
import { getNodeSigningIdentity, isVaultTier1 } from '@/src/lib/vault/sealing';
import { didFromPublicKey } from './crypto';
import { deliverNodeGenesis, lockNodeConfig, mintNodeGenesis } from './node-genesis';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';

/** Bootstrap consumes the provisioned node signing key; it never silently re-keys a node. */
export async function bootstrapNodeIdentity(options: { name?: string; operatorDid?: string } = {}) {
  const result = await db.transaction(async tx => {
    const existing = await lockNodeConfig(tx);
    if (existing) return mintNodeGenesis(tx, existing);
    if (!process.env.AUTH_PRIVATE_KEY || isVaultTier1()) throw new Error('Node signing custody is not configured');
    const node = getNodeSigningIdentity();
    const nodeDid = didFromPublicKey(node.senderPubkey);
    const name = options.name || 'Imajin Node';
    await tx.insert(identities).values({
      id: nodeDid, scope: 'actor', subtype: 'node', publicKey: node.senderPubkey, name, tier: 'established',
    });
    if (options.operatorDid) {
      await tx.insert(identityMembers).values({
        identityDid: nodeDid, memberDid: options.operatorDid, role: 'owner', addedBy: nodeDid, addedVia: 'direct',
      });
    }
    await tx.insert(profiles).values({ did: nodeDid, displayName: name });
    await tx.execute(sql`
      UPDATE relay.relay_config SET imajin_did = ${nodeDid},
        node_operator_did = ${options.operatorDid ?? null} WHERE id = 'singleton'
    `);
    await tx.insert(attestations).values(await prepareMechanicalAttestation({
      subjectDid: nodeDid, type: 'identity.created', contextId: nodeDid, contextType: 'node.bootstrap',
      payload: { publicKey: node.senderPubkey, name, operatorDid: options.operatorDid ?? null },
    }, undefined, { issuerDid: nodeDid, privateKey: node.privateKeyHex }));
    return mintNodeGenesis(tx, nodeDid);
  });
  return deliverNodeGenesis(result);
}
