/**
 * Agent identity minting (#1933: extracted from `POST /auth/api/agents` so
 * the envelope provisioner reuses the exact same identity-registration
 * primitive rather than re-implementing it — the issue's own instruction:
 * "Reuse these as libraries. Do not re-implement identity bootstrap").
 *
 * This is deliberately the same transaction shape `apps/kernel/app/auth/api/agents/route.ts`
 * always had: generate an Ed25519 keypair server-side, insert the `identities`
 * row, and, for personal principals only, insert both `identity_members`
 * rows (owner + reverse role='agent') atomically. Organization agents have
 * no membership links in either direction: their authority is only a grant.
 */
import { db, identities, identityMembers, agentProvisions } from '@/src/db';
import { eq, and, isNull } from 'drizzle-orm';
import { generateKeypair } from '@imajin/auth';
import { didFromPublicKey } from '@/src/lib/auth/crypto';
import { authorizeAgentApp } from './agent-app';
import { agentHandleError } from './agent-handle';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface MintAgentIdentityInput {
  handle: string;
  displayName?: string | null;
  bio?: string | null;
  /** Serving principal. Stored organization scope suppresses both legacy membership links. */
  actingDid: string;
  /** Internal provision record; public create callers cannot supply this. */
  provisionId?: string;
  /** Internal employee-consent hold. No authenticated runtime before acceptance. */
  pendingAcceptance?: boolean;
}

export interface MintAgentIdentityResult {
  did: string;
  handle: string;
  displayName: string | null;
  keypair: { privateKey: string; publicKey: string };
  createdAt: string;
}

export class MintAgentIdentityError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = 'MintAgentIdentityError';
  }
}

export function validateHandle(handle: unknown): asserts handle is string {
  const error = agentHandleError(handle);
  if (error) throw new MintAgentIdentityError(error, 400);
}

function isHandleCollision(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const failure = error as { code?: string; constraint?: string; constraint_name?: string; cause?: unknown };
  const constraint = failure.constraint ?? failure.constraint_name ?? '';
  return (failure.code === '23505' && ['identities_handle_unique', 'identities_handle_key'].includes(constraint))
    || isHandleCollision(failure.cause);
}

async function insertAgentIdentity(
  input: MintAgentIdentityInput,
  keypair: { privateKey: string; publicKey: string },
  tx: Transaction,
) {
  const agentDid = didFromPublicKey(keypair.publicKey);
  const displayName = input.displayName?.trim().slice(0, 100) || null;
  const metadata: Record<string, unknown> = {};
  if (input.bio && typeof input.bio === 'string') metadata.bio = input.bio.trim().slice(0, 500);
  await tx.insert(identities).values({
    id: agentDid, scope: 'actor', subtype: 'agent', publicKey: keypair.publicKey,
    handle: input.handle, name: displayName, tier: 'preliminary', metadata,
    suspendedAt: input.pendingAcceptance ? new Date() : null,
  });
  await authorizeAgentApp({
    agentDid, ...keypair, ownerDid: input.actingDid, name: displayName ?? input.handle,
  }, tx);
  return { did: agentDid, handle: input.handle, displayName, createdAt: new Date().toISOString() };
}

/**
 * Instance-only custody rail. Caller holds the business row lock and commits
 * instance.created on the same transaction. No membership authority is minted.
 * The private key never leaves this primitive, including on partial failure.
 */
