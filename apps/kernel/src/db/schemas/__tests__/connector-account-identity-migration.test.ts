import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

let client: PGlite;
afterEach(async () => { await client?.close(); });

describe('connector account identity migration', () => {
  it('adds nullable display fields without changing retained credentials or overwriting labels on rerun', async () => {
    client = new PGlite();
    await client.exec(`
      CREATE SCHEMA kernel;
      CREATE TABLE kernel.connectors (id text PRIMARY KEY, label text, sealed_key_field text);
      INSERT INTO kernel.connectors VALUES ('legacy', 'Work', 'github-installation:did:org:work');
    `);
    const migration = readFileSync(resolve(__dirname, '../../../../../../migrations/0249_connector_account_identity.sql'), 'utf8');
    await client.exec(migration);
    expect((await client.query('SELECT * FROM kernel.connectors')).rows).toEqual([{
      id: 'legacy', label: 'Work', sealed_key_field: 'github-installation:did:org:work',
      account_login: null, installation_id: null,
    }]);
    await client.exec("UPDATE kernel.connectors SET account_login = 'artifactadsinc', installation_id = '456' WHERE id = 'legacy'");
    await client.exec(migration);
    expect((await client.query('SELECT * FROM kernel.connectors')).rows).toEqual([{
      id: 'legacy', label: 'Work', sealed_key_field: 'github-installation:did:org:work',
      account_login: 'artifactadsinc', installation_id: '456',
    }]);
  }, 30_000);
});
