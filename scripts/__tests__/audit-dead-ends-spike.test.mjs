import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = path => readFileSync(join(root, path), 'utf8');
const audit = JSON.parse(read('docs/verification/3345/samples.json'));
const report = read('docs/verification/3345-dead-ends-audit.md');
const detectors = ['unused', 'routes', 'writers', 'encodings', 'retirements', 'bus'];

function checkEvidence(data) {
  expect(Object.keys(data.samples).sort()).toEqual([...detectors].sort());
  const findings = new Set(data.modelReview.filter(s => s.verdict === 'confirmed').map(s => s.finding));
  expect([...findings].sort()).toEqual(['F1', 'F2', 'F3', 'F4']);
  for (const rows of [...Object.values(data.samples), data.modelReview]) {
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(['confirmed', 'false-positive']).toContain(row.verdict);
      expect(row.reason.length).toBeGreaterThan(20);
      if (row.verdict === 'confirmed') {
        expect(findings.has(row.finding)).toBe(true);
        expect(data.issues.some(i => i.finding === row.finding)).toBe(true);
      }
    }
  }
  for (const issue of data.issues) {
    expect(Number.isInteger(issue.parent) && issue.parent > 0).toBe(true);
    expect(issue.parent).not.toBe(issue.number);
  }
  const guards = data.issues.filter(i => i.kind === 'guard');
  expect(guards.map(i => i.detector).sort()).toEqual(['encodings', 'retirements']);
}

function checkMetrics(data) {
  for (const detector of detectors) {
    const rows = data.samples[detector];
    const rejected = rows.filter(r => r.verdict === 'false-positive').length;
    const rate = (100 * rejected / rows.length).toFixed(1);
    const line = report.split('\n').find(text => text.includes(` ${detector}:**`) && text.includes('sample FP rate'));
    expect(line).toContain(`reviewed 6, confirmed ${6 - rejected}, FP ${rejected}`);
    expect(line).toContain(`**${rate}%**`);
    expect(line).toContain(`${data.candidateCounts[detector].toLocaleString('en-US')} `);
  }
}

