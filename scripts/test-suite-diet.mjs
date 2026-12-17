import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import ts from 'typescript';
import { resolveGitBinary } from './lib/git-version.mjs';

const protectedPathTerms = [
  'auth', 'permission', 'acting', 'org-', 'membership', 'presence', 'parity',
  'migration', 'schema', 'settle', 'ledger', 'fee', 'money', 'fair', 'vault',
  'security', 'regression', 'secret', 'trust', 'attest', 'identity', 'countersign',
];

function git(root, ...args) {
  return execFileSync(resolveGitBinary(), ['-c', `safe.directory=${root}`, ...args], {
    cwd: root, encoding: 'utf8',
  }).trim();
}

function normalizeSubject(path, value) {
  return value.startsWith('.')
    ? posix.normalize(`${dirname(path)}/${value}`) : value.replace(/^@\//, 'apps/kernel/');
}

function addSubject(state, path, value) {
  if (!/^(?:\.|@\/|@imajin\/)/.test(value)) return;
  const normalized = normalizeSubject(path, value);
  if (!/__(?:tests|mocks)__|\/tests\/|\/support\//.test(normalized)) state.subjects.add(normalized);
}

function readCall(node, ast, path, state) {
  const name = node.expression.getText(ast);
  const first = node.arguments[0];
  const literal = first && ts.isStringLiteral(first) ? first.text : null;
  if ((name === 'import' || name === 'require') && literal) addSubject(state, path, literal);
  if (/^vi\.(?:mock|doMock)$/.test(name) && literal) state.mocked.add(normalizeSubject(path, literal));
  if (/^vi\.(?:fn|mock|doMock|spyOn)$/.test(name)) state.mockCalls = true;
  if (/importActual|requireActual/.test(name)) state.importActual = true;
  if (/^(?:it|test)(?:\.skip|\.only)?$/.test(name) && literal) state.titles.add(literal);
  if (/(?:^|\.)readFile(?:Sync)?$/.test(name)) state.readsSource = true;
  if (/\.toHaveBeenCalled(?:Times|Once)$/.test(name)) state.callCounts = true;
}

// Review queues, never a deletion allowlist. Ambiguous files stay in (d).
export function signals(path, source) {
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const state = { subjects: new Set(), mocked: new Set(), titles: new Set() };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      addSubject(state, path, node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node)) readCall(node, ast, path, state);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return {
    subjects: [...state.subjects].sort((left, right) => left.localeCompare(right, 'en')),
    titles: [...state.titles].sort((left, right) => left.localeCompare(right, 'en')),
    mockOnlyRoute: /\/app\/.*route.*\.test\./.test(path) && Boolean(state.mockCalls) && !state.importActual
      && state.subjects.size > 0 && [...state.subjects].every((subject) => state.mocked.has(subject)),
    implementation: Boolean(state.readsSource || state.callCounts),
    // Deliberately broad: review may retain more, never infer safe deletion.
    protected: protectedPathTerms.some((term) => path.toLowerCase().includes(term))
      || /\b(?:401|403)\b|resolveActingDid|actingAs|PGlite|requireMcpGrant|resolveActiveGrant|insufficient_scope|VaultDelegationError|ATTESTATION_INTERNAL_API_KEY/.test(source)
      || /fail.closed|principal|actAs|credential|production gate|never executes env-file|sealed key/i.test(source),
  };
}

function reviewClass(file, repeated) {
  if (file.signals.protected) return 'd';
  if (file.signals.mockOnlyRoute) return 'a';
  if (repeated.has(file.path)) return 'b';
  return file.signals.implementation ? 'c' : 'd';
}

export function classify(files) {
  const overlaps = new Map();
  for (const file of files) {
    for (const subject of file.signals.subjects) {
      for (const title of file.signals.titles) {
        const key = JSON.stringify([subject, title]);
        overlaps.set(key, [...(overlaps.get(key) ?? []), file.path]);
      }
    }
  }
  const duplicateCandidates = [...overlaps].filter(([, paths]) => paths.length > 1)
    .map(([key, paths]) => ({ subject: JSON.parse(key)[0], title: JSON.parse(key)[1], paths }));
  const repeated = new Set(duplicateCandidates.flatMap((group) => group.paths.slice(1)));
  return {
    duplicateCandidates,
    files: files.map((file) => ({
      ...file,
      class: reviewClass(file, repeated),
    })),
  };
}

export function profile(root, report, reportRoot = root) {
  const paths = git(root, 'ls-files').split('\n');
  const discovered = paths.filter((path) => /\.test\.(?:tsx?|mjs)$/.test(path));
  const measured = new Map(report.testResults.map((result) => [
    relative(reportRoot, result.name).replaceAll('\\', '/'),
    {
      durationMs: Math.max(0, result.endTime - result.startTime),
      status: result.status, tests: result.assertionResults.length,
    },
  ]));
  const classified = classify(discovered.map((path) => ({
    path, ...measured.get(path), measured: measured.has(path),
    signals: signals(path, readFileSync(resolve(root, path), 'utf8')),
  })));
  const areas = {};
  const classes = Object.fromEntries(['a', 'b', 'c', 'd']
    .map((key) => [key, { files: 0, measuredFiles: 0, durationMs: 0 }]));
  for (const file of classified.files) {
    const area = file.path.startsWith('apps/kernel/')
      ? file.path.split('/').slice(0, 4).join('/') : file.path.split('/').slice(0, 2).join('/');
    for (const [map, key] of [[areas, area], [classes, file.class]]) {
      map[key] ??= { files: 0, measuredFiles: 0, durationMs: 0 };
      map[key].files++;
      map[key].measuredFiles += Number(file.measured);
      map[key].durationMs += file.durationMs ?? 0;
    }
  }
  return {
    inventoryHeadSha: git(root, 'rev-parse', 'HEAD'),
    method: 'Vitest JSON endTime-startTime; summed file execution, not wall time, collection or coverage cost. Classes are ordered conservative review queues: protected d > a > b > c > retained d. Same subject/title is only a near-duplicate signal, not proof of interchangeable coverage. Unmeasured files have no duration.',
    totals: {
      trackedFiles: discovered.length, reportedFiles: measured.size,
      tests: report.numTotalTests, passed: report.numPassedTests,
      failed: report.numFailedTests, pending: report.numPendingTests, success: report.success,
    },
    areas, classes,
    slowest50: [...classified.files].filter((file) => file.measured)
      .sort((a, b) => b.durationMs - a.durationMs).slice(0, 50)
      .map(({ path, durationMs, status }) => ({ path, durationMs, status })),
    ...classified,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, json, reportRoot] = process.argv.slice(2);
  if (!root || !json) throw new Error('Usage: node scripts/test-suite-diet.mjs ROOT VITEST_JSON [REPORT_ROOT]');
  process.stdout.write(`${JSON.stringify(profile(resolve(root), JSON.parse(readFileSync(json, 'utf8')), reportRoot), null, 2)}\n`);
}
