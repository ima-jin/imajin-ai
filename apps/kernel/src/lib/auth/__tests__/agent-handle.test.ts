import { describe, expect, it } from 'vitest';
import { agentHandleError, defaultAgentHandle } from '../agent-handle';

describe('agent handle rules', () => {
  it.each([null, undefined, ''])('has no default for missing owner handle %s', owner => {
    expect(defaultAgentHandle(owner)).toBe('');
  });

  it.each(['veteze', 'artifact'])('defaults to the acting owner %s', owner => {
    expect(defaultAgentHandle(owner)).toBe(`${owner}-jin`);
  });

  it.each(['veteze-jin', 'ryan-artifact-jin', 'veteze-jin-veteze-jin', 'a_b-2-jin', '-jin'])('accepts the exact complete handle %s', handle => {
    expect(agentHandleError(handle)).toBeNull();
  });

  it.each(['ryan-artifact', 'jin', 'ryan-jin-travel', 'ryan-jin-', 'ryan-jinx'])('requires the trailing -jin: %s', handle => {
    expect(agentHandleError(handle)).toBe('Agent handle must end with -jin');
  });

  it.each([undefined, null, 123, '', false])('rejects missing/non-string handle %s', handle => {
    expect(agentHandleError(handle)).toBe('handle is required');
  });

  it.each(['Ryan-jin', 'ryan-jin-!', 'ryan-jin-a b', 'ryan-jin-💛'])('rejects invalid characters: %s', handle => {
    expect(agentHandleError(handle)).toContain('lowercase letters');
  });

  it('applies length to the complete handle including the ending', () => {
    expect(agentHandleError(`${'x'.repeat(60)}-jin`)).toBeNull();
    expect(agentHandleError(`${'x'.repeat(61)}-jin`)).toBe('Handle must be 3-64 characters');
    expect(agentHandleError('ab')).toBe('Handle must be 3-64 characters');
  });
});
