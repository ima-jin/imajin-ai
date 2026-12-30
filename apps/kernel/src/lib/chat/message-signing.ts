import { eq } from 'drizzle-orm';
import { canonicalize, crypto as authCrypto } from '@imajin/auth';
import { verifyChain } from '@imajin/dfos';
import { db, identities } from '@/src/db';
import { getChainByImajinDid } from '@/src/lib/auth/dfos';
import { didFromPublicKey } from '@/src/lib/auth/crypto';

export class MessageSigningError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'MessageSigningError';
  }
}

export interface MessageSigningInput {
  conversationDid: string;
  fromDid: string;
  content: Record<string, unknown>;
  signature?: unknown;
  createdAt?: unknown;
}

function payloadFor(input: MessageSigningInput, createdAt: Date): string {
  return canonicalize({
    conversationDid: input.conversationDid,
    content: input.content,
    fromDid: input.fromDid,
    createdAt: createdAt.toISOString(),
  });
}

/** Existing presence/human policy: node-witnessed, chain-gated and best-effort. */
async function signChainMessage(fromDid: string, payload: string): Promise<string | null> {
  const privateKey = process.env.AUTH_PRIVATE_KEY;
  if (!privateKey) return null;
  try {
    const chain = await getChainByImajinDid(fromDid);
    if (!chain) return null;
    const verified = await verifyChain(chain.log as string[]);
    if (verified.isDeleted || verified.authKeys.length === 0) return null;
    return authCrypto.signSync(payload, privateKey);
  } catch {
    return null;
  }
}

function verifyClientMessage(input: MessageSigningInput, publicKey: string) {
  const createdAt = typeof input.createdAt === 'string' ? new Date(input.createdAt) : new Date(Number.NaN);
  if (!Number.isFinite(createdAt.getTime())
    || createdAt.toISOString() !== input.createdAt
    || Math.abs(Date.now() - createdAt.getTime()) > 5 * 60_000
    || typeof input.signature !== 'string' || !authCrypto.isValidSignature(input.signature)) {
    throw new MessageSigningError('Agent signature and a recent ISO createdAt are required', 400);
  }
  if (!authCrypto.verifySync(input.signature, payloadFor(input, createdAt), publicKey)) {
    throw new MessageSigningError('Invalid agent message signature', 403);
  }
  return { createdAt, signature: input.signature };
}

/** Resolve the stored effective sender, never a body subtype or session owner's key. */
export async function signChatMessage(input: MessageSigningInput) {
  const [sender] = await db.select({
    subtype: identities.subtype, publicKey: identities.publicKey, suspendedAt: identities.suspendedAt,
  }).from(identities).where(eq(identities.id, input.fromDid)).limit(1);
  if (!sender) throw new MessageSigningError('Message sender unavailable', 503);
  const createdAt = new Date();
  if (sender.subtype !== 'agent') {
    return { createdAt, signature: await signChainMessage(input.fromDid, payloadFor(input, createdAt)) };
  }
  if (sender.suspendedAt || !authCrypto.isValidPublicKey(sender.publicKey)
    || didFromPublicKey(sender.publicKey) !== input.fromDid) {
    throw new MessageSigningError('Agent signing identity unavailable', 403);
  }
  if (input.signature !== undefined || input.createdAt !== undefined) {
    return verifyClientMessage(input, sender.publicKey);
  }
  try {
    const { signCustodiedAgentMessage } = await import('@/src/lib/vault/agent-key-delivery');
    const signature = await signCustodiedAgentMessage(input.fromDid, payloadFor(input, createdAt));
    if (!authCrypto.verifySync(signature, payloadFor(input, createdAt), sender.publicKey)) {
      throw new Error('Unavailable');
    }
    return { createdAt, signature };
  } catch {
    // Custody errors may contain secret material; never log or return the cause.
    throw new MessageSigningError('Agent message signing unavailable; supply an agent-signed payload', 503);
  }
}
