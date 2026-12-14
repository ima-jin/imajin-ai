import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';
import {
  assertNoTemplateTokens, assertWorkspacePath, PRINCIPAL_SECTION, STAFF_WORKSPACE_FILES,
  WORKSPACE_MANIFEST, parseWorkspaceManifest, type RenderedTree, type WorkspaceManifest,
} from '@imajin/claw-envelope';

const COMPLETED = '.imajin-first-run-complete';

export function isWorkspaceFile(path: string, manifest?: WorkspaceManifest): boolean {
  const name = path.slice('openclaw/'.length);
  if (manifest && path.startsWith('openclaw/')) {
    if (name === WORKSPACE_MANIFEST || name === 'WORKSPACE-RECEIPT.json') return true;
    // Runtime config is deliberately excluded, even with a manifest.
    if (['openclaw.json', 'SETUP.md', 'control-proxy.json', 'Caddyfile'].includes(name)) return false;
    assertWorkspacePath(name);
    return true;
  }
  return path.startsWith('openclaw/') && ((STAFF_WORKSPACE_FILES as readonly string[]).includes(name)
    || name === WORKSPACE_MANIFEST || name === 'WORKSPACE-RECEIPT.json' || name.startsWith('memory/'));
}

export function workspaceManifest(tree: RenderedTree): WorkspaceManifest | undefined {
  const files = tree.files.filter(file => file.relativePath === `openclaw/${WORKSPACE_MANIFEST}`);
  if (files.length > 1) throw new Error('Duplicate workspace manifest');
  return files.length ? parseWorkspaceManifest(files[0].content) : undefined;
}

/** Reject symlinks rather than following staff-controlled files outside the workspace. */
function assertRegularPath(path: string): void {
  const root = parse(path).root;
  let current = root;
  for (const part of path.slice(root.length).split(sep)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error('Workspace apply refuses symbolic links');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function mergeUser(existing: string, incoming: string): string {
  const generated = incoming.indexOf(PRINCIPAL_SECTION);
  if (generated < 0) throw new Error('Rendered USER.md has no generated principal section');
  const previous = existing.indexOf(PRINCIPAL_SECTION);
  const human = previous < 0 ? existing : existing.slice(0, previous);
  return human + incoming.slice(generated);
}

function legacyContent(root: string, name: string, path: string, incoming: string): string | undefined {
  const continuity = name === 'MEMORY.md' || name.startsWith('memory/');
  const continuityRoot = name.startsWith('memory/') ? join(root, 'memory') : path;
  if (continuity && existsSync(continuityRoot)) return undefined;
  return name === 'USER.md' && existsSync(path)
    ? mergeUser(readFileSync(path, 'utf8'), incoming) : incoming;
}

function preserveStaffFile(root: string, name: string, path: string, ownership: ReadonlyMap<string, string>): boolean {
  if (name === WORKSPACE_MANIFEST || name === 'WORKSPACE-RECEIPT.json' || ownership.get(name) === 'template') return false;
  // Unlisted workspace content is staff-owned too, including renderer seed stubs.
  return existsSync(path) || (name.startsWith('memory/') && existsSync(join(root, 'memory')));
}

/**
 * Apply only workspace content, never runtime config. Call with the runtime
 * stopped to avoid concurrent agent writes. All inputs are checked before
 * writes; explicit ownership wins, with legacy continuity/USER handling only
 * for bundles without a manifest.
 */
function workspaceWrites(root: string, tree: RenderedTree, completed: boolean) {
  const manifest = workspaceManifest(tree);
  const ownership = new Map(manifest?.files.map(file => [file.path, file.ownership]));
  const files = tree.files.filter(file => isWorkspaceFile(file.relativePath, manifest));
  const pending: { path: string; content: string }[] = [];
  for (const file of files) {
    const name = file.relativePath.slice('openclaw/'.length);
    if (name.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\\'))) {
      throw new Error('Invalid workspace file path');
    }
    const path = join(root, name);
    assertRegularPath(path);
    assertNoTemplateTokens(file.content);
    if (name === 'BOOTSTRAP.md' && completed) continue;
    if (manifest && preserveStaffFile(root, name, path, ownership)) continue;
    const content = manifest ? file.content : legacyContent(root, name, path, file.content);
    if (content !== undefined) pending.push({ path, content });
  }
  return pending;
}

export function applyWorkspace(
  directory: string,
  tree: RenderedTree,
  options: { dryRun?: boolean; firstRunAnswered?: boolean } = {},
): string[] {
  if (tree.harness !== 'openclaw') throw new Error('Workspace apply requires OpenClaw');
  const root = resolve(directory);
  const manifest = workspaceManifest(tree);
  const ownsBootstrap = !manifest || manifest.files.some(file => file.path === 'BOOTSTRAP.md' && file.ownership === 'template');
  assertRegularPath(root);
  const marker = join(root, COMPLETED);
  const bootstrap = join(root, 'BOOTSTRAP.md');
  assertRegularPath(marker);
  assertRegularPath(bootstrap);
  const completed = options.firstRunAnswered || existsSync(marker)
    // The agent's first-run flow may remove BOOTSTRAP itself; never resurrect it.
    || (existsSync(join(root, 'IDENTITY.md')) && !existsSync(bootstrap));
  const pending = workspaceWrites(root, tree, completed);
  if (completed && !existsSync(marker)) pending.push({ path: marker, content: 'First run answered.\n' });
  if (!options.dryRun) {
    for (const file of pending) {
      mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
      writeFileSync(file.path, file.content, { encoding: 'utf8', mode: 0o600 });
    }
    if (completed && ownsBootstrap && existsSync(bootstrap)) unlinkSync(bootstrap);
  }
  return pending.map(file => file.path);
}
