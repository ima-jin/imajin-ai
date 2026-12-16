import { beforeEach, expect, it, vi } from 'vitest';
const read = vi.hoisted(() => vi.fn());
vi.mock('@/src/db', () => {
  const where = () => {
    const result = Promise.resolve(read());
    return Object.assign(result, { limit: () => result });
  };
  return {
    db: { select: () => ({ from: () => ({ where }) }) },
    identities: { id: 'id', scope: 'scope', subtype: 'subtype', suspendedAt: 'suspendedAt' },
    identityMembers: { identityDid: 'org', memberDid: 'member', removedAt: 'removedAt' },
  };
});
import { isOrgServiceAdmin } from '@/src/lib/auth/agent-employee';
beforeEach(() => {
  read.mockReset();
  read.mockReturnValueOnce([{ did: 'human' }]).mockReturnValueOnce([{ did: 'human' }]);
});
it.each(['owner', 'admin'])('allows a live %s restricted to GitHub without requiring auth-service access', async role => {
  read.mockReturnValue([{ role, allowedServices: ['github'] }]);
  expect(await isOrgServiceAdmin('org', 'human', 'github')).toBe(true);
});
it.each([
  { role: 'member', allowedServices: null }, { role: 'agent', allowedServices: null },
  { role: 'admin', allowedServices: ['auth'] }, { role: 'admin', allowedServices: [] },
])('refuses a wrong role or service restriction %#', async member => {
  read.mockReturnValue([member]);
  expect(await isOrgServiceAdmin('org', 'human', 'github')).toBe(false);
});
it('does not admit removed members, inactive humans or the org itself', async () => {
  read.mockReset().mockReturnValue([]);
  expect(await isOrgServiceAdmin('org', 'human', 'github')).toBe(false);
  expect(await isOrgServiceAdmin('org', 'org', 'github')).toBe(false);
});
