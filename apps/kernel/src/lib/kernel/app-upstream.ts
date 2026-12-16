import { and, desc, eq, or, sql } from 'drizzle-orm';
import { db, attestations, connectors, registryApps } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { auditMemberConnection, authorizeExternalMcp, disconnectExternalMcp } from './external-mcp';
import { ExternalMcpError } from './external-mcp-policy';
import { forwardAppUpstream } from './external-mcp-transport';
import { reserveExternalMcpCall } from './external-mcp-limits';
import { admitUpstreamIntent, verifyUpstreamIntent } from './app-upstream-intent';
import {
  connectionUnavailable, isLiveConnection, requireConnectionApp, type ExternalMcpCaller,
} from './member-connection-gate';
import {
  assertDeclaredCall, parseUpstream, storedUpstreamDeclarations, upstreamBinding, upstreamCallInput, upstreamDeclarations,
  upstreamConsentPermissions, upstreamProvider, UPSTREAM_READ_SCOPE, UPSTREAM_WRITE_SCOPE, type AppUpstream,
} from './app-upstream-policy';

export function declareAppUpstreams(appDid: string, raw: unknown) {
  const { upstreams } = parseUpstream(upstreamDeclarations, raw);
  const lockKey = `app-upstreams:${appDid}`;
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const app = await requireConnectionApp(tx, appDid, UPSTREAM_READ_SCOPE, true);
    const previous = parseUpstream(storedUpstreamDeclarations, { upstreams: app.upstreams }).upstreams;
    const optional = upstreams.filter(item => !item.requireIntent);
    if (optional.length) {
      // Once enabled, the untrusted relay cannot opt back out, even by withdrawing
      // and re-adding the same upstream. Declaration history is immutable.
      const requirements = optional.map(target => JSON.stringify([{ id: target.id, requireIntent: true }]));
      const [enabled] = await tx.select({ id: attestations.id }).from(attestations).where(and(
        eq(attestations.subjectDid, appDid), eq(attestations.type, 'connector.external-mcp'),
        eq(attestations.contextType, 'app-upstreams'),
        sql`${attestations.payload}->>'action' = 'upstreams-declared'`,
        or(...requirements.flatMap(requirement => [
          sql`${attestations.payload}->'upstreams' @> ${requirement}::jsonb`,
          sql`${attestations.payload}->'previous' @> ${requirement}::jsonb`,
        ])),
      )).limit(1);
      if (enabled || previous.some(item => item.requireIntent && optional.some(target => item.id === target.id))) {
        throw new ExternalMcpError(409, 'Upstream intent requirement cannot be disabled');
      }
    }
    await tx.update(registryApps).set({ upstreams, updatedAt: new Date() }).where(eq(registryApps.id, app.id));
    await tx.insert(attestations).values(await prepareMechanicalAttestation({
      subjectDid: appDid, type: 'connector.external-mcp', contextId: appDid, contextType: 'app-upstreams',
      payload: { action: 'upstreams-declared', appDid, previous: app.upstreams, upstreams },
    }));
    return { upstreams };
  });
}
/** Signed connection evidence retains personal revocation after an app/declaration disappears. */
async function latestConnectionEvidence(memberDid: string, appDid: string, upstreamId: string) {
  const [evidence] = await db.select({ payload: attestations.payload }).from(attestations).where(and(
    eq(attestations.subjectDid, memberDid), eq(attestations.type, 'connector.external-mcp'),
    sql`${attestations.payload}->>'action' = 'connected'`,
    sql`${attestations.payload}->>'appDid' = ${appDid}`,
    sql`${attestations.payload}->>'upstreamId' = ${upstreamId}`,
  )).orderBy(desc(attestations.issuedAt)).limit(1);
  return evidence?.payload as Record<string, unknown> | undefined;
}
export async function disconnectAppUpstream(memberDid: string, appDid: string, upstreamId: string) {
  const payload = await latestConnectionEvidence(memberDid, appDid, upstreamId);
  if (typeof payload?.connectionId !== 'string' || typeof payload.provider !== 'string') {
    return { disconnected: true };
  }
  return disconnectExternalMcp(memberDid, {
    connectionId: payload.connectionId, provider: payload.provider, scope: UPSTREAM_READ_SCOPE,
  }, appDid);
}
export async function resolveAppUpstream(appDid: string, upstreamId: string): Promise<AppUpstream> {
  const app = await requireConnectionApp(db, appDid, UPSTREAM_READ_SCOPE, true);
  // Stored pre-rollout declarations stay compatible; all new PUTs default true.
  const { upstreams } = parseUpstream(storedUpstreamDeclarations, { upstreams: app.upstreams });
  const target = upstreams.find(item => item.id === upstreamId);
  if (!target) throw new ExternalMcpError(403, 'Upstream not declared');
  return target;
}
/** Metadata only; current declarations are never presented as stale member consent. */
export async function appUpstreamConsent(memberDid: string, appDid: string, target: AppUpstream, connected: boolean) {
  const payload = await latestConnectionEvidence(memberDid, appDid, target.id);
  const permissions = payload?.permissions;
  const consentedPermissions = Array.isArray(permissions) && permissions.every(value => typeof value === 'string')
    ? permissions : [];
  if (connected) return {
    reconnectNeeded: false, consentedPermissions: upstreamConsentPermissions(target),
  };
  if (typeof payload?.connectionId !== 'string') return { reconnectNeeded: false, consentedPermissions: [] };
  const [row] = await db.select().from(connectors).where(and(
    eq(connectors.id, payload.connectionId), eq(connectors.ownerDid, memberDid), eq(connectors.purpose, 'inference'),
  )).limit(1);
  return {
    reconnectNeeded: !!row && isLiveConnection(row) && row.upstreamBinding !== upstreamBinding(appDid, target),
    consentedPermissions,
  };
}
export function appConnectionTarget(appDid: string, target: AppUpstream, scope = UPSTREAM_READ_SCOPE) {
  const binding = upstreamBinding(appDid, target);
  return { provider: upstreamProvider(target), binding, upstreamId: target.id, scope, permissions: upstreamConsentPermissions(target) };
}
/** Authenticated app DID is supplied by requireAppAuth, never by the request body. */
export async function invokeAppUpstream(caller: ExternalMcpCaller & { scopes?: readonly string[] }, raw: unknown) {
  const call = parseUpstream(upstreamCallInput, raw);
  if (!caller.appDid || !caller.serviceToken || caller.memberDid !== call.memberDid) throw connectionUnavailable();
  const appDid = caller.appDid;
  const release = reserveExternalMcpCall(caller.memberDid, appDid);
  try {
    const target = await resolveAppUpstream(appDid, call.upstreamId);
    const intent = await verifyUpstreamIntent(appDid, call, target.requireIntent);
    const provider = upstreamProvider(target);
    const scope = ['GET', 'HEAD'].includes(call.method) ? UPSTREAM_READ_SCOPE : UPSTREAM_WRITE_SCOPE;
    if (!caller.scopes?.includes(scope)) throw connectionUnavailable();
    const context = await authorizeExternalMcp(
      caller, appConnectionTarget(appDid, target, scope), () => assertDeclaredCall(target, call),
    );
    // Keep admission outside the transport catch: refusal is not an upstream failure.
    try {
      if (intent) await admitUpstreamIntent(intent, context.orgContextDid);
    } catch (error) {
      context.credential = '';
      throw error;
    }
    let result;
    try {
      result = { value: await forwardAppUpstream(target, call, context.credential) };
    } catch {
      result = { error: true as const };
    } finally { context.credential = ''; }
    // Only authorized upstream exchanges are recorded; refusals persist nothing.
    // Metadata only: not path/body/query/header/provider output or raw reason text.
    await db.transaction(tx => auditMemberConnection(tx, caller.memberDid, context.orgContextDid, 'call', {
      appDid, signerDid: intent?.signerDid ?? null,
      upstreamId: call.upstreamId, method: call.method, reason: call.reason ?? null,
      outcome: 'value' in result ? 'returned' : 'upstream-failed',
    }, provider));
    if ('error' in result) throw new ExternalMcpError(502, 'External MCP upstream unavailable');
    return result.value;
  } finally {
    release();
  }
}
