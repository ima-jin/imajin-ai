import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Review queues, never a deletion allowlist. Ambiguous files stay in (d).
export function signals(path, source) {
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const subjects = new Set();
  const mocked = new Set();
  const titles = new Set();
  let mockCalls = false;
  let importActual = false;
  let readsSource = false;
  let callCounts = false;
  const addSubject = (value) => {
    if (!/^(?:\.|@\/|@imajin\/)/.test(value)) return;
    const normalized = value.startsWith('.')
      ? posix.normalize(`${dirname(path)}/${value}`) : value.replace(/^@\//, 'apps/kernel/');
    if (!/__(?:tests|mocks)__|\/tests\/|\/support\//.test(normalized)) subjects.add(normalized);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      addSubject(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText(ast);
      const first = node.arguments[0];
      const literal = first && ts.isStringLiteral(first) ? first.text : null;
      if ((name === 'import' || name === 'require') && literal) addSubject(literal);
      if (/^vi\.(?:mock|doMock)$/.test(name) && literal) mocked.add(literal);
      if (/^vi\.(?:fn|mock|doMock|spyOn)$/.test(name)) mockCalls = true;
      if (/importActual|requireActual/.test(name)) importActual = true;
      if (/^(?:it|test)(?:\.skip|\.only)?$/.test(name) && literal) titles.add(literal);
      if (/(?:^|\.)readFile(?:Sync)?$/.test(name)) readsSource = true;
      if (/\.toHaveBeenCalled(?:Times|Once)$/.test(name)) callCounts = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  const mockSubjects = new Set([...mocked].map((value) => value.startsWith('.')
    ? posix.normalize(`${dirname(path)}/${value}`) : value.replace(/^@\//, 'apps/kernel/')));
  return {
    subjects: [...subjects].sort(), titles: [...titles].sort(),
    mockOnlyRoute: /\/app\/.*route.*\.test\./.test(path) && mockCalls && !importActual
      && subjects.size > 0 && [...subjects].every((subject) => mockSubjects.has(subject)),
    implementation: readsSource || callCounts,
    // Deliberately broad: review may retain more, never infer safe deletion.
    protected: /auth|permission|acting|org-|membership|presence|parity|migration|schema|settle|ledger|fee|money|fair|vault|security|regression/i.test(path)
      || /\b(?:401|403)\b|resolveActingDid|actingAs|PGlite/.test(source),
  };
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
      class: file.signals.protected ? 'd' : file.signals.mockOnlyRoute ? 'a'
        : repeated.has(file.path) ? 'b' : file.signals.implementation ? 'c' : 'd',
    })),
  };
}

export function profile(root, report) {
  const paths = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).trim().split('\n');
  const discovered = paths.filter((path) => /\.test\.(?:tsx?|mjs)$/.test(path));
  const measured = new Map(report.testResults.map((result) => [
    relative(root, result.name).split('\\').join('/'),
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
  const classes = {};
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
    measuredSourceSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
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
  const [root, json] = process.argv.slice(2);
  if (!root || !json) throw new Error('Usage: node spikes/test-suite-diet.mjs ROOT VITEST_JSON');
  process.stdout.write(`${JSON.stringify(profile(resolve(root), JSON.parse(readFileSync(json, 'utf8'))), null, 2)}\n`);
}
