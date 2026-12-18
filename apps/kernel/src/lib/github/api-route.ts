import { githubProxyAudit } from './proxy-audit';
import { gitAuthority } from './git-authority';
import { proxyGithubApi } from './connector';
import { gitError } from './git-http';
import { githubApiTarget } from './api-http';
import { proxyLayers } from './proxy-layers';

export async function githubApiRoute(request: Request): Promise<Response> {
  const target = githubApiTarget(request);
  if (target instanceof Response) return target;
  try {
    const authority = await gitAuthority(request);
    if (typeof authority === 'number') return gitError(authority);
    return await proxyLayers(authority, request, (serving, attempt, fallback) => {
      const audit = githubProxyAudit(serving, target,
        ['GET', 'HEAD', 'OPTIONS'].includes(attempt.method) ? 'github.read' : 'github.write', fallback, attempt);
      return audit.result(() => proxyGithubApi(serving, attempt, target, audit.requested));
    });
  } catch {
    return gitError(403);
  }
}
