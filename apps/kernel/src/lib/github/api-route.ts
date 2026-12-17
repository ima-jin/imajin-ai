import { db, attestations } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { gitAuthority } from './git-authority';
import { proxyGithubApi } from './connector';
import { gitError } from './git-http';
import { githubApiTarget, type GithubApiTarget } from './api-http';

export async function githubApiRoute(request: Request): Promise<Response> {
  const target = githubApiTarget(request);
  if (target instanceof Response) return target;
  try {
    const authority = await gitAuthority(request);
    if (typeof authority === 'number') return gitError(authority);
    const read = ['GET', 'HEAD', 'OPTIONS'].includes(request.method);
    const record = async (metadata: GithubApiTarget) => {
      const audit = await prepareMechanicalAttestation({
        subjectDid: authority.ownerDid, type: read ? 'github.read' : 'github.write',
        contextId: metadata.repo, contextType: 'github',
        payload: {
          ...authority, repo: metadata.repo, operation: metadata.operation, phase: 'requested',
          ...(metadata.requestHash ? { requestHash: metadata.requestHash } : {}),
        },
      });
      await db.insert(attestations).values(audit);
    };
    // The connector already records all non-read methods (including GraphQL).
    // Record REST reads here too, before transfer, without touching its credential selection.
    if (read) await record(target);
    return await proxyGithubApi(authority, request, target, record);
  } catch {
    return gitError(403);
  }
}
