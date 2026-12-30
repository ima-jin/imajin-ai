import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { scanKernelRoutes } from '../../cloudflare/classification-source';

const kernel = resolve(__dirname, '../../../..');
const route = join(kernel, 'app/reach/[handle]/mcp/route.ts');

// Match the classifier's local/workspace resolution, counting the complete
// closure rather than stopping when its production inspection bound is hit.
function sourceImport(specifier: string, filename: string): string | undefined {
  let base: string;
  if (specifier.startsWith('.')) base = resolve(dirname(filename), specifier);
  else if (specifier.startsWith('@/')) base = join(kernel, specifier.slice(2));
  else if (specifier.startsWith('@imajin/')) {
    const [pkg, ...parts] = specifier.slice('@imajin/'.length).split('/');
    base = join(kernel, '../../packages', pkg, 'src', parts.join('/') || 'index');
  } else return undefined;
  return [base, base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'),
    `${base}.ts`, `${base}.tsx`, `${base}.js`,
    join(base, 'index.ts'), join(base, 'index.tsx'), join(base, 'index.js')]
    .find(path => existsSync(path) && statSync(path).isFile());
}

function dependencies(filename: string, seen = new Set<string>()): Set<string> {
  if (seen.has(filename)) return seen;
  seen.add(filename);
  if (/\.(?:css|json|svg|png|jpe?g|webp|gif|ico|woff2?)$/.test(filename)) return seen;
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) specifier = node.moduleSpecifier;
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) specifier = node.moduleSpecifier;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0];
    if (specifier && ts.isStringLiteral(specifier)) {
      const imported = sourceImport(specifier.text, filename);
      if (imported) dependencies(imported, seen);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return seen;
}

describe('reach MCP import boundary', () => {
  it('keeps at least 200 files of inspection headroom and excludes the owner registry', () => {
    const graph = dependencies(route);
    expect(graph.size).toBeLessThanOrEqual(400);
    expect(graph.has(join(kernel, 'src/lib/mcp/tools/index.ts'))).toBe(false);
    expect(graph.has(join(kernel, 'src/lib/mcp/server.ts'))).toBe(false);
  });

  it('keeps all four HTTP exports statically classified without overrides', () => {
    const routes = scanKernelRoutes(kernel).filter(entry => entry.path === '/reach/{handle}/mcp');
    expect(routes.map(entry => entry.method)).toEqual(['DELETE', 'GET', 'OPTIONS', 'POST']);
    for (const entry of routes) {
      expect(entry.class).toBe('proxy-unsafe');
      expect(entry.overrideAllowed).toBeUndefined();
      expect(entry.reason).not.toContain('inspection bound');
    }
  }, 120_000);
});
