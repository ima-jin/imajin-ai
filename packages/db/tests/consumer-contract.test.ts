import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function runtimeGraph(entry: string, visited = new Set<string>()): Set<string> {
  if (visited.has(entry)) return visited;
  visited.add(entry);
  const text = readFileSync(entry, 'utf8');
  const tree = ts.createSourceFile(entry, text, ts.ScriptTarget.Latest, true);
  for (const node of tree.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    if (ts.isExportDeclaration(node) && node.isTypeOnly) continue;
    if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) continue;
    const specifier = node.moduleSpecifier;
    if (!specifier || !ts.isStringLiteral(specifier)) continue;
    expect(specifier.text.startsWith('.')).toBe(true);
    runtimeGraph(resolve(dirname(entry), `${specifier.text}.ts`), visited);
  }
  return visited;
}

it('exposes a genuinely browser-only entry with no server or driver runtime graph', async () => {
  const graph = runtimeGraph(resolve(root, 'src/browser.ts'));
  expect([...graph].map(file => file.slice(root.length))).toEqual(['/src/browser.ts', '/src/pool.ts']);
  vi.stubEnv('DB_POOL_MAX', 'invalid');
  vi.stubEnv('DATABASE_URL', '');
  try {
    const browser = await import('../src/browser');
    expect(browser.DEFAULT_POOL_MAX).toBe(1);
    expect(browser.poolMax({})).toBe(1);
    expect('getClient' in browser).toBe(false);
    expect('createDb' in browser).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('publishes separate server/client paths and a supported Next 14 peer without a version bump', () => {
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  expect(manifest.exports['./client'].import.default).toBe('./dist/browser.js');
  expect(manifest.exports['./server'].import.default).toBe('./dist/server.js');
  expect(manifest.exports['./client'].require.types).toBe('./dist/browser.d.cts');
  expect(manifest.exports['./server'].require.types).toBe('./dist/server.d.cts');
  expect(manifest.peerDependencies.next).toBe('^14.2.35 || >=15.5.24');
  const server = readFileSync(resolve(root, 'src/server.ts'), 'utf8');
  expect(server).not.toMatch(/from ['"](?:next|\.\/health-route)/);
});

it('runs the strict packed consumer production-build proof in required PR CI', () => {
  const workflow = readFileSync(resolve(root, '../../.github/workflows/ci.yml'), 'utf8');
  expect(workflow).toContain('      - name: Published DB Next 14 consumer contract');
  expect(workflow).toContain('        run: node scripts/verify-db-next14.mjs');
});
