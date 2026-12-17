import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listMigrationFiles, parseSchemaStatements, inferOwnerForSchema } from './migration-ownership-parser.mjs';

export const compare = (a, b) => a < b ? -1 : Number(a > b);
export const markdown = (value) => String(value ?? '').replaceAll('|', String.raw`\|`).replaceAll(/\s+/g, ' ').trim();

/** Same active root chain as migrate.mjs: manifest baseline, then successors. */
export function readChain(root, read = (path) => readFileSync(join(root, path), 'utf8'), files = null) {
  const manifest = JSON.parse(read('migrations/kernel-baseline.json'));
  const names = files ?? listMigrationFiles(join(root, 'migrations'));
  return [manifest.filename, ...names.filter(name => name !== manifest.filename).sort(compare)]
    .map(filename => ({ filename, sql: read(`migrations/${filename}`) }));
}

export function ownershipAt(root) {
  const path = join(root, 'migrations/ownership.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

export function newCatalog() {
  return { tables: new Map(), enums: new Map() };
}

function addDefinitions(table, op, migration) {
  for (const column of op.columns ?? []) {
    if (!table.columns.has(column.name)) table.columns.set(column.name, { ...column, migration, purpose: '' });
  }
  for (const constraint of op.constraints ?? []) {
    table.constraints.set(constraint.name, { ...constraint, migration });
    if (/^PRIMARY KEY/i.test(constraint.definition)) {
      for (const name of constraint.columns) {
        const column = table.columns.get(name);
        if (column) column.nullable = false;
      }
    }
  }
}

function changeColumn(table, op) {
  const column = table.columns.get(op.name);
  if (!column) return;
  if (op.action === 'alterColumn') {
    if (op.type !== undefined) column.type = op.type;
    if (op.nullable !== undefined) column.nullable = op.nullable;
  }
  if (op.action === 'renameColumn') {
    table.columns.delete(op.name);
    table.columns.set(op.to, { ...column, name: op.to });
    for (const constraint of table.constraints.values()) {
      constraint.columns = constraint.columns.map(name => name === op.name ? op.to : name);
    }
  }
  if (op.action === 'dropColumn') table.columns.delete(op.name);
}

function applyComment(catalog, op) {
  if (op.kind === 'table') {
    const table = catalog.tables.get(op.name.includes('.') ? op.name : `public.${op.name}`);
    if (table) table.purpose = op.purpose;
    return;
  }
  const parts = op.name.split('.');
  const name = parts.pop();
  const key = parts.length === 1 ? `public.${parts[0]}` : parts.join('.');
  const column = catalog.tables.get(key)?.columns.get(name);
  if (column) column.purpose = op.purpose;
}

function applyEnum(catalog, op, migration) {
  const values = catalog.enums.get(op.name) ?? new Map();
  for (const value of op.values) if (!values.has(value)) values.set(value, migration);
  catalog.enums.set(op.name, values);
}

function dropIndex(catalog, op) {
  for (const [key, table] of catalog.tables) {
    if (key.split('.')[0] === op.name.split('.')[0]) table.indexes.delete(op.name.split('.').at(-1));
  }
}

export function applyOperation(catalog, op, migration) {
  if (op.action === 'comment') return applyComment(catalog, op);
  if (op.action === 'enum') return applyEnum(catalog, op, migration);
  if (op.action === 'dropIndex') return dropIndex(catalog, op);
  if (op.action === 'dropTable') return catalog.tables.delete(op.table);
  if (op.action === 'createTable' && !catalog.tables.has(op.table)) {
    catalog.tables.set(op.table, { columns: new Map(), constraints: new Map(), indexes: new Map(), purpose: '', migration });
  }
  const table = catalog.tables.get(op.table);
  if (!table) return;
  if (op.action === 'renameTable') {
    catalog.tables.delete(op.table);
    catalog.tables.set(op.to, table);
  }
  if (op.action === 'createTable' || op.action === 'add') addDefinitions(table, op, migration);
  if (op.action === 'dropConstraint') table.constraints.delete(op.name);
  if (op.action === 'index') table.indexes.set(op.name.split('.').at(-1), { ...op, migration });
  changeColumn(table, op);
}

export function applyMigration(catalog, migration) {
  for (const op of parseSchemaStatements(migration.sql)) applyOperation(catalog, op, migration.filename);
  return catalog;
}

export function buildCatalog(chain) {
  const catalog = newCatalog();
  for (const migration of chain) applyMigration(catalog, migration);
  return catalog;
}

export function foreignKeys(table, name) {
  return [...table.constraints.values()].filter(c => c.target && c.columns.includes(name)).map(c => c.target).sort(compare);
}

function renderTable(key, table, entry) {
  const out = [`### ${key}`, '', markdown(table.purpose || entry.notes || '—'), ''];
  if (table.purpose && entry.notes) out.push(`Ownership notes: ${markdown(entry.notes)}`, '');
  out.push('| Column | Type | Nullable | Foreign key | Purpose |', '| --- | --- | --- | --- | --- |');
  for (const [name, col] of table.columns) {
    out.push(`| ${name} | ${markdown(col.type)} | ${col.nullable ? 'yes' : 'no'} | ${markdown(foreignKeys(table, name).join('; ') || '—')} | ${markdown(col.purpose || '—')} |`);
  }
  out.push('', 'Indexes and constraints:', '');
  const definitions = [...table.constraints.values(), ...table.indexes.values()];
  for (const item of definitions.sort((a, b) => compare(a.name, b.name))) out.push(`- \`${item.name}\`: ${markdown(item.definition)}`);
  if (!definitions.length) out.push('- —');
  out.push('');
  return out;
}

export function renderSummary(chain, ownership = {}) {
  const catalog = buildCatalog(chain);
  const sources = chain.map(m => `\`${m.filename}\``).join(', ');
  const out = ['# Kernel schema summary', '', 'Generated by `node scripts/generate-schema-summary.mjs --write`. Do not edit.', '',
    'Source: active kernel baseline + successors; archive and external app schemas are excluded.',
    'Purpose: SQL `COMMENT ON`, followed by ownership notes when present. Missing purposes are shown as —.', '',
    `Active chain: ${sources}.`, ''];
  let group;
  for (const [key, table] of [...catalog.tables].sort(([a], [b]) => compare(a, b))) {
    const schema = key.split('.')[0];
    if (ownership.externalSchemas?.[schema]) continue;
    const entry = ownership.tables?.[key] ?? {};
    const nextGroup = `${schema} / ${entry.owner ?? inferOwnerForSchema(schema)}`;
    if (group !== nextGroup) out.push(`## ${nextGroup}`, '');
    group = nextGroup;
    out.push(...renderTable(key, table, entry));
  }
  const enums = [...catalog.enums].filter(([name]) => !ownership.externalSchemas?.[name.split('.')[0]]);
  if (enums.length) out.push('## Enum types', '');
  for (const [name, values] of enums.sort(([a], [b]) => compare(a, b))) {
    out.push(`- \`${name}\`: ${markdown([...values.keys()].join(', '))}`);
  }
  return `${out.join('\n').trimEnd()}\n`;
}
