import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const migration = readFileSync('migrations/0261_connector_registry_grant_cutover.sql', 'utf8');
let client: PGlite;
beforeAll(async () => {
  client = new PGlite();
  await client.exec(`
    CREATE SCHEMA auth; CREATE SCHEMA kernel;
    CREATE TABLE auth.channel_links (
      did text, channel text, app_did text, slot text DEFAULT 'primary',
      status text DEFAULT 'active', scopes jsonb
    );
    CREATE TABLE kernel.connectors (
      id text PRIMARY KEY, owner_did text, provider text, purpose text DEFAULT 'inference',
      slot text DEFAULT 'primary', label text, channel text, connector_did text,
      scopes jsonb DEFAULT '[]', status text DEFAULT 'active',
      sealed_key_field text, spend_cap jsonb, expires_at timestamptz, loaded_by_did text,
      revoked_at timestamptz, upstream_binding text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      UNIQUE (owner_did, provider, purpose, slot)
    );
  `);
}, 30_000);
afterAll(async () => { await client.close(); });

async function link(owner: string, provider: string, scopes: unknown, slot = 'primary', status = 'active', app = `did:imajin:${provider}-connector`) {
  await client.query('INSERT INTO auth.channel_links VALUES ($1,$2,$3,$4,$5,$6)', [
    owner, provider, app, slot, status, JSON.stringify(scopes),
  ]);
}
const registrations = async () => (await client.query<Record<string, unknown>>('SELECT * FROM kernel.connectors ORDER BY id')).rows;
const schema = async () => (await client.query(`
  SELECT table_schema, table_name, column_name, data_type FROM information_schema.columns
  WHERE table_schema IN ('auth', 'kernel') ORDER BY table_schema, table_name, ordinal_position
`)).rows;

it('reconciles existing grants without schema, credential or history loss and is a no-op on replay', async () => {
  await client.exec(`
    INSERT INTO kernel.connectors
      (id, owner_did, provider, channel, connector_did, scopes, sealed_key_field,
       spend_cap, expires_at, loaded_by_did)
    VALUES ('keep-id', 'personal', 'xai', 'xai', 'did:imajin:xai-connector', '["stale"]',
      'xai-api-key:personal', '{"limit":10}', '2099-01-01', 'loader');
    INSERT INTO kernel.connectors (id, owner_did, provider, channel, connector_did, scopes, status)
    VALUES
      ('stale', 'stale-owner', 'github', 'github', 'did:imajin:github-connector', '["github:read"]', 'active'),
      ('revoked', 'revoked-owner', 'google', 'google', 'did:imajin:google-connector', '["history"]', 'revoked'),
      ('removed', 'removed-owner', 'google', 'google', 'did:imajin:google-connector', '["history"]', 'removed'),
      ('other', 'other-owner', 'custom', 'custom', 'did:imajin:custom', '["custom:use"]', 'active');
    INSERT INTO kernel.connectors
      (id, owner_did, provider, channel, connector_did, scopes, upstream_binding)
    VALUES ('bound', 'bound-owner', 'github', 'github', 'did:imajin:github-connector', '["bound"]', 'destination');
  `);
  await link('personal', 'xai', ['xai:infer', 'xai:infer', 1, null]);
  await link('personal', 'warp', ['warp:dispatch', 'warp:billing']);
  await link('personal', 'github', ['github:read']);
  await link('org', 'tailscale', ['tailscale:read']);
  await link('org', 'google', ['google:gmail:read'], 'work');
  await link('org', 'google', ['google:drive:read']);
  for (const provider of ['anthropic', 'openai', 'moonshot']) {
    await link('org', provider, [`${provider}:infer`, `${provider}:billing`], 'work');
  }
  await link('foreign-client', 'github', ['github:read'], 'primary', 'active', 'did:imajin:external-client');
  await link('revoked-link', 'github', ['github:read'], 'primary', 'revoked');
  await link('malformed', 'github', 'github:read');
  await link('revoked-owner', 'google', ['google:gmail:read']);
  await link('removed-owner', 'google', ['google:gmail:read']);
  await link('unknown', 'telegram', ['messages:read']);
  const original = await registrations();
  const originalLinks = (await client.query('SELECT * FROM auth.channel_links')).rows;
  const originalSchema = await schema();

  await client.exec(`BEGIN; ${migration} COMMIT;`);
  const rows = await registrations();
  const find = (owner: string, provider: string, purpose = 'inference', slot = 'primary') =>
    rows.find(row => row.owner_did === owner && row.provider === provider && row.purpose === purpose && row.slot === slot);
  expect(find('personal', 'xai')).toMatchObject({
    id: 'keep-id', scopes: ['xai:infer'], sealed_key_field: 'xai-api-key:personal',
    spend_cap: { limit: 10 }, loaded_by_did: 'loader',
  });
  expect(find('personal', 'xai')?.expires_at).toEqual(original.find(row => row.id === 'keep-id')?.expires_at);
  expect(find('personal', 'warp')?.scopes).toEqual(['warp:billing', 'warp:dispatch']);
  expect(find('personal', 'github')?.scopes).toEqual(['github:read']);
  expect(find('org', 'tailscale')?.scopes).toEqual(['tailscale:read']);
  expect(find('stale-owner', 'github')?.scopes).toEqual([]);
  expect(find('org', 'google', 'inference', 'work')?.scopes).toEqual(['google:gmail:read']);
  expect(find('org', 'google')?.scopes).toEqual(['google:drive:read']);
  for (const provider of ['anthropic', 'openai', 'warp', 'moonshot']) {
    const owner = provider === 'warp' ? 'personal' : 'org';
    const slot = provider === 'warp' ? 'primary' : 'work';
    const row = find(owner, provider, 'billing', slot);
    const suffix = slot === 'primary' ? '' : `|${slot}`;
    const id = `conn_${createHash('sha256').update(`${owner}|${provider}|billing${suffix}`).digest('hex').slice(0, 24)}`;
    expect(row).toMatchObject({ id, scopes: [`${provider}:billing`], status: 'active', sealed_key_field: null });
  }
  for (const owner of ['foreign-client', 'revoked-link', 'malformed', 'unknown']) {
    expect(rows.some(row => row.owner_did === owner)).toBe(false);
  }
  for (const id of ['revoked', 'removed', 'other', 'bound']) {
    expect(rows.find(row => row.id === id)).toEqual(original.find(row => row.id === id));
  }
  expect(original.every(row => rows.some(saved => saved.id === row.id))).toBe(true);
  expect((await client.query('SELECT * FROM auth.channel_links')).rows).toEqual(originalLinks);
  expect(await schema()).toEqual(originalSchema);
  await client.exec(`BEGIN; ${migration} COMMIT;`);
  expect(await registrations()).toEqual(rows);
}, 30_000);
