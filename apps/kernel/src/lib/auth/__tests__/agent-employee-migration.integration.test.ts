import { expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';

it('adds a nullable indexed employee binding idempotently without inferring or replacing historical employees', async () => {
  const client = new PGlite();
  try {
    await client.exec(`CREATE SCHEMA auth;
      CREATE TABLE auth.agent_provisions (id text PRIMARY KEY, serving_did text NOT NULL);
      INSERT INTO auth.agent_provisions VALUES ('legacy', 'did:imajin:org');`);
    const migration = await readFile('migrations/0244_agent_provision_employee.sql', 'utf8');
    await client.exec(migration);
    expect((await client.query('SELECT employee_did FROM auth.agent_provisions')).rows).toEqual([{ employee_did: null }]);
    await client.exec(`UPDATE auth.agent_provisions SET employee_did = 'did:imajin:employee' WHERE id = 'legacy'`);
    await client.exec(migration);
    expect((await client.query('SELECT employee_did FROM auth.agent_provisions')).rows).toEqual([{ employee_did: 'did:imajin:employee' }]);
    expect((await client.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'auth'
      AND indexname = 'idx_agent_provisions_employee_did'`)).rows).toHaveLength(1);
    expect((await client.query(`SELECT is_nullable FROM information_schema.columns
      WHERE table_schema = 'auth' AND table_name = 'agent_provisions' AND column_name = 'employee_did'`)).rows)
      .toEqual([{ is_nullable: 'YES' }]);
  } finally {
    await client.close();
  }
}, 30_000);

it('adds binding lifecycle defaults without rewriting legacy bindings or a later assignment on replay', async () => {
  const client = new PGlite();
  try {
    await client.exec(`CREATE SCHEMA auth;
      CREATE TABLE auth.agent_provisions (id text PRIMARY KEY, employee_did text);
      INSERT INTO auth.agent_provisions VALUES ('legacy', NULL), ('self', 'did:imajin:human');`);
    const migration = await readFile('migrations/0245_agent_employee_acceptance.sql', 'utf8');
    await client.exec(migration);
    expect((await client.query('SELECT binding_status, binding_version, provisioner_did FROM auth.agent_provisions')).rows)
      .toEqual(Array.from({ length: 2 }, () => ({ binding_status: 'accepted', binding_version: 1, provisioner_did: null })));
    await client.exec(`UPDATE auth.agent_provisions SET binding_status = 'pending', binding_version = 2 WHERE id = 'self'`);
    await client.exec(migration);
    expect((await client.query(`SELECT binding_status, binding_version FROM auth.agent_provisions WHERE id = 'self'`)).rows)
      .toEqual([{ binding_status: 'pending', binding_version: 2 }]);
    expect((await client.query(`SELECT employee_did FROM auth.agent_provisions WHERE id = 'legacy'`)).rows)
      .toEqual([{ employee_did: null }]);
  } finally { await client.close(); }
}, 30_000);