export async function mintSealedAgentIdentity(input: MintAgentIdentityInput, tx: Transaction) {
  validateHandle(input.handle);
  const [owner] = await tx.select({ scope: identities.scope }).from(identities)
    .where(and(eq(identities.id, input.actingDid), isNull(identities.suspendedAt))).limit(1);
  if (owner?.scope !== 'business') throw new MintAgentIdentityError('Business DID required', 403);
  const { sealAndGrantStaticSecret, vaultService } = await import('@/src/lib/vault');
  const { getNodeSigningIdentity } = await import('@/src/lib/vault/sealing');
  const keypair = generateKeypair();
  const did = didFromPublicKey(keypair.publicKey);
  const field = `agent-key:${input.actingDid}:${did}`;
  const sealed = await sealAndGrantStaticSecret(field, keypair.privateKey, {
    principalDid: input.actingDid, granteeDid: getNodeSigningIdentity().senderDid,
    purpose: `agent-instance:${did}`, oneTime: false, tx,
  });
  const agent = await insertAgentIdentity(input, keypair, tx).catch((error: unknown) => {
    if (isHandleCollision(error)) throw new MintAgentIdentityError('Agent handle is already taken', 409);
    throw error;
  });
  // A rollback can leave only inaccessible ciphertext at this unique field.
  await vaultService.set(sealed.entry);
  return { ...agent, publicKey: keypair.publicKey };
}

/**
 * Mint a brand-new agent identity serving `actingDid`. Throws
 * `MintAgentIdentityError` (with an HTTP-shaped `status`) for validation and
 * conflict failures; callers translate that into their own response shape.
 */
export async function mintAgentIdentity(input: MintAgentIdentityInput): Promise<MintAgentIdentityResult> {
  validateHandle(input.handle);
  const handle = input.handle;
  const trimmedDisplayName = input.displayName?.trim().slice(0, 100) || null;

  const existing = await db
    .select({ id: identities.id })
    .from(identities)
    .where(eq(identities.handle, handle))
    .limit(1);
  if (existing.length > 0) {
    throw new MintAgentIdentityError(`Handle @${handle} is already taken`, 409);
  }
  // Resolve scope from storage, never a caller-provided flag. This primitive
  // is shared by provisioning and direct creation, so neither path can mint
  // an organization-wide controller through legacy membership authority.
  const [servingIdentity] = await db
    .select({ scope: identities.scope })
    .from(identities)
    .where(eq(identities.id, input.actingDid))
    .limit(1);
  if (!servingIdentity) {
    throw new MintAgentIdentityError('Serving identity not found', 404);
  }
  const isOrganization = ['business', 'community', 'family'].includes(servingIdentity.scope);
  // #3193: plain create has no operator-selected scopes/provision lifecycle.
  // Refuse instead of inventing authority or minting another orphan.
  if (isOrganization && !input.provisionId) {
    throw new MintAgentIdentityError('Organizations must use Provision agent to select delegation capabilities', 403);
  }

  const { privateKey, publicKey } = generateKeypair();
  const agentDid = didFromPublicKey(publicKey);

  await db.transaction(async (tx) => {
    if (isOrganization) {
      const [provision] = await tx.select({ id: agentProvisions.id }).from(agentProvisions)
        .where(and(eq(agentProvisions.id, input.provisionId!), eq(agentProvisions.servingDid, input.actingDid),
          eq(agentProvisions.handle, handle), isNull(agentProvisions.agentDid))).limit(1).for('update');
      if (!provision) throw new MintAgentIdentityError('Valid Provision agent record required', 403);
      // Bind before commit: a crash cannot leave an untracked org identity.
      await tx.update(agentProvisions).set({ agentDid }).where(eq(agentProvisions.id, provision.id));
    }
    await insertAgentIdentity(input, { privateKey, publicKey }, tx);

    if (isOrganization) return;

    await tx.insert(identityMembers).values({
      identityDid: agentDid,
      memberDid: input.actingDid,
      role: 'owner',
      addedBy: input.actingDid,
      addedVia: 'direct',
    });

    await tx.insert(identityMembers).values({
      identityDid: input.actingDid,
      memberDid: agentDid,
      role: 'agent',
      addedBy: input.actingDid,
      addedVia: 'agent',
    });
  }).catch((error: unknown) => {
    if (isHandleCollision(error)) throw new MintAgentIdentityError(`Handle @${handle} is already taken`, 409);
    throw error;
  });

  return {
    did: agentDid,
    handle,
    displayName: trimmedDisplayName,
    keypair: { privateKey, publicKey },
    createdAt: new Date().toISOString(),
  };
}
