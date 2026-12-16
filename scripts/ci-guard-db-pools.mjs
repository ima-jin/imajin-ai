import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'coverage', '.turbo']);

// Existing one-shot/offline tools and disposable-Postgres tests are not app pools.
// Counts are a ratchet, not a directory exemption: no additional construction
// may be added to one of these files, or to any new script/test.
export const LEGACY_CONSTRUCTIONS = {
  'apps/kernel/src/lib/auth/__tests__/upsert-app-authorization.postgres.test.ts': 2,
  'apps/kernel/src/lib/warp/__tests__/usage-sweep.postgres.test.ts': 2,
  'scripts/migrate.mjs': 1,
  'scripts/fix-placeholder-callback-urls.mjs': 1,
  'scripts/dfos-v1-remint.mjs': 1,
  'scripts/bootstrap-node-identity.ts': 1,
  'scripts/seed.ts': 1,
  'scripts/key-rotation.mjs': 1,
  'scripts/audit-gift-topup-mints.mjs': 1,
  'scripts/reset-db.ts': 1,
  'scripts/seed-migrations.mjs': 1,
  'scripts/seed-articles.mjs': 1,
  'scripts/repro-db-pool-stall.ts': 1,
  'scripts/demo/tripian-shadow-walkthrough.ts': 1,
  'scripts/__tests__/placeholder-callback-urls.test.mjs': 2,
  'scripts/__tests__/key-rotation-cli.test.mjs': 1,
};

export function scanPoolSource(source, file, baseline = LEGACY_CONSTRUCTIONS) {
  if (file.startsWith('packages/db/')) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let calls = 0;
  let runtimeImport = false;
  const bindings = new Set(['postgres']);
  const driverModule = node => node && ts.isStringLiteral(node) && node.text === 'postgres';
  function visit(node) {
    if (ts.isImportDeclaration(node) && driverModule(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      runtimeImport = true;
      if (node.importClause?.name) bindings.add(node.importClause.name.text);
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && bindings.has(node.expression.text)) calls += 1;
      if (driverModule(node.arguments[0]) && (
        node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && /[Rr]equire$/.test(node.expression.text))
      )) runtimeImport = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  const allowed = baseline[file] ?? 0;
  if (calls > allowed || (runtimeImport && allowed === 0)) {
    return [`${file}: raw Postgres client; use @imajin/db (legacy allowance ${allowed}, found ${calls})`];
  }
  return [];
}

export function scanPoolRepo(root = ROOT) {
  function walk(directory, prefix = '') {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      if (SKIP.has(entry.name)) return [];
      const file = prefix + entry.name;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return walk(path, `${file}/`);
      if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) return [];
      // The guard and its negative fixtures necessarily contain these patterns.
      if (file === 'scripts/ci-guard-db-pools.mjs' || file === 'scripts/__tests__/ci-guard-db-pools.test.mjs') return [];
      return scanPoolSource(readFileSync(path, 'utf8'), file);
    });
  }
  return walk(root);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = scanPoolRepo();
  for (const failure of failures) console.error(failure);
  console.log(failures.length ? 'FAIL: raw Postgres pool construction.' : 'PASS: all application pools use @imajin/db.');
  process.exitCode = failures.length ? 1 : 0;
}
