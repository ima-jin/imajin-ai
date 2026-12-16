import { beforeEach, describe, expect, it, vi } from 'vitest';
const { select, employee } = vi.hoisted(() => ({ select: vi.fn(), employee: vi.fn() }));
vi.mock('@/src/lib/auth/agent-employee', () => ({ isActiveOrgEmployee: employee }));
vi.mock('@/src/db', () => {
  const where = () => {
    const result = Promise.resolve(select());
    return Object.assign(result, { limit: () => result });
  };
  return {
    db: { select: () => ({ from: () => ({ where }) }) },
    agentProvisions: { agentDid: 'agentDid' }, identities: { id: 'id', scope: 'scope', suspendedAt: 'suspendedAt' },
  };
});
import { githubAgentLayers } from '../agent-layers';

const binding = { servingDid: 'org', employeeDid: 'employee', status: 'active', bindingStatus: 'accepted', revokedAt: null };
beforeEach(() => {
  vi.resetAllMocks();
  select.mockReturnValueOnce([binding]).mockReturnValue([{ scope: 'business' }]);
  employee.mockResolvedValue(true);
});
describe('live GitHub agent layers', () => {
  it('uses only the stored, accepted employee and serving org', async () => {
    expect(await githubAgentLayers('agent')).toEqual({ orgDid: 'org', employeeDid: 'employee' });
    expect(employee).toHaveBeenCalledWith('org', 'employee');
  });
  it.each([
    { bindingStatus: 'pending' }, { bindingStatus: 'declined' }, { revokedAt: new Date() },
    { status: 'revoked' }, { employeeDid: null },
  ])('refuses both layers for inactive binding %#', async patch => {
    select.mockReset().mockReturnValueOnce([{ ...binding, ...patch }]).mockReturnValue([{ scope: 'business' }]);
    expect(await githubAgentLayers('agent')).toBe(false);
  });
  it('refuses ambiguous bindings and inactive orgs', async () => {
    select.mockReset().mockReturnValueOnce([binding, binding]);
    expect(await githubAgentLayers('agent')).toBe(false);
    select.mockReset().mockReturnValueOnce([binding]).mockReturnValue([]);
    expect(await githubAgentLayers('agent')).toBe(false);
  });
  it('cuts both layers on the next call after employee removal or suspension', async () => {
    expect(await githubAgentLayers('agent')).toMatchObject({ employeeDid: 'employee' });
    employee.mockResolvedValue(false);
    select.mockReset().mockReturnValueOnce([binding]).mockReturnValue([{ scope: 'business' }]);
    expect(await githubAgentLayers('agent')).toBe(false);
  });
  it('preserves personal and legacy grant selection without inventing an employee', async () => {
    select.mockReset().mockReturnValueOnce([]);
    expect(await githubAgentLayers('agent')).toBeNull();
    select.mockReset().mockReturnValueOnce([binding]).mockReturnValue([{ scope: 'actor' }]);
    expect(await githubAgentLayers('agent')).toBeNull();
  });
});
