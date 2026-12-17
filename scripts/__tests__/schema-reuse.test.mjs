import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { parseSchemaStatements, splitSql, parseStatements, stripSqlComments } from '../lib/migration-ownership-parser.mjs';
import { buildCatalog, renderSummary, readChain, ownershipAt, foreignKeys } from '../lib/schema-catalog.mjs';
import { compareChains, replay, tokens, renderFindings } from '../lib/schema-overlap.mjs';
import { publishOverlapComment } from '../lib/schema-overlap-comment.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const fixtures = join(root, 'scripts/__tests__/fixtures/schema-reuse');
const baseline = { filename: '0001_kernel_baseline.sql', sql: readFileSync(join(fixtures, '0001_kernel_baseline.sql'), 'utf8') };
const fixture = (filename) => ({ filename, sql: readFileSync(join(fixtures, filename), 'utf8') });
const duplicate = fixture('0002_duplicate.sql');
const near = fixture('0003_near_name.sql');
const clean = fixture('0004_clean.sql');
const migration = (sql) => ({ filename: '0005_changes.sql', sql });

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'schema-reuse-'));
  mkdirSync(join(dir, 'migrations/archive'), { recursive: true });
  writeFileSync(join(dir, 'migrations/kernel-baseline.json'), JSON.stringify({ filename: baseline.filename }));
  copyFileSync(join(fixtures, baseline.filename), join(dir, 'migrations', baseline.filename));
  // Archive must not be scanned, even if it contains invalid SQL.
  writeFileSync(join(dir, 'migrations/archive/0000_bad.sql'), 'CREATE TABLE archive.must_not_appear (x text);');
  return dir;
}
function cli(script, dir, args = [], env = {}) {
  return spawnSync(process.execPath, [join(root, 'scripts', script), ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, SCHEMA_REUSE_ROOT: dir, ...env },
  });
}

