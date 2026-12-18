import { and, eq, gt, isNull } from 'drizzle-orm';
import { requireAuth, resolveActingDid } from '@imajin/auth';
import { db, attestations, delegationGrants, identities } from '@/src/db';
import { APP_TOKEN_DEFAULT_AUDIENCE, verifyAppToken, type AppTokenPayload } from '@/src/lib/auth/jwt';
import { introspectGrant } from '@/src/lib/auth/grants';
import { isLiveAppAuthorization } from '@/src/lib/auth/live-app-authorization';
import { mcpOAuthContext } from '@/src/lib/mcp/agent-binding';
import { getMcpResource } from '@/src/lib/mcp/oauth-config';
import { mapWithConcurrency } from '@/src/lib/async/sequential';
import { githubConnectionBinding, isGithubTokenBinding, type GithubTokenBinding, type GithubCredential, type GithubLayer } from './connection-binding';
import { githubAgentLayers } from './agent-layers';

export interface GitAuthority {
  actorDid: string; ownerDid: string; grantId?: string; patLabel?: string;
  credential?: GithubCredential; layer?: GithubLayer; fallback?: GitAuthority;
}
type Caller = { actorDid: string; ownerDid?: string; boundOwner?: string; scopes?: GitCapability[]; githubGrant?: GithubTokenBinding };
export type GitCapability = 'github:read' | 'github:write';
const GITHUB_SCOPES: GitCapability[] = ['github:read', 'github:write'];

async function callingIdentity(request: Request): Promise<Caller | null> {
  const bearer = request.headers.get('authorization');
  if (bearer) return bearerIdentity(request, bearer);
  const auth = await requireAuth(request, { service: 'github', allowMemberActAs: true });
  if ('error' in auth || auth.identity.subtype !== 'human' || auth.identity.actingFor) return null;
  return { actorDid: auth.identity.id, ownerDid: auth.identity.actingAs ?? resolveActingDid(auth.identity) };
}

function chooseLayers(authorized: GitAuthority[], layers: { orgDid: string; employeeDid: string }, pinned: boolean) {
  const employee = authorized.filter(grant => grant.ownerDid === layers.employeeDid && grant.credential !== 'installation');
  const org = authorized.filter(grant => grant.ownerDid === layers.orgDid && grant.credential === 'installation');
  if (employee.length > 1 || org.length > 1) return 409;
  const first = employee[0] && { ...employee[0], layer: 'employee-connection' as const };
  const second = org[0] && { ...org[0], layer: 'org-installation' as const };
  if (first && second && !pinned) return { ...first, fallback: second };
  return first ?? second ?? 403;
}

function ownerPermitted(caller: Caller, ownerDid: string, layers: { orgDid: string; employeeDid: string } | null) {
  if (layers) return [layers.employeeDid, layers.orgDid].includes(ownerDid);
  return !caller.boundOwner || ownerDid === caller.boundOwner;
}

async function liveAuthorization(payload: AppTokenPayload): Promise<GitCapability[]> {
  const [authorization] = await db.select().from(attestations)
    .where(eq(attestations.id, payload.attestationId)).limit(1);
  const scopes = (authorization?.payload as { scopes?: unknown } | undefined)?.scopes;
  const live = !!authorization && isLiveAppAuthorization(authorization)
    && authorization.type === 'app.authorized'
    && authorization.issuerDid === payload.sub && authorization.subjectDid === payload.azp
    && Array.isArray(scopes);
  if (!live) return [];
  const ceiling = new Set(payload.scope.split(/\s+/));
  return GITHUB_SCOPES.filter(scope => ceiling.has(scope) && (scopes as unknown[]).includes(scope));
}

async function bearerIdentity(request: Request, bearer: string): Promise<Caller | null> {
  if (!bearer.startsWith('Bearer ')) return null;
  const payload = await verifyAppToken(bearer.slice(7));
  if (!payload || payload.isServiceToken || !payload.sub || !payload.azp
    || ![APP_TOKEN_DEFAULT_AUDIENCE, getMcpResource()].includes(payload.aud ?? '')) return null;
  const scopes = await liveAuthorization(payload);
  if (scopes.length === 0 || request.headers.has('x-acting-as')) return null;
  if (payload.githubGrant !== undefined && !isGithubTokenBinding(payload.githubGrant)) return null;
  // OAuth binds an agent subject to a client; legacy PoP tokens authenticate azp.
  // In neither case is a human resource-owner sub the caller of this operation.
  const actorDid = payload.actingFor ? payload.sub : payload.azp;
  const [identity] = await db.select().from(identities).where(and(
    eq(identities.id, actorDid), isNull(identities.suspendedAt),
  )).limit(1);
  if (identity?.subtype !== 'agent') return null;
  if (payload.actingFor) await mcpOAuthContext(payload);
  return { actorDid, boundOwner: payload.actingFor, scopes, githubGrant: payload.githubGrant };
}

