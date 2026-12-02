import { createHash } from 'node:crypto';
import type { GithubApiTarget } from './api-http';

const REPOSITORY_QUERY = `query ProxyRepository($id: ID!) {
  node(id: $id) {
    ... on Repository { nameWithOwner }
    ... on PullRequest { repository { nameWithOwner } }
    ... on Issue { repository { nameWithOwner } }
  }
}`;

async function auditBody(request: Request): Promise<string | null> {
  const reader = request.clone().body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > 1024 * 1024) {
      // Do not await tee cancellation: the original request has not been forwarded yet.
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

/** Provenance only: failure to resolve a non-repository operation is recorded as null. */
export async function apiAuditTarget(
  request: Request, target: GithubApiTarget, token: string,
): Promise<GithubApiTarget> {
  if (target.path !== '/graphql') return target;
  try {
    const text = await auditBody(request);
    if (text === null) return target;
    const body = JSON.parse(text);
    const input = body?.variables?.input ?? body?.variables;
    const id = input?.pullRequestId ?? input?.repositoryId ?? input?.issueId ?? input?.subjectId;
    const metadata = { ...target, requestHash: createHash('sha256').update(text).digest('hex') };
    if (typeof id !== 'string') return metadata;
    const response = await fetch('https://api.github.com/graphql', {
      method: 'POST', redirect: 'manual', cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'imajin-github-proxy' },
      body: JSON.stringify({ query: REPOSITORY_QUERY, variables: { id } }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return metadata;
    }
    const node = (await response.json())?.data?.node;
    const repo = node?.nameWithOwner ?? node?.repository?.nameWithOwner;
    return {
      ...metadata,
      repo: typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.includes(token) ? repo : null,
    };
  } catch {
    return target;
  }
}