describe('shared static schema parser', () => {
  it('keeps ownership identity parsing backward compatible', () => {
    expect(parseStatements('CREATE TABLE kernel.test (x text);')[0]).toMatchObject({ kind: 'table', action: 'create', schema: 'kernel', name: 'test' });
  });
  it('handles strings, commas, dollar bodies, comments and quoted names', () => {
    const sql = `CREATE TABLE "kernel"."quoted" ("value" numeric(10,2) DEFAULT 1, note text DEFAULT 'a,b;--');
      CREATE FUNCTION kernel.f() RETURNS void AS $$ BEGIN CREATE TABLE kernel.fake (x text); END $$ LANGUAGE plpgsql;
      -- CREATE TABLE kernel.comment_fake (x text);
      COMMENT ON TABLE kernel.quoted IS 'a; b''s purpose';`;
    expect(splitSql(stripSqlComments(sql))).toHaveLength(3);
    const operations = parseSchemaStatements(sql);
    expect(operations.map(op => op.action)).toEqual(['createTable', 'comment']);
    expect(operations[0].columns.map(c => c.type)).toEqual(['numeric(10,2)', 'text']);
    expect(operations[1].purpose).toBe("a; b's purpose");
  });
  it('extracts guarded literal DDL but not dynamic strings or function bodies', () => {
    const ops = parseSchemaStatements(`DO $guard$ BEGIN
      IF NOT EXISTS (SELECT 1 WHERE 'ALTER TABLE no.fake ADD y int' = '') THEN
        ALTER TABLE kernel.records ADD COLUMN literal text;
      END IF;
      -- CREATE TABLE kernel.comment_fake (x text);
      EXECUTE 'CREATE TABLE kernel.dynamic (x text)';
      END $guard$;`);
    expect(ops).toHaveLength(1);
    expect(ops[0].columns[0].name).toBe('literal');
  });
  it('tracks type/nullability changes, renames, drops, composite FKs and indexes', () => {
    const catalog = buildCatalog([baseline, migration(`
      ALTER TABLE ONLY kernel.records ADD CONSTRAINT pair_fk FOREIGN KEY (id, actor_did) REFERENCES auth.identities(did, did);
      ALTER TABLE kernel.records ALTER COLUMN label TYPE text USING label::text, ALTER COLUMN label SET NOT NULL;
      ALTER TABLE kernel.records RENAME COLUMN label TO title;
      ALTER TABLE kernel.records DROP COLUMN amount;
      DROP INDEX kernel.records_actor;
      ALTER TABLE kernel.records DROP CONSTRAINT records_pkey;
      ALTER TABLE kernel.records RENAME TO documents;
      CREATE TABLE kernel.gone (x text); DROP TABLE kernel.gone;
    `)]);
    const table = catalog.tables.get('kernel.documents');
    expect(table.columns.get('title')).toMatchObject({ type: 'text', nullable: false });
    expect(table.columns.has('amount')).toBe(false);
    expect(table.indexes.size).toBe(0);
    expect(table.constraints.has('records_pkey')).toBe(false);
    expect(foreignKeys(table, 'id')).toEqual(['auth.identities(did, did)']);
    expect(catalog.tables.has('kernel.records')).toBe(false);
    expect(catalog.tables.has('kernel.gone')).toBe(false);
  });
  it('preserves definitions and purposes and joins ownership notes grouped by schema/service', () => {
    const ownership = { tables: { 'kernel.records': { owner: 'kernel', notes: 'Business records.' } } };
    const output = renderSummary([baseline], ownership);
    expect(output).toContain('## kernel / kernel');
    expect(output).toContain('Business records.');
    expect(output).toContain('Registered principals.');
    expect(output).toContain('| actor_did | text | no | auth.identities(did) | Acting principal');
    expect(output).toContain('UNIQUE (actor_did) WHERE actor_did IS NOT NULL');
    expect(output).toContain('PRIMARY KEY (did)');
    expect(output).toContain('numeric(12, 2)');
    expect(output).toContain('kernel.record_state');
    expect(renderSummary([baseline], ownership)).toBe(output);
  });
  it('handles unqualified comments, NULL comments, nullable changes and idempotent additions', () => {
    const chain = [migration(`CREATE TABLE example (id int, title text);
      COMMENT ON TABLE example IS 'Purpose'; COMMENT ON TABLE example IS NULL;
      COMMENT ON COLUMN example.title IS 'Label';
      ALTER TABLE example ALTER COLUMN title SET NOT NULL;
      ALTER TABLE example ALTER COLUMN title DROP NOT NULL;
      ALTER TABLE example ADD COLUMN IF NOT EXISTS id int;`)];
    const table = buildCatalog(chain).tables.get('public.example');
    expect(table.purpose).toBe('');
    expect(table.columns.size).toBe(2);
    expect(table.columns.get('title')).toMatchObject({ purpose: 'Label', nullable: true });
  });
});

describe('schema summary and static CLI contracts', () => {
  it('reads only active root files in baseline/successor order', () => {
    const dir = scratch();
    for (const m of [clean, duplicate]) writeFileSync(join(dir, 'migrations', m.filename), m.sql);
    expect(readChain(dir).map(m => m.filename)).toEqual([baseline.filename, duplicate.filename, clean.filename]);
    expect(ownershipAt(dir)).toEqual({});
    expect(renderSummary(readChain(dir))).not.toContain('archive.must_not_appear');
  });
  it('fails only for real generated drift, including a missing summary, and repairs deterministically', () => {
    const dir = scratch();
    expect(cli('generate-schema-summary.mjs', dir, ['--check']).status).toBe(1);
    expect(cli('generate-schema-summary.mjs', dir, ['--write']).status).toBe(0);
    expect(cli('generate-schema-summary.mjs', dir, ['--check']).status).toBe(0);
    const output = join(dir, 'docs/db/schema-summary.md');
    const first = readFileSync(output, 'utf8');
    expect(cli('generate-schema-summary.mjs', dir).stdout).toBe(first);
    writeFileSync(output, `${first}stale\n`);
    expect(cli('generate-schema-summary.mjs', dir, ['--check']).status).toBe(1);
    cli('generate-schema-summary.mjs', dir, ['--write']);
    expect(readFileSync(output, 'utf8')).toBe(first);
  });
  it('committed summary is exactly reproducible from the real chain', () => {
    expect(readFileSync(join(root, 'docs/db/schema-summary.md'), 'utf8')).toBe(renderSummary(readChain(root), ownershipAt(root)));
  });
});

