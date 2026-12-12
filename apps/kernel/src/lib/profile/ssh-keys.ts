import { and, eq, sql } from 'drizzle-orm';
import { canonicalize, crypto } from '@imajin/auth';
import { db, attestations } from '@/src/db';
import { getNodeSigningIdentity } from '@/src/lib/vault/sealing';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { parseProfileSshKey } from '../../../../../deploy/owner-box/ssh-public-keys.mjs';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ProfileSshKey = { publicKey: string; algorithm: string; fingerprint: string };
type KeyEvent = { sequence: number; fingerprint: string; key?: ProfileSshKey; actorDid: string };
const CONTEXT = 'profile.ssh-key';

export class ProfileSshKeyError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

/** Only the dedicated owner ceremony may write these node-signed events. */
async function history(did: string, reader: Pick<typeof db, 'select'>) {
  const rows = await reader.select().from(attestations).where(and(
    eq(attestations.contextType, CONTEXT), eq(attestations.contextId, did),
  ));
  const node = getNodeSigningIdentity();
  for (const row of rows) {
    if (row.issuerDid !== node.senderDid || row.subjectDid !== did
      || !['profile.ssh-key.added', 'profile.ssh-key.removed'].includes(row.type)
      || !crypto.verifySync(row.signature, canonicalize({
        subject_did: row.subjectDid, type: row.type, context_id: row.contextId,
        context_type: row.contextType, payload: row.payload, issued_at: row.issuedAt.getTime(),
      }), node.senderPubkey)) throw new Error('Invalid SSH key history');
  }
  return rows.map(row => ({ type: row.type, payload: row.payload as KeyEvent }))
    .sort((a, b) => a.payload.sequence - b.payload.sequence);
}

function project(rows: Awaited<ReturnType<typeof history>>) {
  const active = new Map<string, ProfileSshKey>();
  rows.forEach((row, sequence) => {
    const event = row.payload;
    if (event.sequence !== sequence) throw new Error('Invalid SSH key sequence');
    if (row.type === 'profile.ssh-key.removed') active.delete(event.fingerprint);
    else {
      const key = parseProfileSshKey(event.key?.publicKey);
      if (key.fingerprint !== event.fingerprint) throw new Error('Invalid SSH key binding');
      active.set(key.fingerprint, key);
    }
  });
  return [...active.values()].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
}

export async function listProfileSshKeys(did: string, reader: Pick<typeof db, 'select'> = db): Promise<ProfileSshKey[]> {
  return project(await history(did, reader));
}

/** Add/remove are serialized, signed state changes; historical keys are never deleted. */
export async function changeProfileSshKey(did: string, actorDid: string, action: 'add' | 'remove', value: unknown) {
  let key: ProfileSshKey | undefined;
  if (action === 'add') {
    try { key = parseProfileSshKey(value); }
    catch { throw new ProfileSshKeyError('Invalid SSH public key. Use ed25519, ecdsa, or RSA >= 3072 bits; never a private key.', 400); }
  } else if (typeof value !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(value)) {
    throw new ProfileSshKeyError('Invalid SSH key fingerprint', 400);
  }
  const fingerprint = key?.fingerprint ?? value as string;
  return await db.transaction(async tx => {
    const lockKey = `profile-ssh:${did}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const rows = await history(did, tx);
    const keys = project(rows);
    const exists = keys.some(item => item.fingerprint === fingerprint);
    if ((action === 'add' && exists) || (action === 'remove' && !exists)) return { keys };
    if (action === 'add' && keys.length >= 32) throw new ProfileSshKeyError('At most 32 active SSH public keys per profile', 409);
    await record(tx, did, action, { sequence: rows.length, fingerprint, actorDid, ...(key ? { key } : {}) });
    return { keys: action === 'add' ? [...keys, key!] : keys.filter(item => item.fingerprint !== fingerprint) };
  });
}

async function record(tx: Transaction, did: string, action: 'add' | 'remove', payload: KeyEvent) {
  const node = getNodeSigningIdentity();
  await tx.insert(attestations).values(await prepareMechanicalAttestation({
    subjectDid: did, type: action === 'add' ? 'profile.ssh-key.added' : 'profile.ssh-key.removed',
    contextId: did, contextType: CONTEXT, payload: { ...payload },
  }, undefined, { issuerDid: node.senderDid, privateKey: node.privateKeyHex }));
}
