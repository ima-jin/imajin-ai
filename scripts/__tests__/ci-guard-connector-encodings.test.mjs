import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import YAML from 'yaml';
import {
  scanConnectorSource, scanConnectorRepo, newFindings, validateBaseline, runGuard, formatFinding,
} from '../ci-guard-connector-encodings.mjs';

const FILE = 'apps/new/src/connector.ts';
const GRAMMAR = 'apps/kernel/src/lib/vault/field-grammar.ts';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const GUARD = resolve(ROOT, 'scripts/ci-guard-connector-encodings.mjs');
const SOURCE = 'const field = `anthropic-api-key:${ownerDid}`;';
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'connector-encoding-'));
  roots.push(root);
  for (const dir of ['apps', 'packages', 'scripts']) mkdirSync(join(root, dir));
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(resolve(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

function allowance(source = SOURCE) {
  const [{ line: _line, ...entry }] = scanConnectorSource(source, FILE);
  return { ...entry, count: 1, reason: 'Existing connector writer awaiting the #3319 grammar cutover.' };
}

it.each([
  SOURCE,
  'const vaultField = ownerDid => `discord-bot-token:${ownerDid}`;',
  'function vaultField(ownerDid) { return `nostr-key:${ownerDid}`; }',
  'const field = "openai-billing-api-key:" + ownerDid;',
  'const field = ["anthropic", "-billing-api-key:", ownerDid].join("");',
  'const field = ["discord-bot-token", ownerDid].join(":");',
  'const field = `${provider}-api-key:${ownerDid}`;',
  'const field = `${EXTERNAL_MCP_NAMESPACE}:${id}:${actingAs}`;',
  'function connectionVaultField(prefix, ownerDid, slot) { return `${prefix}:${ownerDid}:${slot}`; }',
  'const PREFIX = "openai-api-key"; const field = `${PREFIX}:${ownerDid}`;',
  'const x = `openai-api-key:${ownerDid}`; sealAndStoreV2(x, input);',
  'const make = did => `openai-api-key:${did}`; sealAndStoreV2(make(actingAs), input);',
  'sealAndStoreV2(("openai-api-key:" + actingAs) as string, input);',
  'const row = { sealedKeyField: `openai-api-key:${actingAs}` };',
])('warns once for executable credential construction: %s', source => {
  expect(scanConnectorSource(source, FILE)).toEqual([expect.objectContaining({
    file: FILE, line: 1, kind: 'hand-built-field', owner: '#3319',
  })]);
});

it('reports the actual path and line without source text or credential values', () => {
  const [finding] = scanConnectorSource(`// comment\n\n${SOURCE}\nsealAndStoreV2(field, request.body);`, FILE);
  expect(finding.line).toBe(3);
  expect(formatFinding(finding)).toContain(`file=${FILE},line=3::`);
  expect(formatFinding(finding)).toContain('namespace=<provider>-api-key; owner=#3319');
  expect(formatFinding(finding)).not.toContain('ownerDid');
  expect(formatFinding({ ...finding, file: 'apps/a,\n::error::/connector.ts' })).toContain('%2C%0A%3A%3Aerror%3A%3A');
});

it.each([
  'field === `anthropic-api-key:${ownerDid}`',
  'row.sealedKeyField !== "anthropic-api-key:" + actingAs',
  'field.startsWith("discord-bot-token:")',
  'field.endsWith("nostr-key:")',
  'field.includes("openai-api-key:")',
  'field === connectorField({ provider, holderDid: actingAs })',
  'field === connectorVaultField({ provider, holderDid: actingAs })',
  'row.sealedKeyField === vaultField(actingAs)',
  'row.sealedKeyField === connectionVaultField(prefix, ownerDid, slot)',
])('warns on a field-spelling/provenance check, even with a central builder: %s', expression => {
  expect(scanConnectorSource(`const accepted = ${expression};`, FILE)).toEqual([
    expect.objectContaining({ kind: 'provenance-by-field', owner: '#3319' }),
  ]);
});

it.each([
  '// const field = `anthropic-api-key:${ownerDid}`;',
  '/* field === "anthropic-api-key:did:example"; */',
  'log.info(`anthropic-api-key:${ownerDid}`);',
  'console.warn({ field: `anthropic-api-key:${ownerDid}` }, "text");',
  'const logPrefix = `discord-bot-token:${ownerDid}`;',
  'const modelId = `anthropic-api-key:${ownerDid}`;',
  'const displayId = `discord-bot-token:${ownerDid}`;',
  'const row = { displayName: `nostr-key:${ownerDid}`, label: `openai-api-key:${ownerDid}` };',
  'const model = "claude-sonnet-4-6"; const display = `conn_${id}`;',
  'rateLimit(`oauth-token:ip:${ip}`, 60);',
  'Buffer.from(`x-access-token:${token}`).toString("base64");',
  'JSON.stringify(["github-agent-token:v1", audienceDid]);',
  'const field = `${MINTED_KEY_NAMESPACE}:${did}`;',
  'const field = `vault-minted-key:${did}`;',
  'const field = `agent-key:${did}`;',
  'type Example = { field: "openai-api-key:example" };',
  'const accepted = row.ownerDid === actingAs && row.loadedByDid === actorDid;',
  'const missing = stringField(body, "clientSecret") !== null;',
  'const allowed = brokerFieldsForPurpose(purpose).includes(field);',
  'const field = connectorField({ provider, holderDid: actingAs, slot }); sealAndStoreV2(field, input);',
  'const field = connectionVaultField("openai-api-key", ownerDid, slot);',
])('does not warn on non-construction, text or unrelated namespaces: %s', source => {
  expect(scanConnectorSource(source, FILE)).toEqual([]);
});

it('permits construction in the one grammar module, not another file named field-grammar', () => {
  expect(scanConnectorSource(SOURCE, GRAMMAR)).toEqual([]);
  expect(scanConnectorSource(SOURCE, 'apps/new/field-grammar.ts')).toHaveLength(1);
});

it('does not treat other vault namespaces as connector provenance', () => {
  expect(scanConnectorSource('const allowed = importedKeyField(proposalId) !== field;', 'apps/kernel/src/lib/vault/import.ts')).toEqual([]);
  expect(scanConnectorSource('// import { x } from "./connector";\nconst field = `${prefix}:${did}`;', 'apps/a/display.ts')).toEqual([]);
});

it.each(['personal', 'acting-as-org'])('inspects %s paths without treating a spelling as authority', context => {
  const identity = context === 'personal'
    ? 'const identity = { did: "did:imajin:person" };'
    : 'const identity = { did: "did:imajin:person", actingAs: "did:web:org.example" };';
  const source = `${identity}
    const ownerDid = resolveActingDid(identity);
    const field = \`anthropic-api-key:\${ownerDid}\`;
    const allowed = field === \`anthropic-api-key:\${ownerDid}\`;`;
  expect(scanConnectorSource(source, FILE).map(item => item.kind))
    .toEqual(['hand-built-field', 'provenance-by-field']);
  const central = `${identity}
    const ownerDid = resolveActingDid(identity);
    const field = connectorField({ provider: "anthropic", holderDid: ownerDid, slot: "primary" });
    const allowed = row.ownerDid === ownerDid && row.loadedByDid === identity.did;`;
  expect(scanConnectorSource(central, FILE)).toEqual([]);
});

it('keeps a counted, expression-specific baseline stable across trivia but not new drift', () => {
  const baseline = [allowance()];
  expect(newFindings(scanConnectorSource(`// moved\n${SOURCE}`, FILE), baseline)).toEqual([]);
  expect(newFindings(scanConnectorSource('const field = /* trivia */ `anthropic-api-key:${ownerDid}`;', FILE), baseline)).toEqual([]);
  expect(newFindings(scanConnectorSource(`${SOURCE}\n${SOURCE}`, FILE), baseline)).toHaveLength(1);
  expect(newFindings(scanConnectorSource(SOURCE.replace('ownerDid', 'actingAs'), FILE), baseline)).toHaveLength(1);
  expect(newFindings(scanConnectorSource(SOURCE, 'apps/new/another.ts'), baseline)).toHaveLength(1);
  expect(newFindings([], baseline)).toEqual([]);
});

it.each([
  { owner: undefined }, { owner: 'unknown' }, { reason: '' }, { count: 0 },
  { count: 1.5 }, { fingerprint: 'bad' }, { file: '../outside.ts' },
  { kind: 'unknown' }, { namespace: 'unreviewed' },
])('rejects an unowned, unexplained or malformed baseline: %s', patch => {
  expect(() => validateBaseline([{ ...allowance(), ...patch }])).toThrow();
});

it('rejects non-array and duplicate baseline records', () => {
  expect(() => validateBaseline({})).toThrow();
  expect(() => validateBaseline([allowance(), allowance()])).toThrow();
});

it('ships explicit ownership and reasons, not a dynamically regenerated baseline', () => {
  const baseline = JSON.parse(readFileSync(new URL('../connector-encodings-baseline.json', import.meta.url), 'utf8'));
  expect(validateBaseline(baseline).length).toBeGreaterThan(0);
  expect(baseline.every(entry => entry.owner === '#3319')).toBe(true);
  expect(baseline.some(entry => entry.file.endsWith('org-held-connection-policy.ts')
    && entry.kind === 'provenance-by-field')).toBe(true);
});

it('walks executable apps/packages/scripts, excluding migration/read-compat fixtures and generated output', () => {
  const root = fixture(Object.fromEntries([
    FILE, 'packages/a/src/connector.ts', 'scripts/new-connector.mjs',
    'apps/a/__tests__/compat.test.ts', 'apps/a/fixtures/read-compat.ts',
    'apps/a/__fixtures__/legacy.ts', 'scripts/migrations/backfill.mjs',
    'apps/a/compat.fixture.ts', 'apps/a/src/connector.test.ts', 'apps/a/src/types.d.ts',
    'apps/a/node_modules/dependency.ts', 'apps/a/dist/generated.ts',
    'docs/read-compat.ts', GRAMMAR,
  ].map(path => [path, SOURCE])));
  expect(scanConnectorRepo(root).map(item => item.file)).toEqual([
    FILE, 'packages/a/src/connector.ts', 'scripts/new-connector.mjs',
  ]);
});

it.each(['', SOURCE, 'const allowed = field === `anthropic-api-key:${actingAs}`;'])(
  'CLI exits zero with zero or any kind of finding', source => {
    const root = fixture({ [FILE]: source });
    const result = spawnSync(process.execPath, [GUARD, root], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(source ? '1 new finding(s)' : '0 new finding(s)');
    expect(result.stdout.includes('::warning')).toBe(Boolean(source));
  },
);

it('CLI distinguishes a broken tool from findings without leaking exception details', () => {
  const root = fixture({ [FILE]: 'const field = `unterminated' });
  const result = spawnSync(process.execPath, [GUARD, root], { encoding: 'utf8' });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('TOOL_FAILURE');
  expect(result.stderr).not.toContain('unterminated');
});

it.each(['missing', 'malformed', 'invalid-owner'])('reports %s baseline/tool failure distinctly', mode => {
  const root = fixture();
  const path = join(root, 'baseline.json');
  if (mode !== 'missing') writeFileSync(path, mode === 'malformed' ? 'not json' : JSON.stringify([{ ...allowance(), owner: null }]));
  const out = [];
  const errors = [];
  expect(runGuard({ root, baselinePath: path, out: text => out.push(text), error: text => errors.push(text) })).toBe(2);
  expect(out).toEqual([]);
  expect(errors).toEqual([expect.stringContaining('TOOL_FAILURE')]);
});

it('does not echo any source values, execute source, rewrite files or file issues', () => {
  // Public fixture markers, NOT credentials.
  const source = 'const field = "public-marker-api-key:public-holder"; throw new Error("DO_NOT_EXECUTE");';
  const root = fixture({ [FILE]: source });
  const before = readdirSync(root);
  const result = spawnSync(process.execPath, [GUARD, root], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout + result.stderr).not.toMatch(/public-marker|public-holder|DO_NOT_EXECUTE/);
  expect(readFileSync(join(root, FILE), 'utf8')).toBe(source);
  expect(readdirSync(root)).toEqual(before);
});

it('wires a non-blocking advisory step while preserving distinguishable tool failures', () => {
  const workflow = YAML.parse(readFileSync(resolve(ROOT, '.github/workflows/ci.yml'), 'utf8'));
  expect(workflow.jobs['ci-guards'].steps).toContainEqual({
    name: 'Connector credential encodings (advisory)',
    'continue-on-error': true,
    run: 'node scripts/ci-guard-connector-encodings.mjs',
  });
});
