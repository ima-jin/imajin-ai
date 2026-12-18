import { githubProxyAudit } from './proxy-audit';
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
      const audit = githubProxyAudit(serving, { repo: target.repo, operation: target.suffix },
        write ? 'github.write' : 'github.git.fetch', fallback, attempt);
      await audit.requested();
      return audit.result(() => proxyGitRepository(serving, attempt, target));
    });
  } catch {
    return gitError(403);
  }
}
