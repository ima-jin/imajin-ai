import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { assertNoTemplateTokens, PRINCIPAL_SECTION, STAFF_WORKSPACE_FILES, type RenderedTree } from '@imajin/claw-envelope';

const COMPLETED = '.imajin-first-run-complete';

export function isWorkspaceFile(path: string): boolean {
  const name = path.slice('openclaw/'.length);
  return path.startsWith('openclaw/') && ((STAFF_WORKSPACE_FILES as readonly string[]).includes(name)
    || name === 'WORKSPACE-RECEIPT.json' || name.startsWith('memory/'));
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

/**
 * Apply only workspace content, never runtime config. Call with the runtime
 * stopped to avoid concurrent agent writes. All inputs are checked before
 * writes; continuity is create-only and USER's human prefix is byte-preserved.
 */
function workspaceWrites(root: string, tree: RenderedTree, completed: boolean) {
  const files = tree.files.filter(file => isWorkspaceFile(file.relativePath));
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
    const continuity = name === 'MEMORY.md' || name.startsWith('memory/');
    const continuityRoot = name.startsWith('memory/') ? join(root, 'memory') : path;
    if (continuity && existsSync(continuityRoot)) continue;
    const content = name === 'USER.md' && existsSync(path)
      ? mergeUser(readFileSync(path, 'utf8'), file.content) : file.content;
    pending.push({ path, content });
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
    if (completed && existsSync(bootstrap)) unlinkSync(bootstrap);
  }
  return pending.map(file => file.path);
}
