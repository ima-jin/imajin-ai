import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { scanPoolRepo, scanPoolSource } from '../ci-guard-db-pools.mjs';

let fixture;
afterEach(() => { if (fixture) rmSync(fixture, { recursive: true, force: true }); });

it.each([
  "const sql = postgres(url)",
  "const sql = postgres \n (url)",
  "import pg from 'postgres'; const sql = pg(url)",
  "const pg = require('postgres'); const sql = pg(url)",
  "const pg = await import('postgres')",
])('rejects new raw construction or runtime driver imports: %s', source => {
  expect(scanPoolSource(source, 'apps/new/src/db/index.ts')).toHaveLength(1);
  expect(scanPoolSource(source, 'scripts/new.mjs')).toHaveLength(1);
});

it('permits type-only imports, shared factories, and shared-package construction', () => {
  expect(scanPoolSource("import type postgres from 'postgres';", 'apps/a/types.ts')).toEqual([]);
  expect(scanPoolSource("import { createDb } from '@imajin/db'; createDb(schema);", 'apps/a/db.ts')).toEqual([]);
  expect(scanPoolSource('postgres(url)', 'packages/db/src/client.ts')).toEqual([]);
});

it('ratchets existing one-shot/test exceptions, never whole directories', () => {
  const path = 'scripts/migrate.mjs';
  expect(scanPoolSource('postgres(url)', path)).toEqual([]);
  expect(scanPoolSource('postgres(url); postgres(otherUrl)', path)).toHaveLength(1);
  expect(scanPoolSource('postgres(url)', 'scripts/migrate-copy.mjs')).toHaveLength(1);
});

it('recurses through apps and packages but ignores generated output', () => {
  fixture = mkdtempSync(join(tmpdir(), 'pool-guard-'));
  for (const dir of ['apps/new/src/db', 'packages/new/src', 'node_modules/dependency']) {
    mkdirSync(join(fixture, dir), { recursive: true });
    writeFileSync(join(fixture, dir, 'client.ts'), 'postgres(url)');
  }
  expect(scanPoolRepo(fixture)).toHaveLength(2);
});

it('keeps the real repository free of unbudgeted application pools', () => {
  expect(scanPoolRepo()).toEqual([]);
});

it('runs the guard in the required CI Guards job', async () => {
  const { readFileSync } = await import('node:fs');
  const { default: YAML } = await import('yaml');
  const workflow = YAML.parse(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  expect(workflow.jobs['ci-guards'].steps).toContainEqual({
    name: 'Shared Postgres pool guard',
    run: 'node scripts/ci-guard-db-pools.mjs',
  });
});
