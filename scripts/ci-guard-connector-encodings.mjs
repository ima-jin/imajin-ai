import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GRAMMAR = 'apps/kernel/src/lib/vault/field-grammar.ts';
const BASELINE = new URL('./connector-encodings-baseline.json', import.meta.url);
const SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.turbo',
  '__tests__', '__fixtures__', 'fixtures', 'tests', 'migrations']);
const FIELD = /(?:field|secretPrefix|tokenPrefix|keyPrefix|configPrefix)/i;
const NON_FIELD = /^(?:modelId|modelIdentifier|displayId|displayName|label|logPrefix)$/i;
const LOG_METHODS = new Set(['debug', 'info', 'warn', 'error', 'log', 'trace']);
const VAULT_CALLS = new Set(['sealAndStore', 'sealAndStoreV2', 'sealAndGrantStaticSecret',
  'loadAndUnseal', 'loadAndUnsealByGrantee', 'deleteFromVault', 'vaultFieldStatus',
  'vaultFieldStatusForGrantee', 'revokeStaticSecretGrant']);
const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
const OTHER_VAULT_NAMESPACE = /^(?:agent-key|vault-minted-key|vault-imported-key|vault-group-key|vault-ssh-ca|internal-secret|bank-details|box-tailnet-key):/;

// #3319 inventory: token-paste and billing API keys, Discord bot tokens, Nostr
// keys, OAuth/static-secret prefixes and slots, plus the parallel external-MCP
// representation. These are diagnostic categories, NEVER source-derived names.
// This advisory is not #3319's future hard consistency test or an authority check.
export const NAMESPACES = ['<provider>-api-key', '<provider>-token', '<provider>-key',
  'external-mcp-key', '<connector-prefix>'];

function nameOf(node) {
  if (!node) return '';
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : '';
}

function collectBindings(tree) {
  const constants = new Map();
  const fieldNames = new Set();
  let connectorImport = false;
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text.includes('connector')) connectorImport = true;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      // Only unambiguous module-local literal constants: not a global map of
      // shadowed parameter names, and never an evaluation of request values.
      if (ts.isStringLiteralLike(node.initializer)
        && ts.isSourceFile(node.parent.parent.parent)) constants.set(node.name.text, node.initializer);
    }
    if (ts.isCallExpression(node) && VAULT_CALLS.has(nameOf(node.expression))) {
      const arg = unwrap(node.arguments[0]);
      fieldNames.add(nameOf(ts.isCallExpression(arg ?? {}) ? arg.expression : arg));
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { constants, fieldNames, connectorImport };
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
  return node;
}

// Interpolations are placeholders: no evaluation, credential lookup or secret
// value is needed. Literal fragments support templates, + and array.join(':').
function shape(node, constants = new Map(), seen = new Set()) {
  node = unwrap(node);
  if (!node) return '{}';
  if (ts.isIdentifier(node) && constants.has(node.text) && !seen.has(node.text)) {
    return shape(constants.get(node.text), constants, new Set([...seen, node.text]));
  }
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map(span => shape(span.expression, constants, seen) + span.literal.text).join('');
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return shape(node.left, constants, seen) + shape(node.right, constants, seen);
  }
  if (ts.isCallExpression(node) && nameOf(node.expression) === 'join'
    && ts.isPropertyAccessExpression(node.expression) && ts.isArrayLiteralExpression(node.expression.expression)) {
    return node.expression.expression.elements.map(element => shape(element, constants, seen))
      .join(shape(node.arguments[0], constants, seen));
  }
  if (ts.isIdentifier(node) && node.text === 'EXTERNAL_MCP_NAMESPACE') return 'external-mcp-key';
  return ts.isIdentifier(node) && node.text.endsWith('_NAMESPACE') ? '<other-namespace>' : '{}';
}

function namespaceOf(node, fieldContext, constants, connectorContext = false) {
  const text = shape(node, constants);
  if (OTHER_VAULT_NAMESPACE.test(text)) return null;
  if (/^(?:[\w{}.-]+)-api-key:/.test(text)) return NAMESPACES[0];
  if (/^(?:[\w{}.-]+)-token:/.test(text)) return NAMESPACES[1];
  if (/^(?:[\w{}.-]+)-key:/.test(text)) {
    return text.startsWith('external-mcp-key:') ? NAMESPACES[3] : NAMESPACES[2];
  }
  // Dynamic prefixes (OAuth/static-secret/slots) are relevant only in a field
  // builder/sink, not arbitrary display IDs, model names, locks or log strings.
  if (fieldContext && /^[\w.-]+-(?:oauth|pat|installation|secret|oauth-client):/.test(text)) return NAMESPACES[4];
  return fieldContext && connectorContext && text.startsWith('{}:') ? NAMESPACES[4] : null;
}

function isTextContext(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)
      && LOG_METHODS.has(parent.expression.name.text)) return true;
    if ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent))
      && NON_FIELD.test(nameOf(parent.name))) return true;
    if (ts.isStatement(parent)) break;
  }
  return false;
}

function isFieldContext(node, fieldNames) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (FIELD.test(nameOf(parent.name)) || fieldNames.has(nameOf(parent.name))) return true;
    if (ts.isCallExpression(parent) && VAULT_CALLS.has(nameOf(parent.expression))
      && parent.arguments[0]?.pos <= node.pos && node.end <= parent.arguments[0].end) return true;
    if (ts.isFunctionLike(parent) && parent.body) {
      return FIELD.test(nameOf(parent.name)) || FIELD.test(nameOf(parent.parent?.name))
        || fieldNames.has(nameOf(parent.name)) || fieldNames.has(nameOf(parent.parent?.name));
    }
  }
  return false;
}

