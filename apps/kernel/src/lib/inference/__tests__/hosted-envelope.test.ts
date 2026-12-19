import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { generateEnvelope, renderNanoClaw } from '@imajin/claw-envelope';

afterEach(() => vi.unstubAllEnvs());

describe('hosted instance envelope inference boundary', () => {
  it('renders org/agent identifiers and the kernel proxy, never ambient provider credentials or direct fallback', () => {
    // Canary values are generated only in memory, never embedded in fixtures.
    const canaries = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DIRECT_BRAIN_API_KEY'].map(name => {
      const value = randomUUID();
      vi.stubEnv(name, value);
      return value;
    });
    const envelope = generateEnvelope({
      agentDid: 'did:imajin:hosted-agent', ownerDid: 'did:imajin:business', handle: 'business-jin',
      intent: { scopes: ['inference:write'], purpose: 'Organization hosted instance', busRoutes: [],
        brain: { placement: 'hosted', provider: 'anthropic:chosen', via: 'kernel-passthrough' } },
    });
    const rendered = renderNanoClaw(envelope);
    expect(envelope.secrets).toEqual([expect.objectContaining({ name: 'NANOCLAW_AGENT_KEYPAIR_PATH' })]);
    for (const value of canaries) {
      // Boolean comparisons avoid printing a canary on assertion failure.
      expect(JSON.stringify({ envelope, rendered }).includes(value)).toBe(false);
    }
    const env = rendered.files.find(file => file.relativePath.endsWith('.env.example'))!.content;
    expect(env).toContain('NANOCLAW_OWNER_DID=did:imajin:business');
    expect(env).toContain('NANOCLAW_AGENT_DID=did:imajin:hosted-agent');
    expect(env).toContain('ANTHROPIC_BASE_URL=http://infer-passthrough:8787/anthropic');
    expect(env).toContain('ANTHROPIC_API_KEY=unused-placeholder');
    expect(JSON.stringify(rendered)).not.toMatch(/DIRECT_BRAIN_API_KEY|directApiKeyEnvVar/);
    const container = JSON.parse(rendered.files.find(file => file.relativePath.endsWith('container.json'))!.content);
    expect(container).toEqual({ provider: 'claude', assistantName: 'business-jin',
      mcpServers: { imajin: { type: 'http', url: 'http://127.0.0.1:8788/mcp' } } });
  });
});
