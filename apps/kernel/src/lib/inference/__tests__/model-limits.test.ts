import { describe, expect, it } from 'vitest';
import { modelLimits, tokenLimit } from '../model-limits';
import { defaultOfferedModelIds, validOfferedModelIds } from '../offered-models';

describe('model limit contract', () => {
  it('prefers provider metadata independently for each limit', () => {
    expect(modelLimits('anthropic', 'claude-haiku-4-5', { contextWindow: 123456 })).toEqual({
      contextWindow: 123456, maxOutputTokens: 64000,
    });
    expect(modelLimits('unknown', 'new-model', { contextWindow: 2048, maxOutputTokens: 512 })).toEqual({
      contextWindow: 2048, maxOutputTokens: 512,
    });
  });
  it('uses one explicit family table for aliases and dated snapshots', () => {
    expect(modelLimits('anthropic', 'claude-haiku-4-5-20251001')).toEqual({
      contextWindow: 200000, maxOutputTokens: 64000,
    });
    expect(modelLimits('openai', 'gpt-4.1-2025-04-14')).toEqual({
      contextWindow: 1047576, maxOutputTokens: 32768,
    });
  });
  it.each(['claude-haiku-99', 'claude-haiku-4-5-unknown', 'unrecognized'])('never guesses limits for %s', id => {
    expect(modelLimits('anthropic', id)).toEqual({ contextWindow: null, maxOutputTokens: null });
  });
  it('does not apply vendor limits to an unrelated local deployment', () => {
    expect(modelLimits('local', 'claude-haiku-4-5')).toEqual({ contextWindow: null, maxOutputTokens: null });
  });
  it.each([0, -1, Infinity, NaN, '100', 1.5, null, undefined])('rejects invalid provider limit %s', value => {
    expect(tokenLimit(value)).toBeNull();
  });
});

describe('default offered aliases', () => {
  it('selects the current alias per family, never dated snapshots', () => {
    expect(defaultOfferedModelIds([
      { id: 'claude-haiku-4-5', family: 'haiku' },
      { id: 'claude-haiku-5-5', family: 'haiku' },
      { id: 'claude-haiku-4-5-20251001', family: 'haiku' },
      { id: 'claude-sonnet-5-5', family: 'sonnet' },
      { id: 'gpt-4.1-2025-04-14' },
    ])).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5']);
  });
  it('handles providers without explicit family metadata', () => {
    expect(defaultOfferedModelIds([{ id: 'gemini-2.5-flash' }, { id: 'gemini-3-flash' }])).toEqual(['gemini-3-flash']);
  });
  it.each([null, {}, [''], [' a'], ['a', 'a'], [1], ['x'.repeat(257)], Array.from({ length: 2001 }, (_, i) => `${i}`)])(
    'rejects malformed offered-list input %#', value => expect(validOfferedModelIds(value)).toBe(false),
  );
  it('allows an explicit empty list (the default still appears)', () => expect(validOfferedModelIds([])).toBe(true));
});
