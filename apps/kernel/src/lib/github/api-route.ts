import { db, attestations } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { gitAuthority } from './git-authority';
import { proxyGithubApi } from './connector';
import { gitError } from './git-http';
import { githubApiTarget } from './api-http';

export async function githubApiRoute(request: Request): Promise<Response> {
  const target = githubApiTarget(request);
  if (target instanceof Response) return target;
  try {
    const authority = await gitAuthority(request);
    if (typeof authority === 'number') return gitError(authority);
    return await proxyGithubApi(authority, request, target, async metadata => {
      const audit = await prepareMechanicalAttestation({
        subjectDid: authority.ownerDid, type: 'github.write',
        contextId: metadata.repo, contextType: 'github',
        payload: {
          ...authority, repo: metadata.repo, operation: metadata.operation, phase: 'requested',
          ...(metadata.requestHash ? { requestHash: metadata.requestHash } : {}),
        },
      });
      await db.insert(attestations).values(audit);
    });
  } catch {
    return gitError(403);
  }
}
