import { PGlite } from '@electric-sql/pglite';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../../../../..');
const migration = readFileSync(resolve(root, 'migrations/0256_idle_usage_emitters.sql'), 'utf8');
let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE SCHEMA usage;
    CREATE TABLE usage.emitters (
      source text PRIMARY KEY, reader text NOT NULL, issuer_did text NOT NULL,
      cadence text, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL
    );
    INSERT INTO usage.emitters(source, reader, issuer_did, status) VALUES
      ('inference-passthrough','internal','did:imajin:platform','active'),
      ('adapter:warp','internal','did:imajin:operator','active');
  `);
}, 30_000);
afterAll(async () => { await pg.close(); });

describe('built emitter registry inventory', () => {
  it('registers every standalone or embedded emitter package under its actual mapper source', async () => {
    await pg.exec(migration);
    const inventory = await pg.query<{ source: string; status: string; config: { package: string; dormantReason: string } }>(
      `SELECT source, status, config FROM usage.emitters`,
    );
    const packages = readdirSync(resolve(root, 'packages')).flatMap(name => {
      if (name.startsWith('usage-emitter-')) return [`packages/${name}`];
      const embedded = `packages/${name}/src/usage-emitter`;
      return existsSync(resolve(root, embedded)) ? [embedded] : [];
    });
    expect(packages.length).toBeGreaterThanOrEqual(2);
    for (const path of packages) {
      const mapper = resolve(root, path, path.includes('/src/') ? 'mapper.ts' : 'src/mapper.ts');
      const source = /const SOURCE = '([^']+)'/.exec(readFileSync(mapper, 'utf8'))?.[1];
      expect(source, `missing source declaration in ${mapper}`).toBeTruthy();
      const row = inventory.rows.find(item => item.source === source);
      expect(row, `unregistered emitter package: ${path}`).toBeDefined();
      expect(['active', 'dormant']).toContain(row?.status);
      expect(row?.config.package).toBe(path);
      expect(row?.config.dormantReason).toBeTruthy();
    }
    expect(inventory.rows.filter(row => row.status === 'dormant')).toHaveLength(2);
  });

  it.each([true, false])('seeds a fresh node without Warp (inference registration present: %s)', async hasInference => {
    await pg.exec('BEGIN');
    await pg.exec('ALTER TABLE usage.emitters RENAME TO previous_emitters');
    await pg.exec('CREATE TABLE usage.emitters (LIKE usage.previous_emitters INCLUDING ALL)');
    try {
      if (hasInference) await pg.exec(`INSERT INTO usage.emitters(source, reader, issuer_did, status)
        VALUES ('inference-passthrough','internal','did:imajin:existing-owner','active')`);
      await pg.exec(migration);
      const rows = await pg.query(`SELECT DISTINCT issuer_did FROM usage.emitters WHERE status = 'dormant'`);
      expect(rows.rows).toEqual([{ issuer_did: hasInference ? 'did:imajin:existing-owner' : 'did:imajin:platform' }]);
    } finally {
      await pg.exec('ROLLBACK');
    }
  });

  it('is repeatable and preserves all existing registrations, including active and revoked sources', async () => {
    await pg.exec(migration);
    await pg.exec(`UPDATE usage.emitters SET status = 'active', issuer_did = 'did:imajin:org',
      config = '{"installed":true}' WHERE source = 'adapter:claude-code';
      UPDATE usage.emitters SET status = 'revoked' WHERE source = 'harness:nanoclaw';`);
    const before = await pg.query(`SELECT * FROM usage.emitters ORDER BY source`);
    await pg.exec(migration);
    expect((await pg.query(`SELECT * FROM usage.emitters ORDER BY source`)).rows).toEqual(before.rows);
  });

  it('uses the existing registry principal, including organization contexts', async () => {
    // Isolate fresh-node scenarios without deleting retained history.
    await pg.exec('BEGIN');
    await pg.exec('ALTER TABLE usage.emitters RENAME TO previous_emitters');
    await pg.exec('CREATE TABLE usage.emitters (LIKE usage.previous_emitters INCLUDING ALL)');
    try {
      await pg.exec(`INSERT INTO usage.emitters(source, reader, issuer_did, status)
        VALUES ('adapter:warp','internal','did:imajin:org','active')`);
      await pg.exec(migration);
      expect((await pg.query(`SELECT DISTINCT issuer_did FROM usage.emitters`)).rows)
        .toEqual([{ issuer_did: 'did:imajin:org' }]);
    } finally {
      await pg.exec('ROLLBACK');
    }
  });

  it('keeps the NanoClaw sidecar opt-in rather than claiming it runs by default', () => {
    const compose = readFileSync(resolve(root, 'deploy/nanoclaw/docker-compose.yml'), 'utf8');
    expect(compose).toMatch(/usage-emitter:\s*# [^\n]+\n\s*profiles: \["usage-emitter"\]/);
  });
});