describe('audit acceptance artifacts', () => {
  it('retains a ranked, reproducible six-case review for every detector', () => {
    checkEvidence(audit);
    checkMetrics(audit);
    expect(audit.baseline).toMatch(/^[a-f0-9]{40}$/);
    expect(report).toContain(audit.baseline);
    for (const detector of detectors) {
      const rows = audit.samples[detector];
      for (const row of rows) {
        const sites = row.candidate.sites ?? [row.candidate];
        expect(sites.length).toBeGreaterThan(0);
        for (const site of sites) {
          expect(site.file).toMatch(/^(apps|packages|scripts|deploy)\//);
          expect(Number.isInteger(site.line) && site.line > 0).toBe(true);
        }
      }
    }
    expect(report).toContain('not a random sample');
    expect(report).toContain('FP / (FP + TN)');
    expect(report).toContain('not independently validated model accuracy');
  });

  it('rejects drift between the reviewed verdicts and the reported detector noise', () => {
    const changed = structuredClone(audit);
    changed.samples.bus[0].verdict = 'confirmed';
    expect(() => checkMetrics(changed)).toThrow();
  });

  it('lists every finding and guard card with its native parent link', () => {
    checkEvidence(audit);
    for (const issue of audit.issues) {
      expect(report).toContain(`https://github.com/ima-jin/imajin-ai/issues/${issue.number}`);
      expect(report).toContain(`https://github.com/ima-jin/imajin-ai/issues/${issue.parent}`);
    }
    expect(report).toContain('scripts/ci-guard-connector-encodings.mjs');
    expect(report).toContain('scripts/ci-guard-retirement-markers.mjs');
  });

  it.each(['missing detector', 'missing parent', 'unfiled finding', 'missing guard'])(
    'rejects incomplete acceptance evidence: %s', mutation => {
      const changed = structuredClone(audit);
      if (mutation === 'missing detector') delete changed.samples.bus;
      if (mutation === 'missing parent') delete changed.issues[0].parent;
      if (mutation === 'unfiled finding') changed.issues = changed.issues.filter(i => i.finding !== 'F1');
      if (mutation === 'missing guard') changed.issues = changed.issues.filter(i => i.kind !== 'guard');
      expect(() => checkEvidence(changed)).toThrow();
    },
  );

  it('explicitly confines the spike to non-product deliverables and no live test', () => {
    expect(report).toContain('deletes/refactors no product code');
    expect(report).toContain('never starts an app');
    expect(report).toContain('scripts/__tests__/audit-dead-ends-spike.test.mjs');
    expect(report).toContain('No browser, app server, database access or live mutation');
    expect(report).toContain('No issues reopened, no external-repo writes');
  });
});

function sweep(files) {
  const input = JSON.stringify({
    baseline: 'fixture',
    files: { 'packages/bus/src/config.ts': "const DEFAULTS = {\n  'fixture.unpublished': []\n};", ...files },
  });
  return JSON.parse(execFileSync(process.execPath, [
    join(root, 'scripts/audit-dead-ends-spike.mjs'), '--fixture',
  ], { encoding: 'utf8', input }));
}

describe('read-only lexical sweep fixtures', () => {
  it('finds one-file exports and dependencies, excluding test-only source files', () => {
    const result = sweep({
      'packages/example/src/alone.ts': 'export const alone = 1;',
      'packages/example/tests/ignore.test.ts': 'export const ignored = 1;',
      'packages/example/package.json': '{"dependencies":{"unused-dependency":"1"}}',
    });
    expect(result.candidates.unused).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'alone', kind: 'export' }),
      expect.objectContaining({ name: 'unused-dependency', kind: 'dependency' }),
      expect.objectContaining({ file: 'packages/example/src/alone.ts', kind: 'file' }),
    ]));
    expect(result.candidates.unused.some(c => c.name === 'ignored')).toBe(false);
  });

  it('normalizes groups and parameters without dropping a nested app segment', () => {
    const result = sweep({
      'apps/kernel/app/(group)/api/app/[id]/route.ts': 'export const GET = () => null;',
      'apps/kernel/app/files/[...slug]/route.ts': 'export const GET = () => null;',
      'apps/kernel/app/docs/[[...parts]]/route.ts': 'export const GET = () => null;',
      'apps/kernel/api-spec/example.yaml': 'paths:\n  /api/app/{id}:\n    get: {}\n  /files/{slug}:\n    get: {}\n  /docs/{parts}:\n    get: {}\n',
    });
    expect(result.candidates.routes).toContainEqual(expect.objectContaining({
      path: '/api/app/[id]', normalized: '/api/app/{id}', kind: 'no-local-caller',
    }));
    expect(result.candidates.routes).toContainEqual(expect.objectContaining({ normalized: '/files/{slug}' }));
    expect(result.candidates.routes).toContainEqual(expect.objectContaining({ normalized: '/docs/{parts}' }));
    expect(result.candidates.routes.some(c => c.kind === 'spec-no-exact-handler')).toBe(false);
  });

  it('distinguishes a referenced route from an unimplemented spec path', () => {
    const result = sweep({
      'apps/kernel/app/api/known/route.ts': 'export const GET = () => null;',
      'apps/kernel/app/page.tsx': "fetch('/api/known');",
      'apps/kernel/api-spec/example.yaml': 'paths:\n  /api/missing:\n    get: {}\n',
    });
    expect(result.candidates.routes).toEqual([
      expect.objectContaining({ path: '/api/missing', kind: 'spec-no-exact-handler' }),
    ]);
  });

  it('groups both column sets and overlapping fields across writer paths', () => {
    const result = sweep({
      'apps/kernel/src/a.ts': "tx.insert(connectors).values({ ownerDid: 'a', sealedKeyField: field });",
      'apps/kernel/src/b.ts': "tx.update(connectors).set({ sealedKeyField: other, status: 'active' });",
    });
    expect(result.candidates.writers).toContainEqual(expect.objectContaining({
      kind: 'column-overlap', key: 'connectors:sealedKeyField',
    }));
    expect(result.candidates.writers.some(c => c.kind === 'column-set')).toBe(false);
  });

  it('preserves intentionally noisy string/marker hits for review without treating SQL multiplication as a comment', () => {
    const result = sweep({
      'apps/kernel/src/a.ts': "const field = `vendor-api-key:${did}`;\n// TODO retire after replacement\n// legacy #123\nconst sql = 'SELECT * FROM legacy.rows';",
    });
    expect(result.candidates.encodings).toContainEqual(expect.objectContaining({ kind: 'field' }));
    expect(result.candidates.retirements).toEqual([
      expect.objectContaining({ line: 2 }),
    ]);
    expect(JSON.stringify(result)).not.toContain('vendor-api-key:');
    expect(JSON.stringify(result)).not.toContain('TODO retire after replacement');
  });

  it('reports both bus set differences, not matched literal publication', () => {
    const result = sweep({
      'packages/bus/src/config.ts': "const DEFAULTS = {\n  'fixture.matched': [],\n  'fixture.unpublished': [],\n};",
      'apps/kernel/src/a.ts': "publish('fixture.matched', {}); publish('fixture.no-default', {});",
    });
    expect(result.candidates.bus).toEqual([
      expect.objectContaining({ event: 'fixture.no-default', kind: 'no-default-chain' }),
      expect.objectContaining({ event: 'fixture.unpublished', kind: 'no-literal-publisher' }),
    ]);
  });
});
