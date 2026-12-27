import { sql, eq } from 'drizzle-orm';
import { crypto as authCrypto } from '@imajin/auth';
import { createIdentityChain } from '@imajin/dfos';
import { db, identities, identityChains, storedKeys, attestations } from '@/src/db';
import { getNodeSigningIdentity, isVaultTier1 } from '@/src/lib/vault/sealing';
import { decryptSecret } from './encrypt';
import { storeDfosChain } from './dfos';
import { ingestLocalNodeOperations } from '@/src/lib/registry/relay/local-node-ingest';
import { nodeDfosKeyField, NODE_DFOS_PURPOSE } from './node-dfos-key';
import { prepareMechanicalAttestation } from './emit-mechanical-attestation';

export type NodeGenesisTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export interface NodeGenesisResult {
  status: 'created' | 'exists';
  nodeDid: string;
  dfosDid: string;
  headCid: string;
  relayAccepted?: boolean;
}

/** Shared serialization point for bootstrap and repair. Never use RELAY_DID. */
export async function lockNodeConfig(tx: NodeGenesisTransaction): Promise<string | null> {
  const rows = await tx.select({ imajinDid: sql<string | null>`imajin_did` })
    .from(sql`relay.relay_config`).where(sql`id = 'singleton'`).for('update');
  if (rows.length !== 1) throw new Error('Node relay configuration missing');
  return rows[0].imajinDid;
}

/** Caller holds the singleton lock. All DB writes and the signed audit commit together. */
export async function mintNodeGenesis(tx: NodeGenesisTransaction, nodeDid: string) {
  const [existing] = await tx.select().from(identityChains).where(eq(identityChains.did, nodeDid)).limit(1);
  if (existing) {
    return { status: 'exists' as const, nodeDid, dfosDid: existing.dfosDid, headCid: existing.headCid };
  }
  if (!process.env.AUTH_PRIVATE_KEY || isVaultTier1()) throw new Error('Node signing custody is not configured');
  const [identity] = await tx.select().from(identities).where(eq(identities.id, nodeDid)).for('update');
  if (!identity || identity.scope !== 'actor' || identity.subtype !== 'node' || identity.suspendedAt) {
    throw new Error('Configured identity is not an active node');
  }
  const seed = await existingNodeSeed(tx, nodeDid, identity.publicKey);
  const { sealAndGrantStaticSecret, vaultService } = await import('@/src/lib/vault');
  const field = nodeDfosKeyField(nodeDid);
  const custody = await sealAndGrantStaticSecret(field, seed, {
    principalDid: nodeDid, granteeDid: getNodeSigningIdentity().senderDid,
    purpose: NODE_DFOS_PURPOSE, oneTime: false, expiresAt: null, tx,
  });
  if (!custody.grantId) throw new Error('Node signing custody is not active');
  const chain = await createIdentityChain({ privateKeyHex: seed, publicKeyHex: identity.publicKey });
  if (!await storeDfosChain(nodeDid, { ...chain, headCid: chain.operationCID }, { executor: tx, ingest: false })) {
    throw new Error('Node chain changed during genesis mint');
  }
  const audit = await prepareMechanicalAttestation({
    subjectDid: nodeDid, type: 'vault.key.imported', contextId: chain.did, contextType: 'dfos.node-genesis',
    payload: { nodeDid, dfosDid: chain.did, headCid: chain.operationCID, field, grantId: custody.grantId },
  }, undefined, { issuerDid: nodeDid, privateKey: seed });
  await tx.insert(attestations).values(audit);
  // A rollback can leave inaccessible ciphertext, never a published replacement genesis.
  await vaultService.set(custody.entry);
  return {
    status: 'created' as const, nodeDid, dfosDid: chain.did, headCid: chain.operationCID, log: chain.log,
  };
}

async function existingNodeSeed(tx: NodeGenesisTransaction, nodeDid: string, publicKey: string): Promise<string> {
  const node = getNodeSigningIdentity();
  if (node.senderPubkey === publicKey) return node.privateKeyHex;
  // Legacy bootstrap stored a different node key under the MFA encryption rail.
  // Never permit that rail's deterministic development fallback for recovery.
  if (!/^[a-f0-9]{64}$/i.test(process.env.MFA_ENCRYPTION_KEY ?? '')) throw new Error('Node key encryption is not configured');
  const [stored] = await tx.select().from(storedKeys).where(eq(storedKeys.did, nodeDid)).for('update');
  if (!stored || stored.keyDerivation !== 'aes-256-gcm' || stored.salt !== 'server-side') {
    throw new Error('Existing node key unavailable');
  }
  try {
    const seed = decryptSecret(stored.encryptedKey);
    if (!/^[a-f0-9]{64}$/i.test(seed) || authCrypto.getPublicKey(seed) !== publicKey) throw new Error('Mismatch');
    return seed;
  } catch {
    throw new Error('Existing node key unavailable or does not match node identity');
  }
}

/** Commit first: retries must retain the SAME signed genesis after a delivery failure. */
export async function deliverNodeGenesis(result: Awaited<ReturnType<typeof mintNodeGenesis>>): Promise<NodeGenesisResult> {
  if (result.status === 'exists') return result;
  const relayAccepted = await ingestLocalNodeOperations(result.log);
  return { status: result.status, nodeDid: result.nodeDid, dfosDid: result.dfosDid, headCid: result.headCid, relayAccepted };
}

/** No new keys, DID selectors, forced replacement, or implicit replay. */
export async function repairNodeGenesis(): Promise<NodeGenesisResult> {
  const result = await db.transaction(async tx => {
    const nodeDid = await lockNodeConfig(tx);
    if (!nodeDid) throw new Error('Node identity must be bootstrapped first');
    return mintNodeGenesis(tx, nodeDid);
  });
  return deliverNodeGenesis(result);
}
