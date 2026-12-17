import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { URL } from 'node:url';
import process from 'node:process';
import { classify, profile, signals } from '../test-suite-diet.mjs';

const file = (path, source) => ({ path, signals: signals(path, source) });
const snapshot = JSON.parse(readFileSync(new URL('../../spikes/3327-test-suite-diet.json', import.meta.url), 'utf8'));
afterEach(() => vi.unstubAllEnvs());

describe('test-suite diet review queues (not deletion authorization)', () => {
  it('ships a reconciled complete-run profile, fifty files and honest classification samples', () => {
    expect(snapshot.measurement.baselineTree).toBe(snapshot.measurement.measuredTree);
    expect(snapshot.totals.success).toBe(true);
    expect(snapshot.totals.failed).toBe(0);
    expect(snapshot.slowest50).toHaveLength(50);
    expect(Object.values(snapshot.classes).reduce((sum, value) => sum + value.files, 0)).toBe(snapshot.totals.trackedFiles);
    expect(Object.values(snapshot.areas).reduce((sum, value) => sum + value.measuredFiles, 0)).toBe(snapshot.totals.reportedFiles);
    expect(snapshot.totals.trackedFiles - snapshot.totals.reportedFiles).toBe(snapshot.unmeasured.length);
    for (const key of ['a', 'b', 'c', 'd']) {
      expect(snapshot.samples[key].length).toBeLessThanOrEqual(snapshot.classes[key].files);
      for (const path of snapshot.samples[key]) expect(existsSync(path)).toBe(true);
    }
  });

  it('records sized native-child proposals with time-saving ranges, not achieved savings', () => {
    expect(snapshot.children).toHaveLength(2);
    for (const child of snapshot.children) {
      expect(child.parent).toBe('https://github.com/ima-jin/imajin-ai/issues/3327');
      expect(child.size).toBeGreaterThan(0);
      expect(child.size).toBeLessThanOrEqual(5);
      expect(child.expectedSaving.status).toContain('hypothesis');
      expect(child.expectedSaving.prCriticalPathSeconds[1]).toBeGreaterThanOrEqual(child.expectedSaving.prCriticalPathSeconds[0]);
    }
  });

  it('links the published report and proposed inflow DECISION without claiming policy approval', () => {
    expect(snapshot.reportUrl).toMatch(/^https:\/\/github\.com\/ima-jin\/imajin-ai\/issues\/3327#issuecomment-\d+$/);
    expect(snapshot.decision.url).toMatch(/^https:\/\/github\.com\/ima-jin\/imajin-ai\/issues\/3327#issuecomment-\d+$/);
    expect(snapshot.decision.status).toBe('proposed for Ryan');
    expect(snapshot.decision.recommendation).toContain('preserve boundary cases');
  });

  it('recognizes a route whose only production subject is itself mocked', () => {
    const candidate = file('apps/kernel/app/demo/__tests__/route.test.ts',
      "import { GET } from '../route'; vi.mock('../route'); it('ok', () => expect(GET()).toBe(1));");
    expect(classify([candidate]).files[0].class).toBe('a');
    expect(signals(candidate.path, "import { GET } from '../route'; vi.mock('../db');").mockOnlyRoute).toBe(false);
  });

  it('does not mistake dependency mocks or type-only imports for fake production coverage', () => {
    const result = signals('apps/kernel/app/demo/__tests__/route.test.ts',
      "import type { T } from '../types'; import { GET } from '../route'; vi.mock('../db');");
    expect(result.subjects).toEqual(['apps/kernel/app/demo/route']);
    expect(result.mockOnlyRoute).toBe(false);
  });

  it('reports same-subject same-title overlap separately and retains the first file', () => {
    const source = "import { run } from '../run'; it('returns output', () => expect(run()).toBe(1));";
    const result = classify([file('demo/__tests__/one.test.ts', source), file('demo/__tests__/two.test.ts', source)]);
    expect(result.files.map((entry) => entry.class)).toEqual(['d', 'b']);
    expect(result.duplicateCandidates[0].paths).toHaveLength(2);
    expect(classify([file('other/tests/one.test.ts', source), file('different/tests/two.test.ts', source)]).duplicateCandidates).toEqual([]);
  });

  it('queues source-text and call-count coupling for review, not all mocks', () => {
    expect(classify([file('demo/count.test.ts', 'expect(mock).toHaveBeenCalledTimes(2)')]).files[0].class).toBe('c');
    expect(classify([file('demo/source.test.ts', "readFileSync('source.ts')")]).files[0].class).toBe('c');
    expect(classify([file('demo/output.test.ts', 'vi.fn(); expect(result).toBe(2)')]).files[0].class).toBe('d');
  });

  it('remaps CI roots, preserves unmeasured files, and reconciles every report bucket', () => {
    vi.stubEnv('GIT_TEST_ASSUME_DIFFERENT_OWNER', '1');
    const path = 'scripts/__tests__/test-suite-diet.test.mjs';
    const result = profile(process.cwd(), {
      testResults: [{
        name: `/ci/${path}`, startTime: 100, endTime: 112, status: 'passed', assertionResults: [{}],
      }],
      numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, success: true,
    }, '/ci');
    expect(result.slowest50).toEqual([{ path, durationMs: 12, status: 'passed' }]);
    expect(result.files.find((entry) => entry.path === path).measured).toBe(true);
    expect(result.files.filter((entry) => !entry.measured).every((entry) => entry.durationMs === undefined)).toBe(true);
    expect(Object.values(result.classes).reduce((sum, value) => sum + value.files, 0)).toBe(result.totals.trackedFiles);
    expect(Object.values(result.areas).reduce((sum, value) => sum + value.durationMs, 0)).toBe(12);
    expect(result.classes.a).toEqual({ files: 0, measuredFiles: 0, durationMs: 0 });
  });

  it.each([
    ['personal auth', 'apps/kernel/auth/session.test.ts', 'expect(session.did).toBe(personal)'],
    ['acting org', 'demo/context.test.ts', 'expect(actingAs).toBe(org)'],
    ['permission denial', 'demo/route.test.ts', 'expect(response.status).toBe(403)'],
    ['presence parity', 'demo/presence-parity.test.ts', 'expect(mock).toHaveBeenCalledTimes(2)'],
    ['migration guard', 'scripts/schema-migration.test.mjs', "readFileSync('migration.sql')"],
    ['settlement math', 'demo/settlement.test.ts', 'expect(mock).toHaveBeenCalledTimes(2)'],
    ['MCP live grant', 'demo/tool.test.ts', 'requireMcpGrant(); expect(mock).toHaveBeenCalledTimes(2)'],
    ['vault custody', 'demo/connector.test.ts', 'throw new VaultDelegationError()'],
  ])('retains %s even when implementation or duplication signals exist', (_name, path, source) => {
    expect(classify([file(path, source)]).files[0].class).toBe('d');
  });
});
