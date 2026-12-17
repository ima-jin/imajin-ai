import { db, attestations } from '@/src/db';
import { prepareMechanicalAttestation } from '@/src/lib/auth/emit-mechanical-attestation';
import { gitAuthority } from './git-authority';
import { proxyGitRepository } from './connector';
import { gitError, gitReadTarget } from './git-http';
import { proxyLayers } from './proxy-layers';

/** No raw errors are returned or logged: vault/network exceptions may contain credentials. */
export async function githubGitRoute(request: Request): Promise<Response> {
  const target = gitReadTarget(request);
  if (target instanceof Response) return target;
  try {
    const write = target.suffix.includes('git-receive-pack');
    const authority = await gitAuthority(request);
    if (typeof authority === 'number') return gitError(authority);
    return await proxyLayers(authority, request, async (serving, attempt, fallback) => {
      const audit = await prepareMechanicalAttestation({
        subjectDid: serving.ownerDid,
        type: write ? 'github.write' : 'github.git.fetch',
        contextId: target.repo,
        contextType: 'github',
        payload: { ...serving, fallback, repo: target.repo, operation: target.suffix, phase: 'requested' },
      });
      // Existing signed history, not a new log table. Audit failure refuses the fetch.
      await db.insert(attestations).values(audit);
      return proxyGitRepository(serving, attempt, target);
    });
  } catch {
    return gitError(403);
  }
}
