import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sessionResetPrincipal } from '../session-reset-approval';
import {
  GROUP_DID, OPERATOR_DID, operatorActingAsGroupIdentity, operatorIdentity,
} from './operator-approvals-test-helpers';

const state = vi.hoisted(() => ({ database: null as unknown, reader: null as unknown }));
vi.mock('@imajin/db', () => ({ getClient: () => state.reader }));
vi.mock('@/src/db', async () => ({
  ...await import('@/src/db/schemas/auth'),
  get db() { return state.database; },
}));
vi.mock('@/src/lib/kernel/node-identity', () => ({ getNodeSelfInfo: vi.fn() }));
vi.mock('@/src/lib/auth/attest-delegation', () => ({ validateAttestDelegationCapabilities: vi.fn() }));
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let database: PGlite;
beforeAll(async () => {
  database = new PGlite();
  await database.waitReady;
  await database.exec(`
    CREATE SCHEMA auth;
    CREATE TABLE auth.agent_provisions (
      agent_did text, employee_did text, serving_did text, binding_status text, revoked_at timestamptz
    );
    CREATE TABLE auth.identities (id text, suspended_at timestamptz);
    CREATE TABLE auth.identity_members (
      identity_did text, member_did text, role text, removed_at timestamptz, allowed_services text[]
    );
    CREATE TABLE auth.delegation_grants (
      id text PRIMARY KEY, agent_did text, delegator_did text, audience jsonb,
      expires_at timestamptz, status text, last_used_at timestamptz
    );
    CREATE TABLE auth.delegation_grant_capabilities (
      grant_id text, capability text, status text
    );
  `);
  state.database = drizzle(database);
  state.reader = { unsafe: async (sql: string, params: unknown[]) => (await database.query(sql, params)).rows };
});
beforeEach(async () => {
  await database.exec('TRUNCATE auth.identity_members, auth.delegation_grants, auth.delegation_grant_capabilities');
  await database.query(`INSERT INTO auth.identity_members VALUES ($1,$2,'admin',null,ARRAY['jin'])`, [GROUP_DID, OPERATOR_DID]);
  await database.query(`INSERT INTO auth.delegation_grants VALUES
    ('reset-grant',$1,$2,$3::jsonb,now() + interval '5 minutes','active',null)`,
  [OPERATOR_DID, GROUP_DID, JSON.stringify({ type: 'dids', values: [GROUP_DID] })]);
  await database.exec(`INSERT INTO auth.delegation_grant_capabilities VALUES ('reset-grant','session-reset:decide','active')`);
});
afterAll(async () => database.close());

describe('explicit org reset authority', () => {
  it.each(['owner', 'admin'])('accepts a live %s with the exact org grant', async role => {
    await database.query('UPDATE auth.identity_members SET role = $1', [role]);
    expect(await sessionResetPrincipal(operatorActingAsGroupIdentity(), GROUP_DID)).toBe(GROUP_DID);
  });

  it.each([
    `UPDATE auth.identity_members SET role = 'member'`,
    `UPDATE auth.identity_members SET role = 'agent'`,
    `UPDATE auth.identity_members SET removed_at = now()`,
    `UPDATE auth.identity_members SET allowed_services = ARRAY['media']`,
    `UPDATE auth.identity_members SET member_did = 'did:imajin:another-human'`,
    `UPDATE auth.identity_members SET identity_did = 'did:imajin:another-org'`,
    `UPDATE auth.delegation_grants SET status = 'revoked'`,
    `UPDATE auth.delegation_grants SET expires_at = now() - interval '1 second'`,
    `UPDATE auth.delegation_grants SET agent_did = 'did:imajin:another-human'`,
    `UPDATE auth.delegation_grants SET delegator_did = 'did:imajin:another-org'`,
    `UPDATE auth.delegation_grants SET audience = '{"type":"dids","values":["did:imajin:another-org"]}'`,
    `UPDATE auth.delegation_grant_capabilities SET status = 'revoked'`,
    `UPDATE auth.delegation_grant_capabilities SET capability = 'operator:approvals'`,
  ])('fails closed after authority changes: %s', async mutation => {
    await database.exec(mutation);
    expect(await sessionResetPrincipal(operatorActingAsGroupIdentity(), GROUP_DID)).toBeNull();
  });

  it('never combines one grant audience with another grant capability', async () => {
    await database.exec(`UPDATE auth.delegation_grant_capabilities SET capability = 'operator:approvals'`);
    await database.query(`INSERT INTO auth.delegation_grants VALUES
      ('other-grant',$1,$2,'{"type":"dids","values":["did:imajin:other"]}',now() + interval '5 minutes','active',null)`,
    [OPERATOR_DID, GROUP_DID]);
    await database.exec(`INSERT INTO auth.delegation_grant_capabilities VALUES ('other-grant','session-reset:decide','active')`);
    expect(await sessionResetPrincipal(operatorActingAsGroupIdentity(), GROUP_DID)).toBeNull();
  });

  it('does not fall back to a controller role when no active grant exists', async () => {
    await database.exec(`UPDATE auth.delegation_grants SET status = 'revoked'`);
    vi.stubEnv('AGENT_AUTHORITY_MODE', 'membership-only');
    try {
      expect(await sessionResetPrincipal(operatorActingAsGroupIdentity(), GROUP_DID)).toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    { scope: 'business' }, { subtype: 'agent' }, { actingFor: GROUP_DID },
  ])('rejects a non-human or delegated caller %j even with matching rows', async overlay => {
    expect(await sessionResetPrincipal({ ...operatorActingAsGroupIdentity(), ...overlay } as never, GROUP_DID)).toBeNull();
  });

  it('keeps personal principals self-only and does not select the org implicitly', async () => {
    expect(await sessionResetPrincipal(operatorIdentity(), OPERATOR_DID)).toBe(OPERATOR_DID);
    expect(await sessionResetPrincipal(operatorIdentity(), GROUP_DID)).toBeNull();
    expect(await sessionResetPrincipal(operatorActingAsGroupIdentity(), OPERATOR_DID)).toBeNull();
  });

  it('propagates lookup failure rather than granting from cached role hints', async () => {
    const reader = state.reader;
    state.reader = { unsafe: async () => { throw new Error('storage unavailable'); } };
    try {
      await expect(sessionResetPrincipal(operatorActingAsGroupIdentity(), GROUP_DID)).rejects.toThrow('storage unavailable');
    } finally { state.reader = reader; }
  });
});
