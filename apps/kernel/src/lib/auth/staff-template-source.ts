import {
  STAFF_WORKSPACE_FILES, validateStaffWorkspaceConfig, WORKSPACE_MANIFEST, parseWorkspaceManifest,
  MAX_MANIFEST_BYTES, MAX_WORKSPACE_BYTES, MAX_WORKSPACE_FILE_BYTES,
  type StaffWorkspaceConfig, type StaffWorkspaceInput,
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

async function readText(ownerDid: string, config: StaffWorkspaceConfig, path: string, read: SourceReader, manifest = false) {
  const response = await read(ownerDid, config, path);
  // Only a missing manifest opts into legacy mode; access/transport failures do not.
  if (manifest && response.status === 404) return undefined;
  if (!response.ok) throw new Error('Pinned staff template unavailable: owner GitHub connector needs repository read access');
  const file = await response.json();
  const limit = manifest ? MAX_MANIFEST_BYTES : MAX_WORKSPACE_FILE_BYTES;
  if (file?.type !== 'file' || file.path !== path || file.encoding !== 'base64' || typeof file.content !== 'string'
    || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > limit
    || file.content.length > 360000) throw new Error('Invalid pinned staff template file');
  const bytes = Buffer.from(file.content, 'base64');
  if (bytes.length !== file.size || bytes.length > limit) throw new Error('Invalid pinned staff template file');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Policy remains Artifact-owned. Resolve the manifest and its files at the same full commit. */
export async function resolveStaffWorkspace(
  ownerDid: string, name: string, raw: unknown, read: SourceReader = readSource,
): Promise<StaffWorkspaceInput> {
  const config = validateStaffWorkspaceConfig(raw);
  const rawManifest = await readText(ownerDid, config, `${config.source.path}/${WORKSPACE_MANIFEST}`, read, true);
  const manifest = rawManifest === undefined ? undefined : parseWorkspaceManifest(rawManifest);
  const entries: [string, string][] = [];
  let bytes = 0;
  // Keep owner OAuth refresh and source checks serial rather than racing token rotation.
  for (const file of manifest ? manifest.files.map(entry => entry.path) : STAFF_WORKSPACE_FILES) {
    const content = (await readText(ownerDid, config, `${config.source.path}/${file}`, read))!;
    bytes += Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WORKSPACE_BYTES) throw new Error('Staff template files are oversized');
    entries.push([file, content]);
  }
  return { ...config, name, templates: Object.fromEntries(entries), ...(manifest ? { manifest } : {}) };
}
