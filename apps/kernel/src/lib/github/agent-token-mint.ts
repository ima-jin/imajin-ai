import { eq } from 'drizzle-orm';
import { db, delegationGrants, identities } from '@/src/db';
import { introspectGrant } from '@/src/lib/auth/grants';
import { isLiveAppAuthorization } from '@/src/lib/auth/live-app-authorization';
import { githubAgentLayers } from './agent-layers';
import { githubConnectionBinding, type GithubTokenBinding } from './connection-binding';

export const isGithubScope = (scope: string) => scope === 'github:read' || scope === 'github:write';

/** Versioned, unambiguous proof binds every selector and the requested scope. */
export function githubMintChallenge(input: {
  appDid: string; selector: string; nonce: string; timestamp: string;
  scope?: string; aud?: string; github: GithubTokenBinding;
}) {
  return JSON.stringify(['github-agent-token:v1', input.appDid, input.selector,
    input.nonce, input.timestamp, input.scope ?? null, input.aud ?? null,
    input.github.grantId, input.github.ownerDid, input.github.audienceDid]);
}

type Authorization = {
  issuerDid: string; subjectDid: string; type: string;
  revokedAt: Date | null; expiresAt?: Date | null; payload: unknown;
};
const denied = (error: string) => ({ error, status: 403 as const });

function consentError(consent: Authorization, appDid: string, requested: string[]) {
  if (consent.issuerDid !== appDid || consent.subjectDid !== appDid) return 'github_consent_owner_mismatch';
  if (consent.revokedAt) return 'github_consent_revoked';
  if (!isLiveAppAuthorization(consent)) return 'github_consent_expired';
  const scopes = (consent.payload as { scopes?: unknown } | null)?.scopes;
  if (!Array.isArray(scopes) || !requested.every(scope => scopes.includes(scope))) return 'github_consent_narrowed';
  return null;
}

function grantError(grant: typeof delegationGrants.$inferSelect | undefined, appDid: string, selection: GithubTokenBinding) {
  // Foreign agent grants are indistinguishable from missing grants.
  if (!grant || grant.agentDid !== appDid) return 'github_grant_missing';
  if (grant.delegatorDid !== selection.ownerDid) return 'github_owner_mismatch';
  if (grant.status === 'revoked' || grant.revokedAt) return 'github_grant_revoked';
  if (grant.status !== 'active' || grant.expiresAt.getTime() <= Date.now()) return 'github_grant_expired';
  const binding = githubConnectionBinding(grant.audience);
  if (!binding || binding.targetDid !== selection.audienceDid) return 'github_audience_mismatch';
  if (grant.connectionPins?.github && grant.connectionPins.github !== binding.label) return 'github_pin_mismatch';
  return null;
}

async function layerError(appDid: string, selection: GithubTokenBinding, scopes: string[]) {
  const binding = githubConnectionBinding({ type: 'dids', values: [selection.audienceDid] })!;
  if (binding.credential === 'installation' && scopes.includes('github:write')) return 'github_installation_read_only';
  const layers = await githubAgentLayers(appDid);
  if (layers === false) return 'github_agent_binding_inactive';
  if (!layers) return binding.credential === 'installation' ? 'github_owner_mismatch' : null;
  const expected = binding.credential === 'installation' ? layers.orgDid : layers.employeeDid;
  return selection.ownerDid === expected ? null : 'github_owner_mismatch';
}

/** No custody reads: the normal live delegation and employee gates remain authoritative. */
export async function githubMintAuthority(input: {
  appDid: string; scopes: string[]; github?: GithubTokenBinding; aud?: string;
  authorization: Authorization; implicit?: boolean;
}) {
  const [agent] = await db.select().from(identities).where(eq(identities.id, input.appDid)).limit(1);
  if (agent?.subtype !== 'agent') {
    return input.github ? denied('github_agent_required') : { expiresIn: 600 };
  }
  if (agent.suspendedAt) return denied('github_agent_inactive');
  if (input.implicit) return { expiresIn: 600, omitGithub: true };
  if (!input.github) return denied('github_selection_required');
  if (input.aud !== undefined) return denied('github_token_audience_mismatch');
  const consent = input.authorization;
  const consentFailure = consentError(consent, input.appDid, input.scopes);
  if (consentFailure) return denied(consentFailure);

  const selection = input.github;
  const [grant] = await db.select().from(delegationGrants)
    .where(eq(delegationGrants.id, selection.grantId)).limit(1);
  const grantFailure = grantError(grant, input.appDid, selection);
  if (grantFailure) return denied(grantFailure);
  const layerFailure = await layerError(input.appDid, selection, input.scopes);
  if (layerFailure) return denied(layerFailure);
  for (const capability of input.scopes) {
    const live = await introspectGrant({
      agentDid: input.appDid, delegatorDid: selection.ownerDid, grantId: selection.grantId,
      capability, targetDid: selection.audienceDid,
    });
    if (!live.authorized) return denied('github_capability_denied');
  }
  const expiresIn = Math.floor(Math.min(600_000, grant.expiresAt.getTime() - Date.now(),
    consent.expiresAt ? consent.expiresAt.getTime() - Date.now() : 600_000) / 1000);
  if (expiresIn <= 0) return denied('github_grant_expired');
  return { expiresIn, githubGrant: selection };
}