describe('advisory overlap and replay', () => {
  it('warns for a duplicate, matching type and FK, synonyms, JSONB and copied index', () => {
    expect(tokens('owner_did')).toEqual(tokens('actor_id'));
    const found = compareChains([baseline], [baseline, duplicate]);
    expect(found.find(f => f.added.endsWith('.owner_id') && f.candidate.endsWith('.actor_did'))?.reasons).toContain('same type and FK target');
    expect(found.some(f => f.reasons.includes('JSONB may already hold this field'))).toBe(true);
    expect(found.some(f => f.reasons.includes('same index definition'))).toBe(true);
  });
  it('warns but does not reject an intentional near-name false positive', () => {
    const found = compareChains([baseline], [baseline, near]);
    expect(found.some(f => f.added === 'table:audit.records' && f.candidate === 'table:kernel.record')).toBe(true);
    expect(found.some(f => f.reasons.includes('similar normalized name'))).toBe(true);
  });
  it('is silent for an unrelated clean addition', () => {
    expect(compareChains([baseline], [baseline, clean])).toEqual([]);
  });
  it('checks the full baseline internally and successors only against preceding schema', () => {
    const chain = [
      migration('CREATE TABLE k.a (owner_id text, actor_did text);'),
      { filename: '0006_next.sql', sql: 'ALTER TABLE k.a ADD added text;' },
      { filename: '0007_future.sql', sql: 'ALTER TABLE k.a ADD future text;' },
    ];
    const findings = replay(chain);
    expect(findings.some(f => f.migration === '0005_changes.sql' && [f.added, f.candidate].some(key => key.endsWith('actor_did')) && [f.added, f.candidate].some(key => key.endsWith('owner_id')))).toBe(true);
    expect(findings.filter(f => f.migration === '0006_next.sql').every(f => !f.candidate.endsWith('future'))).toBe(true);
    expect(findings.some(f => f.migration === '0007_future.sql' && f.candidate.endsWith('added'))).toBe(true);
    expect(renderFindings(findings)).toBe(renderFindings(replay(chain)));
    expect(findings.every((f, index) => !index || findings[index - 1].score >= f.score)).toBe(true);
  });
  it('never compares a successor addition to its same-migration sibling and ignores removed state', () => {
    const chain = [baseline, migration('ALTER TABLE kernel.records DROP COLUMN actor_did;'), {
      filename: '0006_next.sql', sql: 'ALTER TABLE kernel.records ADD owner_id bytea, ADD actor_id bytea;',
    }];
    expect(replay(chain).filter(f => f.migration === '0006_next.sql').every(f => !f.candidate.endsWith('.actor_did') && !f.candidate.endsWith('.owner_id') && !f.candidate.endsWith('.actor_id'))).toBe(true);
  });
  it('excludes externally owned schemas from both outputs', () => {
    const ownership = { externalSchemas: { kernel: {} } };
    expect(renderSummary([baseline], ownership)).not.toContain('### kernel.records');
    expect(compareChains([baseline], [baseline, duplicate], ownership)).toEqual([]);
  });
  it('CLI reports findings in output and step summary but exits zero, including operational errors', () => {
    const dir = scratch();
    const git = (args) => execFileSync('/usr/bin/git', args, { cwd: dir, stdio: 'pipe' });
    git(['init']);
    git(['add', '.']);
    git(['commit', '-m', 'test: baseline']);
    git(['branch', 'base']);
    writeFileSync(join(dir, 'migrations', duplicate.filename), duplicate.sql);
    const summary = join(dir, 'summary.txt');
    const output = join(dir, 'overlap.md');
    const result = cli('check-schema-overlap.mjs', dir, ['--base', 'base', '--output', output], { GITHUB_STEP_SUMMARY: summary });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('same type and FK target');
    expect(readFileSync(summary, 'utf8')).toBe(readFileSync(output, 'utf8'));
    expect(cli('check-schema-overlap.mjs', dir, ['--base', 'missing']).status).toBe(0);
    const replayResult = cli('check-schema-overlap.mjs', dir, ['--replay']);
    expect(replayResult.status).toBe(0);
    expect(readFileSync(join(dir, 'docs/db/schema-overlap-audit.md'), 'utf8')).toContain('same type and FK target');
  });
  it('CLI clean addition is silent with exit zero', () => {
    const dir = scratch();
    const git = (args) => execFileSync('/usr/bin/git', args, { cwd: dir, stdio: 'pipe' });
    git(['init']); git(['add', '.']); git(['commit', '-m', 'test: baseline']); git(['branch', 'base']);
    writeFileSync(join(dir, 'migrations', clean.filename), clean.sql);
    const result = cli('check-schema-overlap.mjs', dir, ['--base', 'base']);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });
});

