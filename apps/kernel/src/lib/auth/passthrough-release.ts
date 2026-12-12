import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import { requireAppAuth } from '@imajin/auth';
import { db, identities, agentProvisions, attestations } from '@/src/db';
import { tryGetInstallationToken } from '@/src/lib/github/org-provisioning';
import { isLiveAppAuthorization } from './live-app-authorization';
import { instanceBindings } from './instance-bindings';

const API = 'https://api.github.com/repos/ima-jin/imajin-ai';
export const RELEASE_PATH = '/auth/api/agents/passthrough/release';
export const ARTIFACT_ROOT = resolve(process.cwd(), '../../data/infer-passthrough');
const RELEASE_TTL_MS = 5 * 60_000;
interface GitHubList {
  body: Record<string, unknown>[];
  etag: string | null;
}
let githubResponses = new Map<string, GitHubList>();
let cachedRelease: { sha: string; expiresAt: number } | undefined;
let pendingRelease: Promise<string> | undefined;

export async function authorizePassthroughAgent(request: Request) {
  // No cookie, legacy attestation header, service token or host identity fallback.
  if (!request.headers.get('authorization')?.startsWith('Bearer ')) return 401;
  const auth = await requireAppAuth(request, { service: 'auth' });
  if ('error' in auth) return auth.status;
  const { appDid, userDid, attestationId, isServiceToken } = auth.appAuth;
  if (isServiceToken || userDid !== appDid || !attestationId) return 403;
  const [agent] = await db.select({ id: identities.id }).from(identities)
    .where(and(eq(identities.id, auth.appAuth.appDid), eq(identities.subtype, 'agent'))).limit(1);
  if (!agent) return 403;
  // Provisioned agents hold self-issued app.authorized grants. The token subject
  // is the agent, while its recorded delegator is the provision's serving owner.
  const [grant] = await db.select({
    delegatorDid: attestations.delegatorDid,
    revokedAt: attestations.revokedAt, expiresAt: attestations.expiresAt,
  }).from(attestations).where(and(
    eq(attestations.id, attestationId), eq(attestations.issuerDid, appDid),
    eq(attestations.subjectDid, appDid), eq(attestations.type, 'app.authorized'),
  )).limit(1);
  if (!grant?.delegatorDid || !isLiveAppAuthorization(grant)) return 403;
  const [provision] = await db.select({ id: agentProvisions.id }).from(agentProvisions)
    .where(and(eq(agentProvisions.agentDid, agent.id),
      eq(agentProvisions.servingDid, grant.delegatorDid),
      ne(agentProvisions.status, 'revoked'))).limit(1);
  if (provision) return 200;
  const bindings = await instanceBindings({ agentDid: agent.id });
  return bindings.length === 1 && bindings[0].ownerDid === grant.delegatorDid ? 200 : 403;
}

async function githubList(
  path: string, token: string | null, refreshed: Map<string, GitHubList>,
): Promise<Record<string, unknown>[]> {
  const previous = githubResponses.get(path);
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (previous?.etag) headers['If-None-Match'] = previous.etag;
  const response = await fetch(`${API}${path}`, {
    headers,
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 304 && previous) {
    refreshed.set(path, previous);
    return previous.body;
  }
  if (!response.ok) throw new Error('Production deployment lookup unavailable');
  const body: unknown = await response.json();
  if (!Array.isArray(body)) throw new Error('Invalid production deployment response');
  refreshed.set(path, { body, etag: response.headers.get('etag') });
  return body;
}

/** Existing production deployment records are authority; artifact metadata is not. */
export function productionReleaseSha(): Promise<string> {
  if (cachedRelease && Date.now() < cachedRelease.expiresAt) return Promise.resolve(cachedRelease.sha);
  if (pendingRelease) return pendingRelease;
  pendingRelease = refreshProductionRelease().finally(() => { pendingRelease = undefined; });
  return pendingRelease;
}

async function refreshProductionRelease(): Promise<string> {
  // Only an unsealed credential falls back to public reads; vault/mint failures propagate.
  const token = await tryGetInstallationToken();
  const refreshed = new Map<string, GitHubList>();
  const sha = await findProductionRelease(token, refreshed);
  // Retain only this successful traversal. Failed refreshes never extend approval.
  githubResponses = refreshed;
  cachedRelease = { sha, expiresAt: Date.now() + RELEASE_TTL_MS };
  return sha;
}

async function findProductionRelease(token: string | null, refreshed: Map<string, GitHubList>): Promise<string> {
  for (let page = 1; page <= 100; page += 1) {
    const deployments = await githubList(`/deployments?environment=production&per_page=100&page=${page}`, token, refreshed);
    for (const deployment of deployments) {
      if (deployment.environment !== 'production' || !Number.isSafeInteger(deployment.id) ||
          Number(deployment.id) <= 0 || typeof deployment.sha !== 'string' ||
          !/^[a-f0-9]{40}$/.test(deployment.sha)) {
        throw new Error('Invalid production deployment record');
      }
      const statuses = await githubList(`/deployments/${deployment.id}/statuses?per_page=1`, token, refreshed);
      if (statuses[0]?.state === 'success') return deployment.sha;
    }
    if (deployments.length < 100) break;
  }
  throw new Error('No production-approved release');
}

export async function approvedPassthroughRelease() {
  const sha = await productionReleaseSha();
  const artifact = await readFile(resolve(ARTIFACT_ROOT, `${sha}.mjs.gz`));
  const metadata = JSON.parse(await readFile(resolve(ARTIFACT_ROOT, `${sha}.json`), 'utf8'));
  const digest = createHash('sha256').update(artifact).digest('hex');
  if (metadata.sha !== sha || metadata.sha256 !== digest || metadata.bytes !== artifact.length) {
    throw new Error('Production artifact metadata mismatch');
  }
  return {
    release: { sha, sha256: digest, bytes: artifact.length, format: 'mjs.gz',
      artifactPath: `${RELEASE_PATH}/${sha}/artifact` },
    artifact,
  };
}
