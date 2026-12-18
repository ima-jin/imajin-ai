/** Only allow a provider handle into the non-secret display projection. */
export function githubAccountLogin(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(value) ? value : null;
}

/** Runs only when storing OAuth tokens, never from a browser or status/page read. */
export async function readGithubAccountLogin(tokens: { accessToken: string }): Promise<string | null> {
  const response = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/vnd.github+json',
      'User-Agent': 'imajin-github-connector', 'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return null;
  const data = await response.json();
  return githubAccountLogin(data?.login);
}
