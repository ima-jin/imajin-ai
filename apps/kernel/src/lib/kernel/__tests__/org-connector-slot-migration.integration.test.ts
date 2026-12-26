import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { canonicalize, crypto, generateKeypair } from '@imajin/auth';
import { repairOrgConnectorSlots } from '../../../../../../scripts/lib/org-connector-slot-repair.mjs';
import { migrationAttestationSigner } from '../../../../../../scripts/lib/migration-attestation.mjs';

const migration = readFileSync('migrations/0263_org_connector_single_slot.sql', 'utf8');
const org = 'did:imajin:artifact';
const keys = generateKeypair();
const signer = migrationAttestationSigner('did:imajin:node', keys.privateKey);
let client: PGlite;
const adapter = (tx: Pick<PGlite, 'query'>) => ({
  unsafe: async (text: string, params: unknown[] = []) => (await tx.query(text, params)).rows,
});
async function repair(dryRun = false, prepare = signer) {
  return client.transaction(async tx => repairOrgConnectorSlots(adapter(tx), prepare, { dryRun }));
}
async function connection(id: string, holder = org, loaded = '2026-12-20', purpose = 'inference', slot = 'primary') {
  await client.query(`INSERT INTO kernel.connectors
    (id,owner_did,provider,purpose,slot,status,loaded_at,loaded_by_did)
    VALUES ($1,$2,'anthropic',$3,$4,'active',$5,'did:imajin:admin')`, [id, holder, purpose, slot, loaded]);
}
async function grant(id: string, connectionId: string, member = id) {
  await client.query(`INSERT INTO kernel.org_connection_member_grants
    (id,org_did,member_did,provider,connection_id,granted_by_did)
    VALUES ($1,$2,$3,'anthropic',$4,'did:imajin:admin')`, [id, org, member, connectionId]);
}
const rows = async (table: string) => (await client.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
const state = async () => Promise.all([
  rows('kernel.connectors'), rows('kernel.org_connection_member_grants'),
  rows('kernel.org_connection_events'), rows('auth.attestations'),
]);
beforeEach(async () => {
  client = new PGlite();
  await client.exec(`
    CREATE SCHEMA auth; CREATE SCHEMA kernel;
    CREATE TABLE auth.identities (id text PRIMARY KEY, scope text);
    CREATE TABLE kernel.connectors (
      id text PRIMARY KEY, owner_did text, provider text, purpose text, slot text,
      status text, sealed_key_field text DEFAULT 'opaque-reference', loaded_at timestamptz, loaded_by_did text, revoked_at timestamptz, updated_at timestamptz
    );
    CREATE TABLE kernel.org_connection_member_grants (
      id text PRIMARY KEY, org_did text, member_did text, connection_id text, provider text,
      granted_by_did text, granted_at timestamptz DEFAULT now(), revoked_at timestamptz,
      revoked_by_did text, revocation_reason text
    );
    CREATE UNIQUE INDEX grants_live ON kernel.org_connection_member_grants
      (org_did, member_did, connection_id) WHERE revoked_at IS NULL;
    CREATE TABLE auth.attestations (
      id text PRIMARY KEY, issuer_did text, subject_did text, type text, context_id text,
      context_type text, payload jsonb, signature text, issued_at timestamptz, attestation_status text
    );
    CREATE TABLE kernel.org_connection_events (
      id text PRIMARY KEY, org_did text, member_did text, connection_id text, provider text,
      actor_did text, action text, reason text, attestation_id text
    );
    INSERT INTO auth.identities VALUES ('${org}','business'), ('did:imajin:personal','actor');
  `);
});
afterEach(async () => client.close());

describe('attested org/provider/slot duplicate migration', () => {
  it('does not need a signer or node configuration when there are no duplicates', async () => {
    const neverSign = () => { throw new Error('Must not load signing identity'); };
    expect(await repair(false, neverSign)).toEqual([]);
    await connection('only');
    expect(await repair(false, neverSign)).toEqual([]);
  });

  it('dry-runs metadata only, keeps most grants rather than id/newness, regrants and retains history; replay is a no-op', async () => {
    await connection('conn_z', org, '2026-01-01');
    await connection('conn_a', org, '2026-12-25', 'billing');
    await grant('g1', 'conn_z', 'ryan');
    await grant('g2', 'conn_z', 'other');
    await grant('g3', 'conn_a', 'third');
    const before = await state();
    expect(await repair(true)).toEqual([{
      orgDid: org, provider: 'anthropic', slot: 'primary', survivorId: 'conn_z', revokedIds: ['conn_a'],
    }]);
    expect(await state()).toEqual(before);
    await repair();
    const [connections, grants, events, attestations] = await state();
    expect(connections).toHaveLength(2);
    expect(connections).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'conn_z', status: 'active' }),
      expect.objectContaining({ id: 'conn_a', status: 'revoked', revoked_at: expect.any(Date) }),
    ]));
    expect(grants).toHaveLength(4);
    expect(grants.filter((g: any) => !g.revoked_at).every((g: any) => g.connection_id === 'conn_z')).toBe(true);
    expect(events.map((e: any) => e.action).sort()).toEqual(['duplicate-revoked', 'grant-repointed']);
    for (const att of attestations as any[]) {
      expect(crypto.verifySync(att.signature, canonicalize({
        subject_did: att.subject_did, type: att.type, context_id: att.context_id,
        context_type: att.context_type, payload: att.payload, issued_at: att.issued_at.getTime(),
      }), keys.publicKey)).toBe(true);
    }
    await client.exec(migration);
    const after = await state();
    expect(await repair()).toEqual([]);
    await client.exec(migration);
    expect(await state()).toEqual(after);
  });

  it('ties by newest loaded_at, merges an existing member grant, and leaves revoked history and other slots/personal rows alone', async () => {
    await connection('conn_a', org, '2026-01-01');
    await connection('conn_z', org, '2026-12-25');
    await connection('other-slot', org, '2026-12-26', 'inference', 'secondary');
    await connection('personal-one', 'did:imajin:personal');
    await connection('personal-two', 'did:imajin:personal');
    await grant('g1', 'conn_a', 'ryan');
    await grant('g2', 'conn_z', 'ryan');
    await grant('historical', 'conn_a', 'former');
    await client.exec("UPDATE kernel.org_connection_member_grants SET revoked_at = now() WHERE id = 'historical'");
    expect((await repair())[0].survivorId).toBe('conn_z');
    const grants: any[] = await rows('kernel.org_connection_member_grants');
    expect(grants).toHaveLength(3);
    expect(grants.filter(g => !g.revoked_at)).toEqual([expect.objectContaining({ id: 'g2', connection_id: 'conn_z' })]);
    expect((await rows('kernel.connectors')).filter((c: any) => c.status === 'active')).toHaveLength(4);
    await client.exec(migration);
    expect(await repair()).toEqual([]);
  });

  it('refuses exact ties rather than silently choosing by id', async () => {
    await connection('a'); await connection('z');
    const before = await state();
    await expect(repair()).rejects.toThrow('survivor is ambiguous');
    expect(await state()).toEqual(before);
  });

  it('rolls every change back if any attestation cannot be signed', async () => {
    await connection('a', org, '2026-01-01'); await connection('z');
    await grant('g1', 'a');
    await grant('g2', 'z'); await grant('g3', 'z');
    const before = await state();
    let count = 0;
    await expect(repair(false, async (params: any) => {
      if (++count === 2) throw new Error('Signer unavailable');
      return signer(params);
    })).rejects.toThrow('Signer unavailable');
    expect(await state()).toEqual(before);
    await expect(repair(false, migrationAttestationSigner('', ''))).rejects.toThrow('Node signing identity required');
    expect(await state()).toEqual(before);
    await expect(repair(false, migrationAttestationSigner('did:imajin:node', 'invalid')))
      .rejects.toThrow('Node signing failed for connector migration');
    expect(await state()).toEqual(before);
  });

  it('refuses direct SQL on duplicates without unsigned changes', async () => {
    await connection('a', org, '2026-01-01'); await connection('z');
    const before = await state();
    await expect(client.exec(migration)).rejects.toThrow('attested org connector repair');
    expect(await state()).toEqual(before);
  });

  it('fences different-purpose and legacy org writes, allows other slots and personal contexts', async () => {
    await connection('a');
    await client.exec(migration);
    await expect(connection('billing', org, '2026-12-25', 'billing')).rejects.toThrow('slot occupied');
    await expect(client.exec(`INSERT INTO kernel.connectors
      (id,owner_did,provider,purpose,slot,status) VALUES ('legacy','${org}','anthropic','billing','primary','active')`))
      .rejects.toThrow('slot occupied');
    await connection('secondary', org, '2026-12-25', 'billing', 'secondary');
    await client.exec(`INSERT INTO kernel.connectors (id,owner_did,provider,purpose,slot,status)
      VALUES ('personal-a','did:imajin:personal','anthropic','inference','primary','active'),
             ('personal-b','did:imajin:personal','anthropic','billing','primary','active')`);
    await client.exec("UPDATE kernel.connectors SET status = 'revoked' WHERE id = 'a'");
    await connection('replacement');
    await expect(client.exec("UPDATE kernel.connectors SET status = 'active' WHERE id = 'a'")).rejects.toThrow('slot occupied');
  });

  it('does not count scope-only projections as a loaded connector, but fences later credential activation', async () => {
    await connection('loaded');
    await client.exec(migration);
    await client.exec(`INSERT INTO kernel.connectors
      (id,owner_did,provider,purpose,slot,status,sealed_key_field)
      VALUES ('scope-only','${org}','anthropic','billing','primary','active',NULL)`);
    expect(await repair()).toEqual([]);
    await expect(client.exec("UPDATE kernel.connectors SET sealed_key_field = 'opaque-reference' WHERE id = 'scope-only'"))
      .rejects.toThrow('slot occupied');
  });

  it('refuses repeatable-read org writes rather than checking an old snapshot', async () => {
    await client.exec(migration);
    await expect(client.transaction(async tx => {
      await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await tx.exec(`INSERT INTO kernel.connectors
        (id,owner_did,provider,purpose,slot,status)
        VALUES ('new','${org}','anthropic','inference','primary','active')`);
    })).rejects.toThrow('require read committed or serializable');
    expect(await rows('kernel.connectors')).toEqual([]);
  });
});
