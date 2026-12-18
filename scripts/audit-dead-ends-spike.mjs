// Spike instrumentation, not a CI guard. Run from the repository root.
// Lexical candidates require human review; absence here is never runtime proof.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Test fixtures supply text, never executable modules or a database.
const fixture = process.argv[2] === '--fixture'
  ? JSON.parse(readFileSync(0, 'utf8')) : null;
const git = process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : '/usr/bin/git';
const readSource = file => fixture ? fixture.files[file] : readFileSync(file, 'utf8');
const tracked = fixture ? Object.keys(fixture.files).join('\n')
  : execFileSync(git, ['ls-files', 'apps', 'packages', 'scripts', 'deploy'], {
  encoding: 'utf8',
});
const files = tracked.trim().split('\n').filter(p => ![
  'scripts/audit-dead-ends-spike.mjs',
  'scripts/__tests__/audit-dead-ends-spike.test.mjs',
].includes(p)).sort();
const code = files.filter(p => /\.(?:[cm]?[jt]sx?)$/.test(p)
  && !/(?:__tests__|\/tests\/|\.test\.|\.spec\.|\.d\.ts$|\/dist\/)/.test(p));
const sources = new Map(code.map(p => [p, readSource(p)]));
const candidates = {
  unused: [], routes: [], writers: [], encodings: [], retirements: [], bus: [],
};
const location = (file, source, offset) => ({
  file, line: source.slice(0, offset).split('\n').length,
});
const add = (kind, value) => candidates[kind].push(value);
const occurrences = new Map();
for (const [file, source] of sources) {
  for (const word of new Set(source.match(/[A-Za-z_$][\w$]*/g) ?? [])) {
    if (!occurrences.has(word)) occurrences.set(word, new Set());
    occurrences.get(word).add(file);
  }
}
const writerGroups = new Map();
const columnGroups = new Map();
const publishers = new Map();
for (const [file, source] of sources) {
  for (const m of source.matchAll(/export\s+(?:async\s+)?(?:function|const|class|interface|type)\s+(\w+)/g)) {
    if (occurrences.get(m[1])?.size === 1) {
      add('unused', { kind: 'export', name: m[1], ...location(file, source, m.index) });
    }
  }
  for (const m of source.matchAll(/\.(insert|update)\((\w+)\)\s*\.(?:values|set)\(\{([^}]+)\}/g)) {
    const columns = m[3].split(/[,\n]/).map(part => /^\s*(\w+)\s*(?=:|$)/.exec(part)?.[1])
      .filter(Boolean).sort((a, b) => a.localeCompare(b));
    const key = `${m[2]}:${columns.join(',')}`;
    if (!writerGroups.has(key)) writerGroups.set(key, []);
    writerGroups.get(key).push({ operation: m[1], ...location(file, source, m.index) });
    for (const column of columns) {
      const columnKey = `${m[2]}:${column}`;
      if (!columnGroups.has(columnKey)) columnGroups.set(columnKey, []);
      columnGroups.get(columnKey).push(location(file, source, m.index));
    }
  }
  for (const m of source.matchAll(/\bprovider\s*:\s*['"]([^'"]+)['"]/g)) {
    add('encodings', { kind: 'provider', ...location(file, source, m.index) });
  }
  for (const m of source.matchAll(/[`'"]([^`'"\n]*(?:-api-key:|-token:|-key:)[^`'"\n]*)[`'"]/g)) {
    add('encodings', { kind: 'field', ...location(file, source, m.index) });
  }
  source.split('\n').forEach((line, i) => {
    if (/^\s*(?:\/\/|\/\*|\*)[^]*\b(?:legacy|deprecated|shadow|TODO.{0,20}retire)\b/i.test(line)
      && !/#\d+/.test(line)) {
      add('retirements', { file, line: i + 1 });
    }
  });
  for (const m of source.matchAll(/\bpublish(?:<[^>]+>)?\(\s*['"]([^'"]+)['"]/g)) {
    if (!publishers.has(m[1])) publishers.set(m[1], []);
    publishers.get(m[1]).push(location(file, source, m.index));
  }
}
for (const [key, sites] of writerGroups) {
  if (new Set(sites.map(s => s.file)).size > 1) add('writers', { kind: 'column-set', key, sites });
}
for (const [key, sites] of columnGroups) {
  if (new Set(sites.map(s => s.file)).size > 1) add('writers', { kind: 'column-overlap', key, sites });
}
// File candidates: only modules without even a filename-stem reference elsewhere.
// Framework entrypoints and package entrypoints still need manual exclusion.
for (const file of code.filter(p => p.endsWith('.ts') && p.includes('/src/'))) {
  const stem = file.split('/').at(-1).slice(0, -3);
  if (!['index', 'types'].includes(stem)
    && ![...sources].some(([p, s]) => p !== file && s.includes(stem))) {
    add('unused', { kind: 'file', file, line: 1 });
  }
}
for (const file of files.filter(p => p.endsWith('/package.json'))) {
  const manifest = JSON.parse(readSource(file));
  const root = file.slice(0, -'package.json'.length);
  const local = [...sources].filter(([p]) => p.startsWith(root)).map(([, s]) => s).join('\n');
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (!local.includes(name)) add('unused', { kind: 'dependency', file, line: 1, name });
  }
}
function normalizeRouteSegment(segment) {
  if (segment.startsWith('[[...') && segment.endsWith(']]')) return `{${segment.slice(5, -2)}}`;
  if (segment.startsWith('[...') && segment.endsWith(']')) return `{${segment.slice(4, -1)}}`;
  if (segment.startsWith('[') && segment.endsWith(']')) return `{${segment.slice(1, -1)}}`;
  return segment;
}
const routes = code.filter(p => p.includes('/app/') && p.endsWith('/route.ts')).map(file => {
  const path = '/' + file.slice(file.indexOf('/app/') + '/app/'.length).replace(/\/route\.ts$/, '')
    .split('/').filter(s => !/^\(.+\)$/.test(s)).join('/');
  return { file, path, normalized: path.split('/').map(normalizeRouteSegment).join('/') };
});
for (const route of routes) {
  const prefix = route.path.split('/[')[0];
  if (![...sources].some(([p, s]) => p !== route.file && s.includes(prefix))) {
    add('routes', { kind: 'no-local-caller', ...route, line: 1 });
  }
}
for (const file of files.filter(p => p.includes('/api-spec/') && /\.ya?ml$/.test(p))) {
  const source = readSource(file);
  const service = file.split('/').at(-1).replace(/\.ya?ml$/, '');
  const hasServiceBase = /url:.*\/\{service\}/.test(source);
  for (const m of source.matchAll(/^ {2}(\/[^:\n]*):\s*$/gm)) {
    const prefix = hasServiceBase ? '/' + service : '';
    const path = prefix + m[1];
    if (!routes.some(r => r.normalized === path)) {
      add('routes', { kind: 'spec-no-exact-handler', path, ...location(file, source, m.index) });
    }
  }
}
const configFile = 'packages/bus/src/config.ts';
const defaults = sources.get(configFile);
const consumers = new Map([...defaults.matchAll(/^ {2}'([^']+)':/gm)]
  .map(m => [m[1], location(configFile, defaults, m.index)]));
for (const [event, sites] of publishers) {
  if (!consumers.has(event)) add('bus', { kind: 'no-default-chain', event, sites });
}
for (const [event, site] of consumers) {
  if (!publishers.has(event)) add('bus', { kind: 'no-literal-publisher', event, ...site });
}
// Emit locations/identifiers only, never source lines or credential-field values.
process.stdout.write(JSON.stringify({
  baseline: fixture ? fixture.baseline
    : execFileSync(git, ['rev-parse', 'origin/main'], { encoding: 'utf8' }).trim(),
  scope: { trackedFiles: files.length, codeFiles: code.length, routes: routes.length },
  counts: Object.fromEntries(Object.entries(candidates).map(([k, v]) => [k, v.length])),
  candidates,
}, null, 2));
