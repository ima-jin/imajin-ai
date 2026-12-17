#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownershipAt, readChain } from './lib/schema-catalog.mjs';
import { compareChains, renderFindings, replay } from './lib/schema-overlap.mjs';

const root = resolve(process.env.SCHEMA_REUSE_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const args = process.argv.slice(2);
const valueAfter = (flag) => args[args.indexOf(flag) + 1];

function readBaseChain() {
  if (args.includes('--base-dir')) return readChain(resolve(valueAfter('--base-dir')));
  const git = (parameters) => execFileSync('/usr/bin/git', ['-c', `safe.directory=${root}`, ...parameters], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const baseRef = args.includes('--base') ? valueAfter('--base') : 'origin/main';
  const base = git(['merge-base', baseRef, 'HEAD']).trim();
  const read = (path) => git(['show', `${base}:${path}`]);
  const files = git(['ls-tree', '--name-only', `${base}:migrations`]).trim().split('\n').filter(name => name.endsWith('.sql'));
  return readChain(root, read, files);
}

function run() {
  const chain = readChain(root);
  const ownership = ownershipAt(root);
  if (args.includes('--replay')) {
    const findings = replay(chain, ownership);
    const report = renderFindings(findings, 'Kernel schema overlap replay audit');
    const output = join(root, 'docs/db/schema-overlap-audit.md');
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, report);
    console.log(`Replay: ${chain.length} active migrations, ${findings.length} candidate pairs; wrote docs/db/schema-overlap-audit.md (warning only).`);
    return;
  }
  const findings = compareChains(readBaseChain(), chain, ownership);
  const report = renderFindings(findings);
  if (args.includes('--output')) writeFileSync(resolve(valueAfter('--output')), report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  if (findings.length) process.stdout.write(report);
}

// Even operational/parser failures are advisory. The separate summary check is
// the only new gating step; missing Schema reuse remains a human send-back.
try {
  run();
} catch (error) {
  const warning = `Schema overlap analysis unavailable: ${error.message.split('\n')[0]} (warning only).\n`;
  console.warn(warning.trim());
  try {
    if (args.includes('--output')) writeFileSync(resolve(valueAfter('--output')), warning);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, warning);
  } catch { /* Reporting failures must never turn this advisory into a gate. */ }
}
