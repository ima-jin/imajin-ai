import ts from 'typescript';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

function isLegacyQuery(node, names) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)
    || !/^(from|.*Join)$/.test(node.expression.name.text)) return false;
  const table = node.arguments[0];
  if (!table) return false;
  return (ts.isIdentifier(table) && names.has(table.text))
    || (ts.isPropertyAccessExpression(table) && table.name.text === 'channelLinks');
}

function isSqlReader(node, file) {
  const literal = ts.isNoSubstitutionTemplateLiteral(node)
    || ts.isTemplateExpression(node) || ts.isStringLiteral(node);
  return literal && /\b(?:from|join)\s+(?:"?auth"?\s*\.\s*)?"?channel_links"?\b/i.test(node.getText(file));
}

/** Inventory reads, not retained projection/revocation writes. */
export function legacyLinkReaders(source) {
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
  const names = new Set(['channelLinks']);
  const readers = [];
  const owner = node => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) {
        if (parent.name) return parent.name.getText(file);
      }
      if (ts.isVariableDeclaration(parent) && parent.initializer
        && (ts.isArrowFunction(parent.initializer) || ts.isFunctionExpression(parent.initializer))) {
        return parent.name.getText(file);
      }
    }
    return '<module>';
  };
  const visit = node => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'channelLinks') {
      names.add(node.name.text);
    }
    if (isLegacyQuery(node, names)) readers.push(owner(node));
    if (isSqlReader(node, file)) readers.push(`${owner(node)}:sql`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return readers.sort((left, right) => left.localeCompare(right));
}

export function inventoryLegacyLinkReaders(root) {
  const inventory = {};
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (['node_modules', 'dist', '.next', '__tests__', 'tests'].includes(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        const readers = legacyLinkReaders(readFileSync(path, 'utf8'));
        if (readers.length) inventory[relative(root, path).replaceAll('\\', '/')] = readers;
      }
    }
  };
  for (const directory of ['apps', 'packages']) walk(join(root, directory));
  return inventory;
}
