import { buildCatalog, newCatalog, applyMigration, compare, foreignKeys, markdown } from './schema-catalog.mjs';

const SYNONYMS = new Map([
  ['did', 'identity'], ['id', 'identity'], ['owner', 'actor'], ['user', 'actor'],
  ['member', 'actor'], ['metadata', 'data'], ['payload', 'data'], ['settings', 'config'],
]);
const ROUTINE = new Set(['id', 'created_at', 'updated_at', 'deleted_at', 'status', 'name', 'type']);
export function tokens(name) {
  return name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    .map(token => SYNONYMS.get(token) ?? token.replace(/s$/, ''));
}
export function normalizedType(type) {
  return type.toLowerCase().replaceAll(/\s+/g, ' ').trim()
    .replace(/^character varying/, 'varchar').replace(/^timestamp with time zone/, 'timestamptz')
    .replace(/^timestamp without time zone/, 'timestamp').replace(/^int4$/, 'integer').replace(/^int8$/, 'bigint');
}
function similarity(a, b) {
  const left = new Set(tokens(a));
  const right = new Set(tokens(b));
  const common = [...left].filter(token => right.has(token)).length;
  return common / Math.max(left.size, right.size, 1);
}

function tableElements(tableName, table) {
  const result = [];
  result.push({ key: `table:${tableName}`, kind: 'table', table: tableName, name: tableName.split('.').at(-1), migration: table.migration });
  for (const [name, column] of table.columns) {
    result.push({ ...column, key: `column:${tableName}.${name}`, kind: 'column', table: tableName, fk: foreignKeys(table, name).join(';') });
  }
  for (const [name, index] of table.indexes) {
    result.push({ ...index, key: `index:${tableName}.${name}`, kind: 'index', table: tableName, name });
  }
  for (const constraint of table.constraints.values()) {
    if (/^(?:PRIMARY KEY|UNIQUE)\b/i.test(constraint.definition)) {
      result.push({ ...constraint, key: `index:${tableName}.${constraint.name}`, kind: 'index', table: tableName });
    }
  }
  return result;
}

export function elements(catalog, externalSchemas = {}) {
  const result = [];
  for (const [tableName, table] of catalog.tables) {
    if (!externalSchemas[tableName.split('.')[0]]) result.push(...tableElements(tableName, table));
  }
  for (const [name, values] of catalog.enums) {
    if (externalSchemas[name.split('.')[0]]) continue;
    for (const [value, migration] of values) result.push({ key: `enum:${name}.${value}`, kind: 'enum', table: name, name: value, migration });
  }
  return result;
}

function indexSignature(definition) {
  return definition.toLowerCase().replace(/^primary key\s*/, 'unique ')
    .replace(/\busing btree\s*/, '').replaceAll(/\s+/g, ' ').trim();
}

function columnReasons(added, prior) {
  const reasons = [];
  const sameType = normalizedType(added.type) === normalizedType(prior.type);
  if (sameType && added.fk && added.fk === prior.fk) reasons.push('same type and FK target');
  if (sameType && added.table === prior.table) reasons.push('same type in same table');
  return reasons;
}

function reasonsFor(added, prior) {
  const reasons = [];
  const sameTable = added.table === prior.table;
  const names = similarity(added.name, prior.name);
  const tableNames = similarity(added.table.split('.').at(-1), prior.table.split('.').at(-1));
  if (added.kind === prior.kind) {
    const routine = added.kind === 'column' && ROUTINE.has(added.name) && !sameTable;
    if (names >= 0.75 && !routine) reasons.push('similar normalized name');
    if (added.kind === 'column') reasons.push(...columnReasons(added, prior));
    if (added.kind === 'index' && sameTable && indexSignature(added.definition) === indexSignature(prior.definition)) reasons.push('same index definition');
  }
  if (added.kind === 'column' && prior.kind === 'column' && normalizedType(prior.type) === 'jsonb' && (sameTable || tableNames >= 0.5)) {
    reasons.push('JSONB may already hold this field');
  }
  return reasons;
}

function candidateScore(added, prior, reasons) {
  return reasons.reduce((sum, reason) => sum + (reason === 'same index definition' ? 100 : 20), 0)
    + Math.round(similarity(added.name, prior.name) * 20) + (added.table === prior.table ? 10 : 0);
}

/** Candidates are evidence for human review, never declarations of equivalence. */
export function findOverlaps(additions, existing, { internal = false } = {}) {
  const findings = [];
  const seen = new Set();
  for (const added of additions) {
    for (const prior of existing) {
      const pair = [added.key, prior.key].sort(compare).join('|');
      if (added.key === prior.key || internal && seen.has(pair)) continue;
      const reasons = reasonsFor(added, prior);
      if (!reasons.length) continue;
      if (internal) seen.add(pair);
      const score = candidateScore(added, prior, reasons);
      findings.push({ added: added.key, candidate: prior.key, migration: added.migration, score, reasons });
    }
  }
  return findings.sort((a, b) => b.score - a.score || compare(`${a.migration}|${a.added}|${a.candidate}`, `${b.migration}|${b.added}|${b.candidate}`));
}

export function replay(chain, ownership = {}) {
  const catalog = newCatalog();
  const findings = [];
  for (const [index, migration] of chain.entries()) {
    const before = elements(catalog, ownership.externalSchemas);
    applyMigration(catalog, migration);
    const after = elements(catalog, ownership.externalSchemas);
    if (index === 0) {
      // pg_dump orders tables, indexes and FKs separately: compare the complete
      // baseline with itself, not an arbitrary CREATE statement ordering.
      findings.push(...findOverlaps(after, after, { internal: true }));
    } else {
      const keys = new Set(before.map(element => element.key));
      findings.push(...findOverlaps(after.filter(element => !keys.has(element.key)), before));
    }
  }
  return findings.sort((a, b) => b.score - a.score || compare(`${a.migration}|${a.added}|${a.candidate}`, `${b.migration}|${b.added}|${b.candidate}`));
}

/** PR additions compare against the merge-base schema, including modified SQL. */
export function compareChains(base, head, ownership = {}) {
  const before = elements(buildCatalog(base), ownership.externalSchemas);
  const after = elements(buildCatalog(head), ownership.externalSchemas);
  const keys = new Set(before.map(element => element.key));
  return findOverlaps(after.filter(element => !keys.has(element.key)), before);
}

export function renderFindings(findings, title = 'Schema overlap warnings') {
  const out = [`# ${title}`, '', 'Advisory candidates only; not proven duplicates and never a merge gate.',
    'Review existing tables, columns and `/spec` fields in the PR’s **Schema reuse** section.', '',
    'Ranking: identical index definition (100); each name/type+FK/same-table-type/JSONB signal (20), name similarity (0–20), same table (10).',
    'Routine cross-table id/timestamp/status/name/type matches are suppressed; same-type-only candidates are local to a table.',
    'JSONB suggestions indicate possible storage, not inferred JSON keys. Static literal DDL only; dynamic SQL is not executed.', '',
    `${findings.length} candidate pair(s).`, ''];
  if (!findings.length) return `${out.join('\n')}No overlap candidates.\n`;
  out.push('| Rank | Score | Migration | Addition | Existing candidate | Signals |', '| --- | --- | --- | --- | --- | --- |');
  findings.forEach((finding, index) => {
    out.push(`| ${index + 1} | ${finding.score} | ${markdown(finding.migration)} | ${markdown(finding.added)} | ${markdown(finding.candidate)} | ${finding.reasons.join('; ')} |`);
  });
  return `${out.join('\n')}\n`;
}
