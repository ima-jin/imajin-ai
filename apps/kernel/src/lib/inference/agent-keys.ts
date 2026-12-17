import { and, desc, eq } from 'drizzle-orm';
import { db, attestations, identities, usageIncurred } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { listConnectorRegistrations } from '@/src/lib/kernel/connector-registry-store';
import { isOrgScope } from '@/src/lib/kernel/connection-principal-policy';
import { hasOrgConnectionProvenance, isLiveConnection } from '@/src/lib/kernel/member-connection-gate';
import { deleteFromVault, vaultService } from '@/src/lib/vault';
import { vaultFieldStatus } from '@/src/lib/vault/field-status';

// Explicit module loaders, never an import path selected by request input.
const providers = {
  gemini: () => import('@/src/lib/gemini/connector'),
  anthropic: () => import('@/src/lib/anthropic/connector'),
  xai: () => import('@/src/lib/xai/connector'),
  openai: () => import('@/src/lib/openai/connector'),
  moonshot: () => import('@/src/lib/moonshot/connector'),
  zai: () => import('@/src/lib/zai/connector'),
  openrouter: () => import('@/src/lib/openrouter/connector'),
};
export type AgentKeyProvider = keyof typeof providers;
export const agentKeyProviders = Object.keys(providers) as AgentKeyProvider[];
export function isAgentKeyProvider(value: unknown): value is AgentKeyProvider {
  return typeof value === 'string' && Object.hasOwn(providers, value);
}

/** Allowlisted usage columns only: never provider payloads or vault references. */
export function recentAgentKeyUsage(agentDid: string) {
  return db.select({
    id: usageIncurred.id, turnId: usageIncurred.turnId, provider: usageIncurred.provider,
    keySource: usageIncurred.keySource, speakerDid: usageIncurred.speakerDid,
    speakerReferenceId: usageIncurred.speakerReferenceId, createdAt: usageIncurred.createdAt,
  }).from(usageIncurred).where(and(
    eq(usageIncurred.agentDid, agentDid), eq(usageIncurred.source, 'inference-passthrough'),
  )).orderBy(desc(usageIncurred.createdAt), desc(usageIncurred.id)).limit(20);
}

/** Called only after live controller authorization. No read here unseals. */
export async function readAgentKeys(agentDid: string, ownerDid: string | null) {
  const own = await Promise.all(agentKeyProviders.map(async provider => {
    const field = `${provider}-api-key:${agentDid}`;
    const [status, history] = await Promise.all([
      vaultFieldStatus(field), vaultService.getHistory(field),
    ]);
    return { provider, status, history: history.slice(0, 10).map(entry => ({
      action: entry.deleted ? 'removed' : 'sealed', at: entry.timestamp,
    })) };
  }));
  const [owner] = ownerDid ? await db.select({ scope: identities.scope }).from(identities)
    .where(eq(identities.id, ownerDid)).limit(1) : [];
  const orgDid = owner && isOrgScope(owner.scope) ? ownerDid : null;
  const loadedConnections = orgDid ? (await listConnectorRegistrations(orgDid))
    .filter(row => row.slot === 'primary' && row.purpose === 'inference'
      && isAgentKeyProvider(row.provider) && isLiveConnection(row)
      && hasOrgConnectionProvenance(row) && !!row.sealedKeyField)
    .map(row => ({ provider: row.provider, status: 'loaded', loadedAt: row.loadedAt })) : [];
  return { agentDid, own, org: { did: orgDid, keys: loadedConnections }, turns: await recentAgentKeyUsage(agentDid) };
}

export interface AgentKeyInput { provider: AgentKeyProvider; token: string; modelId?: string }
export function parseAgentKeyInput(raw: unknown): AgentKeyInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).some(key => !['provider', 'token', 'modelId'].includes(key))
    || !isAgentKeyProvider(body.provider) || typeof body.token !== 'string'
    || !body.token.trim() || body.token.length > 16_384) return null;
  if (body.modelId !== undefined && (typeof body.modelId !== 'string'
    || !body.modelId.trim() || body.modelId.length > 200
    || body.modelId.includes(body.token.trim()))) return null;
  return { provider: body.provider, token: body.token.trim(),
    ...(typeof body.modelId === 'string' ? { modelId: body.modelId.trim() } : {}) };
}

/** Existing connector seal path; removals append signed tombstones, never delete history. */
export async function mutateAgentKey(
  agentDid: string, actorDid: string, provider: AgentKeyProvider, input?: AgentKeyInput,
) {
  const attestation = await prepareMechanicalAttestation({
    subjectDid: agentDid, type: 'connector.agent-key', contextId: agentDid,
    contextType: 'agent-key', payload: { actorDid, provider, action: input ? 'sealed' : 'removed' },
  });
  const connector = await providers[provider]();
  if (input) {
    await connector.sealApiKey(agentDid, input.token, undefined, input.modelId);
  } else {
    await connector.revokeApiKey(agentDid);
    // Also handles legacy v1 entries and Tier 1 keys still awaiting approval.
    await deleteFromVault(`${provider}-api-key:${agentDid}`);
  }
  await db.insert(attestations).values(attestation);
}
