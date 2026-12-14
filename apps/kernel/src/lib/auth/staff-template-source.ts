import {
  STAFF_WORKSPACE_FILES, validateStaffWorkspaceConfig,
  type StaffTemplateFiles, type StaffWorkspaceConfig, type StaffWorkspaceInput,
} from '@imajin/claw-envelope';
import { resolveCorpusGitHubCredential } from '@/src/lib/github/corpus-credential';
import { fetchGithubApi } from '@/src/lib/github/api-http';

/** Existing OAuth connector gate: owner/slot/grant/disclosure/vault, no node credential fallback. */
async function readSource(ownerDid: string, config: StaffWorkspaceConfig, path: string) {
  const { source } = config;
  const token = await resolveCorpusGitHubCredential(ownerDid, `github:${source.repo}`, source.connectorRef);
  return fetchGithubApi(new Request('https://api.github.com', {
    headers: { Accept: 'application/vnd.github+json' },
  }), {
    path: `/repos/${source.repo}/contents/${path}?ref=${source.commit}`,
    repo: source.repo, operation: 'GET staff template at pinned commit',
  }, token);
}

type SourceReader = (ownerDid: string, config: StaffWorkspaceConfig, path: string) => Promise<Response>;

async function readMarkdown(ownerDid: string, config: StaffWorkspaceConfig, path: string, read: SourceReader) {
  const response = await read(ownerDid, config, path);
  if (!response.ok) throw new Error('Pinned staff template unavailable: owner GitHub connector needs repository read access');
  const file = await response.json();
  if (file?.type !== 'file' || file.path !== path || file.encoding !== 'base64' || typeof file.content !== 'string'
    || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 262144
    || file.content.length > 360000) throw new Error('Invalid pinned staff template file');
  return Buffer.from(file.content, 'base64').toString('utf8');
}

/** Policy remains Artifact-owned. Resolve only the eight workspace files at a full commit. */
export async function resolveStaffWorkspace(
  ownerDid: string, name: string, raw: unknown, read: SourceReader = readSource,
): Promise<StaffWorkspaceInput> {
  const config = validateStaffWorkspaceConfig(raw);
  const entries: [string, string][] = [];
  // Keep owner OAuth refresh and source checks serial rather than racing token rotation.
  await STAFF_WORKSPACE_FILES.reduce(async (previous, file) => {
    await previous;
    entries.push([file, await readMarkdown(ownerDid, config, `${config.source.path}/${file}`, read)]);
  }, Promise.resolve());
  return { ...config, name, templates: Object.fromEntries(entries) as StaffTemplateFiles };
}