describe('additional advisory CLI contracts', () => {
  it('CLI near-name false positive exits zero and produces a warning', () => {
    const dir = scratch();
    const git = (args) => execFileSync('/usr/bin/git', args, { cwd: dir, stdio: 'pipe' });
    git(['init']); git(['add', '.']); git(['commit', '-m', 'test: baseline']); git(['branch', 'base']);
    writeFileSync(join(dir, 'migrations', near.filename), near.sql);
    const result = cli('check-schema-overlap.mjs', dir, ['--base', 'base']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('similar normalized name');
  });
  it('ranks a real equivalent constraint-backed index above weak name hints', () => {
    const findings = compareChains([baseline], [baseline, migration('CREATE UNIQUE INDEX records_pk_copy ON kernel.records USING btree (id);')]);
    expect(findings[0].reasons).toContain('same index definition');
    expect(findings[0].candidate).toBe('index:kernel.records.records_pkey');
  });
});

describe('CI warning publication and review convention', () => {
  const context = { repo: { owner: 'ima-jin', repo: 'imajin-ai' }, issue: { number: 3616 }, runId: 123 };
  function api(comments = []) {
    return { paginate: vi.fn().mockResolvedValue(comments), rest: { issues: {
      listComments: vi.fn(), createComment: vi.fn(), updateComment: vi.fn(),
    } } };
  }
  it('creates then updates only its bot comment, replacing stale warnings with clean output', async () => {
    const github = api([{ id: 1, body: '<!-- schema-overlap-advisory --> human', user: { type: 'User' } }]);
    await publishOverlapComment({ github, context, report: 'Candidate warning' });
    expect(github.rest.issues.createComment).toHaveBeenCalledOnce();
    github.paginate.mockResolvedValue([{ id: 2, body: '<!-- schema-overlap-advisory --> old', user: { type: 'Bot' } }]);
    await publishOverlapComment({ github, context, report: 'No overlap candidates.' });
    expect(github.rest.issues.updateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 2, body: expect.stringContaining('No overlap candidates.') }));
  });
  it('bounds huge comments and links to complete workflow output', async () => {
    const github = api();
    await publishOverlapComment({ github, context, report: 'candidate\n'.repeat(9000) });
    const body = github.rest.issues.createComment.mock.calls[0][0].body;
    expect(body.length).toBeLessThan(65536);
    expect(body).toContain('/actions/runs/123');
  });
  it('keeps overlap job and publication nonblocking, separate from staleness', () => {
    const workflow = readFileSync(join(root, '.github/workflows/check-migrations.yml'), 'utf8');
    const job = workflow.slice(workflow.indexOf('  schema-overlap:'), workflow.indexOf('  app-grant-constraint:'));
    expect(job.match(/continue-on-error: true/g)).toHaveLength(3);
    expect(workflow).toContain('node scripts/generate-schema-summary.mjs --check');
    expect(job).not.toMatch(/needs:|pull_request_target|Schema reuse.*exit/);
    expect(readFileSync(join(root, 'docs/MIGRATIONS.md'), 'utf8')).toContain('Missing section = human-review send-back');
  });
});