type BoundGrant = { grantId: string; ownerDid: string; audience: unknown; connectionPins?: Record<string, string> | null };

function matchesMintBinding(row: BoundGrant, binding?: GithubTokenBinding) {
  return !binding || (row.ownerDid === binding.ownerDid && row.grantId === binding.grantId);
}

function conflictingSelection(binding: GithubTokenBinding | undefined, owner: string | null, grant: string | null) {
  if (!binding) return false;
  return (owner && owner !== binding.ownerDid) || (grant && grant !== binding.grantId);
}

function directAuthority(actorDid: string, ownerDid: string, selected: string | null): GitAuthority | number {
  return selected && selected !== ownerDid ? 403 : { actorDid, ownerDid };
}

async function boundAuthority(caller: Caller, row: BoundGrant): Promise<GitAuthority | null> {
  const binding = githubConnectionBinding(row.audience);
  if (!binding) return null;
  if (caller.githubGrant && binding.targetDid !== caller.githubGrant.audienceDid) return null;
  if (row.connectionPins?.github && row.connectionPins.github !== binding.label) return null;
  for (const capability of caller.scopes ?? []) {
    const grant = await introspectGrant({
      agentDid: caller.actorDid, delegatorDid: row.ownerDid, grantId: row.grantId,
      capability, targetDid: binding.targetDid,
    });
    if (grant.authorized) return {
      actorDid: caller.actorDid, ownerDid: row.ownerDid, grantId: row.grantId, patLabel: binding.label,
      ...(binding.credential === 'pat' ? {} : { credential: binding.credential }),
    };
  }
  return null;
}

/** A selector narrows authority; it never creates authority or picks an arbitrary owner. */
export async function gitAuthority(request: Request): Promise<GitAuthority | number> {
  const caller = await callingIdentity(request);
  if (!caller) return 401;
  const selected = request.headers.get('x-acting-for');
  const grantId = request.headers.get('x-imajin-grant-id');
  if (conflictingSelection(caller.githubGrant, selected, grantId)) return 403;
  if (request.headers.has('x-imajin-grant-id') && !grantId?.trim()) return 403;
  if (caller.ownerDid) {
    return directAuthority(caller.actorDid, caller.ownerDid, selected);
  }
  const layers = await githubAgentLayers(caller.actorDid);
  if (layers === false) return 403;
  if (layers && caller.boundOwner && caller.boundOwner !== layers.orgDid) return 403;
  if (caller.boundOwner && selected && selected !== caller.boundOwner
    && selected !== layers?.employeeDid) return 403;
  const rows = await db.select({
    grantId: delegationGrants.id, ownerDid: delegationGrants.delegatorDid, audience: delegationGrants.audience,
    connectionPins: delegationGrants.connectionPins,
  }).from(delegationGrants)
    .where(and(eq(delegationGrants.agentDid, caller.actorDid),
      eq(delegationGrants.status, 'active'), gt(delegationGrants.expiresAt, new Date())));
  const candidates = rows.filter(row => (!selected || row.ownerDid === selected)
    && ownerPermitted(caller, row.ownerDid, layers)
    && matchesMintBinding(row, caller.githubGrant)
    && (!grantId || row.grantId === grantId));
  const grants = await mapWithConcurrency(candidates, 4, row => boundAuthority(caller, row));
  const authorized = grants.filter((grant): grant is GitAuthority => grant !== null);
  if (layers) return chooseLayers(authorized, layers, !!(grantId || selected));
  // App installations are only available to agents with a verified org binding.
  if (authorized.some(grant => grant.credential === 'installation')) return 403;
  if (authorized.length > 1) return 409;
  return authorized[0] ?? 403;
}
