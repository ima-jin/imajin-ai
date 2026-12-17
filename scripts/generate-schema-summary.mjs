#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownershipAt, readChain, renderSummary } from './lib/schema-catalog.mjs';

const root = resolve(process.env.SCHEMA_REUSE_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const output = join(root, 'docs/db/schema-summary.md');
const summary = renderSummary(readChain(root), ownershipAt(root));
if (process.argv.includes('--check')) {
  let current = '';
  try { current = readFileSync(output, 'utf8'); } catch { /* Missing is stale. */ }
  if (current !== summary) {
    console.error('Schema summary is stale. Run node scripts/generate-schema-summary.mjs --write');
    process.exitCode = 1;
  }
} else if (process.argv.includes('--write')) {
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, summary);
} else {
  process.stdout.write(summary);
}
