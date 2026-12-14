export const WORKSPACE_MANIFEST = 'WORKSPACE-MANIFEST.json';
export const MAX_WORKSPACE_FILE_BYTES = 262144;
export const MAX_WORKSPACE_BYTES = 4 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 65536;

export interface WorkspaceManifest {
  version: 1;
  files: readonly { path: string; ownership: 'template' | 'staff' }[];
}

// Runtime configuration and generated metadata are not template workspace files.
const RESERVED = new Set([
  WORKSPACE_MANIFEST.toLowerCase(), 'workspace-receipt.json', 'openclaw.json',
  'setup.md', 'control-proxy.json', 'caddyfile', '.imajin-first-run-complete',
]);

export function assertWorkspacePath(path: string): void {
  if (typeof path !== 'string' || path.length > 256
    || !/^[a-zA-Z0-9_./-]+$/.test(path)
    || path.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.'))
    || RESERVED.has(path.split('/')[0].toLowerCase())) {
    throw new Error('Invalid workspace file path');
  }
}

/** Validate at both source and apply boundaries; return only known, non-secret fields. */
export function parseWorkspaceManifest(content: string): WorkspaceManifest {
  if (Buffer.byteLength(content, 'utf8') > MAX_MANIFEST_BYTES) throw new Error('Workspace manifest is oversized');
  const value = JSON.parse(content) as WorkspaceManifest;
  if (!value || value.version !== 1 || !Array.isArray(value.files)
    || value.files.length < 1 || value.files.length > 256) throw new Error('Invalid workspace manifest');
  const paths = new Set<string>();
  const files = value.files.map(entry => {
    if (!entry || (entry.ownership !== 'template' && entry.ownership !== 'staff')) {
      throw new Error('Invalid workspace manifest ownership');
    }
    assertWorkspacePath(entry.path);
    const path = entry.path.toLowerCase();
    if (paths.has(path)) throw new Error('Duplicate workspace manifest path');
    paths.add(path);
    return { path: entry.path, ownership: entry.ownership };
  });
  for (const path of paths) {
    const parts = path.split('/');
    parts.pop();
    while (parts.length) {
      if (paths.has(parts.join('/'))) throw new Error('Conflicting workspace manifest paths');
      parts.pop();
    }
  }
  return { version: 1, files };
}
