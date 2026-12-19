import { afterEach, describe, expect, it, vi } from 'vitest';
import { coverageAllowsPublication } from '../cost-publication';

const DID = 'did:imajin:public-org';
function green() {
  return {
    status: 'green', principalDid: DID, auditedAt: '2026-12-18T00:00:00Z',
    evidence: 'https://github.com/ima-jin/imajin-ai/pull/3664',
    dependencies: [3133, 3134, 3135, 3136].map(issue => ({ issue, mergedAt: '2026-12-17T00:00:00Z' as string | null })),
  };
}
afterEach(() => vi.unstubAllEnvs());

describe('public cost coverage gate', () => {
  it('stays off with the shipped report even if the flag is set', () => {
    expect(coverageAllowsPublication(DID, 'true')).toBe(false);
  });
  it('requires an explicit true flag, green evidence and matching principal', () => {
    expect(coverageAllowsPublication(DID, 'true', green())).toBe(true);
    for (const flag of ['', 'false', '1', 'TRUE']) {
      expect(coverageAllowsPublication(DID, flag, green())).toBe(false);
    }
    expect(coverageAllowsPublication('did:imajin:other', 'true', green())).toBe(false);
    expect(coverageAllowsPublication(DID, 'true', { ...green(), status: 'red' })).toBe(false);
    expect(coverageAllowsPublication(DID, 'true', { ...green(), evidence: null })).toBe(false);
    expect(coverageAllowsPublication(DID, 'true', { ...green(), evidence: 'http://untrusted' })).toBe(false);
    expect(coverageAllowsPublication(DID, 'true', { ...green(), auditedAt: 'invalid' })).toBe(false);
  });
  it.each([3133, 3134, 3135, 3136])('requires #%i merged before the audit', issue => {
    const report = green();
    report.dependencies = report.dependencies.filter(dep => dep.issue !== issue);
    expect(coverageAllowsPublication(DID, 'true', report)).toBe(false);
    for (const mergedAt of [null, 'invalid', '2026-12-19T00:00:00Z']) {
      expect(coverageAllowsPublication(DID, 'true', {
        ...report, dependencies: [...report.dependencies, { issue, mergedAt }],
      })).toBe(false);
    }
  });
  it('reads a server-only runtime flag, not a public build-time flag', () => {
    vi.stubEnv('USAGE_COST_TO_DATE_ENABLED', 'true');
    expect(coverageAllowsPublication(DID, undefined, green())).toBe(true);
  });
});
