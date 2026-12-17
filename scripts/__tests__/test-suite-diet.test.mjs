import { describe, expect, it } from 'vitest';
import { classify, signals } from '../../spikes/test-suite-diet.mjs';

const file = (path, source) => ({ path, signals: signals(path, source) });

describe('test-suite diet review queues (not deletion authorization)', () => {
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

  it.each([
    ['personal auth', 'apps/kernel/auth/session.test.ts', 'expect(session.did).toBe(personal)'],
    ['acting org', 'demo/context.test.ts', 'expect(actingAs).toBe(org)'],
    ['permission denial', 'demo/route.test.ts', 'expect(response.status).toBe(403)'],
    ['presence parity', 'demo/presence-parity.test.ts', 'expect(mock).toHaveBeenCalledTimes(2)'],
    ['migration guard', 'scripts/schema-migration.test.mjs', "readFileSync('migration.sql')"],
    ['settlement math', 'demo/settlement.test.ts', 'expect(mock).toHaveBeenCalledTimes(2)'],
  ])('retains %s even when implementation or duplication signals exist', (_name, path, source) => {
    expect(classify([file(path, source)]).files[0].class).toBe('d');
  });
});
