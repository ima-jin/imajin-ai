import { and, eq } from 'drizzle-orm';
import { db, attestations } from '@/src/db';
import { getInstance } from '@/src/lib/auth/instance-registry';
import { ExternalMcpError } from '@/src/lib/kernel/external-mcp-policy';
import type { ConnectionCaller } from '@/src/lib/kernel/connection-principal-policy';

const refused = () => new ExternalMcpError(403, 'Hosted instance is not started or its owning organization is unavailable');

/**
 * Discover by authenticated agent DID, never by a caller-supplied instance id.
 * Keep destroyed genesis records in this lookup: disappearance must not enable
 * the ordinary personal-key walk. The registry verifies the complete signed fold.
 * This binding selects an owner; it does not confer delegation authority.
 */
export async function hostedInferenceInstance(caller: ConnectionCaller) {
  const rows = await db.select({ payload: attestations.payload }).from(attestations).where(and(
    eq(attestations.subjectDid, caller.actorDid), eq(attestations.contextType, 'agent.instance'),
    eq(attestations.type, 'instance.created'),
  ));
  if (rows.length === 0) return;
  if (rows.length !== 1) throw refused();
  const payload = rows[0].payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw refused();
  const { ownerDid, instanceId } = payload as Record<string, unknown>;
  if (typeof ownerDid !== 'string' || typeof instanceId !== 'string') throw refused();
  try {
    const { instance } = await getInstance(ownerDid, instanceId);
    if (instance.agentDid !== caller.actorDid || instance.state !== 'started'
      || (caller.actingAs && caller.actingAs !== ownerDid)
      || (caller.actingFor && caller.actingFor !== ownerDid)) throw refused();
    return instance;
  } catch {
    // Registry/custody diagnostics never reach the caller or logs.
    throw refused();
  }
}
