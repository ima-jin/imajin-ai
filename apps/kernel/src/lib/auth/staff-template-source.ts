import {
  STAFF_WORKSPACE_FILES, validateStaffWorkspaceConfig, WORKSPACE_MANIFEST, parseWorkspaceManifest,
  MAX_MANIFEST_BYTES, MAX_WORKSPACE_BYTES, MAX_WORKSPACE_FILE_BYTES,
  type StaffWorkspaceConfig, type StaffWorkspaceInput,
} from '@imajin/claw-envelope';
import { resolveCorpusGitHubCredential } from '@/src/lib/github/corpus-credential';
import { fetchGithubApi } from '@/src/lib/github/api-http';

type SourceReader = (ownerDid: string, config: StaffWorkspaceConfig, path: string) => Promise<Response>;

interface GitTreeEntry { path: string; type: string; mode: string; sha: string }

function assertRegularEntry(entry: GitTreeEntry, file: boolean): void {
  const regular = file ? entry.type === 'blob' && ['100644', '100755'].includes(entry.mode)
    : entry.type === 'tree' && entry.mode === '040000';
  if (!regular || !/^[a-f0-9]{40}$/.test(entry.sha)) throw new Error('Invalid pinned staff template file');
}

/** Per-render immutable metadata cache, never credentials or file contents. */
function sourceReader(): SourceReader {
  const trees = new Map<string, GitTreeEntry[]>();
  return async (ownerDid, config, path) => {
    const { source } = config;
    // Existing owner/slot/grant/disclosure/vault gate, with no node credential fallback.
    const token = await resolveCorpusGitHubCredential(ownerDid, `github:${source.repo}`, source.connectorRef);
    const get = (suffix: string) => fetchGithubApi(new Request('https://api.github.com', {
      headers: { Accept: 'application/vnd.github+json' },
    }), { path: `/repos/${source.repo}/${suffix}`, repo: source.repo, operation: 'GET staff template at pinned commit' }, token);
    let sha = source.commit;
    const parts = path.split('/');
    for (const [index, part] of parts.entries()) {
      let tree = trees.get(sha);
      if (!tree) {
        const response = await get(`git/trees/${sha}`);
        if (!response.ok) throw new Error('Pinned staff template unavailable: owner GitHub connector needs repository read access');
        const data = await response.json();
        if (data.truncated || !Array.isArray(data.tree)) throw new Error('Invalid pinned staff template tree');
        tree = data.tree as GitTreeEntry[];
        trees.set(sha, tree);
      }
      const entry = tree.find(item => item.path === part);
      if (!entry) return new Response(null, { status: 404 });
      assertRegularEntry(entry, index === parts.length - 1);
      sha = entry.sha;
    }
    // Contents alone can follow repository symlinks and report type=file; the tree
    // check above excludes symlinks/gitlinks in every component before this read.
    return get(`contents/${path}?ref=${source.commit}`);
  };
}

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
  ownerDid: string, name: string, raw: unknown, read: SourceReader = sourceReader(),
): Promise<StaffWorkspaceInput> {
  const config = validateStaffWorkspaceConfig(raw);
  const rawManifest = await readText(ownerDid, config, `${config.source.path}/${WORKSPACE_MANIFEST}`, read, true);
  const manifest = rawManifest === undefined ? undefined : parseWorkspaceManifest(rawManifest);
  const entries: [string, string][] = [];
  let bytes = 0;
  const files = manifest ? manifest.files.map(entry => entry.path) : STAFF_WORKSPACE_FILES;
  // Keep owner OAuth refresh and source checks serial rather than racing token rotation.
  await files.reduce(async (previous, file) => {
    await previous;
    const content = (await readText(ownerDid, config, `${config.source.path}/${file}`, read))!;
    bytes += Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WORKSPACE_BYTES) throw new Error('Staff template files are oversized');
    entries.push([file, content]);
  }, Promise.resolve());
  return { ...config, name, templates: Object.fromEntries(entries), ...(manifest ? { manifest } : {}) };
}