function isConstruction(node) {
  return ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)
    || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    || (ts.isCallExpression(node) && nameOf(node.expression) === 'join');
}

function comparisonParts(node) {
  if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) return [node.left, node.right];
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && ['startsWith', 'endsWith', 'includes'].includes(node.expression.name.text)) {
    return [node.expression.expression, ...node.arguments];
  }
  return [];
}

function isFieldReference(node) {
  node = unwrap(node);
  return !ts.isCallExpression(node) && FIELD.test(nameOf(node));
}

function fingerprint(node) {
  // AST printer removes comments/formatting, so moving a line does not create
  // noise. Counted, per-expression fingerprints do NOT exempt a whole file:
  // a copied occurrence or changed construction still warns.
  const text = ts.createPrinter({ removeComments: true }).printNode(ts.EmitHint.Unspecified, node, node.getSourceFile());
  return createHash('sha256').update(text).digest('hex');
}

export function scanConnectorSource(source, file) {
  if (file === GRAMMAR) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  if (tree.parseDiagnostics.length) throw new Error('source syntax failure');
  const { constants, fieldNames, connectorImport } = collectBindings(tree);
  const connectorContext = /connector|connection-slots/.test(file) || connectorImport;
  const candidates = [];
  function add(node, kind, namespace) {
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    candidates.push({ file, line, kind, namespace, fingerprint: fingerprint(node), owner: '#3319' });
  }
  function visit(node) {
    if (isTextContext(node) || ts.isTypeNode(node)) return;
    const parts = comparisonParts(node);
    const namespace = parts.map(part => namespaceOf(part, false, constants)).find(Boolean);
    const builderComparison = connectorContext && ts.isBinaryExpression(node)
      && parts.some(part => ts.isCallExpression(unwrap(part))
        && FIELD.test(nameOf(unwrap(part).expression)));
    if (parts.some(isFieldReference) && (namespace || builderComparison)) {
      add(node, 'provenance-by-field', namespace ?? NAMESPACES[4]);
      return;
    }
    if (isConstruction(node)) {
      const fieldContext = isFieldContext(node, fieldNames);
      const constructionNamespace = namespaceOf(node, fieldContext, constants, connectorContext);
      if (fieldContext && constructionNamespace) {
        add(node, 'hand-built-field', constructionNamespace);
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return candidates;
}

export function validateBaseline(baseline) {
  if (!Array.isArray(baseline)) throw new Error('invalid baseline');
  const keys = new Set();
  for (const entry of baseline) {
    const key = `${entry.file}:${entry.kind}:${entry.fingerprint}`;
    if (typeof entry.file !== 'string' || !/^(apps|packages|scripts)\//.test(entry.file)
      || !/^[a-f0-9]{64}$/.test(entry.fingerprint) || keys.has(key)
      || !['hand-built-field', 'provenance-by-field'].includes(entry.kind)
      || !NAMESPACES.includes(entry.namespace) || !/^#\d+$/.test(entry.owner)
      || typeof entry.reason !== 'string' || !entry.reason.trim()
      || !Number.isSafeInteger(entry.count) || entry.count < 1) throw new Error('invalid baseline entry');
    keys.add(key);
  }
  return baseline;
}

export function newFindings(candidates, baseline) {
  const allowances = new Map(validateBaseline(baseline).map(entry =>
    [`${entry.file}:${entry.kind}:${entry.fingerprint}`, entry.count]));
  return candidates.filter(candidate => {
    const key = `${candidate.file}:${candidate.kind}:${candidate.fingerprint}`;
    const remaining = allowances.get(key) ?? 0;
    if (!remaining) return true;
    allowances.set(key, remaining - 1);
    return false;
  });
}

export function scanConnectorRepo(root = ROOT) {
  function walk(directory, prefix = '') {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      if (SKIP.has(entry.name)) return [];
      const file = prefix + entry.name;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return walk(path, `${file}/`);
      if (file === 'scripts/ci-guard-connector-encodings.mjs') return [];
      if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)
        || /(?:\.d\.ts|[.-](?:test|spec|fixture)\.[cm]?[jt]sx?)$/.test(entry.name)) return [];
      return scanConnectorSource(readFileSync(path, 'utf8'), file);
    });
  }
  // Bounded to executable workspace source/tools, not docs or audit snapshots.
  return ['apps', 'packages', 'scripts'].flatMap(dir => walk(join(root, dir), `${dir}/`));
}

export function formatFinding(finding) {
  const escape = value => value.replaceAll('%', '%25').replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A').replaceAll(',', '%2C').replaceAll(':', '%3A');
  return `::warning file=${escape(finding.file)},line=${finding.line}::Connector encoding: ${finding.kind}; namespace=${finding.namespace}; owner=${finding.owner}. Field spelling is not authority; review registry owner_did/loaded_by_did.`;
}

export function runGuard({ root = ROOT, baselinePath = BASELINE, out = console.log, error = console.error } = {}) {
  try {
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    const candidates = scanConnectorRepo(root);
    const findings = newFindings(candidates, baseline);
    for (const finding of findings) out(formatFinding(finding));
    out(`Connector encoding advisory: ${findings.length} new finding(s); ${candidates.length - findings.length} baseline occurrence(s). Owner #3319; no runtime or authority change.`);
    return 0; // Findings are advisory, including provenance warnings.
  } catch {
    // Do not print exception messages/source snippets, which may contain values.
    error('Connector encoding guard TOOL_FAILURE: scan/baseline unavailable or invalid (exit 2); no clean-scan claim.');
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // An optional root makes CLI exit/redaction behavior testable without git,
  // credentials or production modules. No source is ever executed or rewritten.
  process.exitCode = runGuard({ root: process.argv[2] ? resolve(process.argv[2]) : ROOT });
}
