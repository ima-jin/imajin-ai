import { describe, expect, it, vi } from 'vitest';

vi.mock('@/src/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy');
  const schema = await import('@/src/db/schemas/auth');
  return { ...schema, db: drizzle(async () => { throw new Error('No database calls expected'); }) };
});
import { readDiscoveryGrants } from '../self-discovery-grants';

describe('self-discovery grantee SQL boundary', () => {
  it.each(['did:imajin:agent-one', 'did:imajin:agent-two'])('binds active grants and capabilities exclusively to %s', agent => {
    const { sql, params } = readDiscoveryGrants(agent).toSQL();
    expect(sql).toContain('"delegation_grants"."agent_did" = $1');
    expect(params[0]).toBe(agent);
    expect(sql).toContain('"delegation_grants"."status" = $2');
    expect(params[1]).toBe('active');
    expect(sql).toContain('"delegation_grants"."revoked_at" is null');
    expect(sql).toContain('"delegation_grants"."expires_at" > $3');
    expect(new Date(params[2] as string).getTime()).toBeCloseTo(Date.now(), -3);
    expect(sql).toContain('"delegation_grant_capabilities"."status" = $4');
    expect(params[3]).toBe('active');
    expect(sql).toContain('"delegation_grant_capabilities"."revoked_at" is null');
    expect(sql).toContain('inner join "auth"."delegation_grant_capabilities" on "auth"."delegation_grant_capabilities"."grant_id" = "auth"."delegation_grants"."id"');
    expect(sql).toMatch(/^select .*"delegator_did".*"capability".*"connection_pins".*"audience" from /);
    expect(sql).not.toContain('last_used_at');
    expect(sql).not.toContain('vault');
  });
});
