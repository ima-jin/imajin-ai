import { describe, expect, it } from 'vitest';
import { generateEnvelope } from '../src/generate';
import { renderOpenClaw } from '../src/renderers/openclaw';
import { validateMemoryEmbeddings } from '../src/memory-embeddings';
import type { ContextEnvelopeInput } from '../src/types';

const choice = { connector: 'openai', model: 'text-embedding-3-small' };
export function memoryBundle(ownerDid = 'did:imajin:person') {
  const input: ContextEnvelopeInput = {
    agentDid: 'did:imajin:memory-agent', ownerDid, handle: 'memory-agent',
    intent: { brain: { placement: 'hosted', provider: 'unchanged-chat-provider' },
      scopes: [], busRoutes: [], purpose: 'Memory test', memoryEmbeddings: choice },
  };
  const envelope = generateEnvelope(input);
  const tree = renderOpenClaw(envelope);
  const config = JSON.parse(tree.files.find(file => file.relativePath === 'openclaw/openclaw.json')!.content);
  return { config, tree, envelope };
}

describe('provisioned memory embeddings contract', () => {
  it('does not infer an embeddings vendor/model for a legacy envelope', () => {
    const { envelope } = memoryBundle();
    delete envelope.config.memoryEmbeddings;
    const tree = renderOpenClaw(envelope);
    const config = JSON.parse(tree.files.find(file => file.relativePath === 'openclaw/openclaw.json')!.content);
    expect(config).not.toHaveProperty('memory');
    expect(config.plugins.entries.imajin.config).not.toHaveProperty('memoryEmbeddings');
  });
  it.each(['did:imajin:person', 'did:imajin:org'])('renders the agent-authenticated semantic provider for %s', ownerDid => {
    const { config, envelope, tree } = memoryBundle(ownerDid);
    const plugin = config.plugins.entries.imajin;
    expect(config.memory.search).toEqual({
      provider: 'imajin-memory', model: choice.model, fallback: 'none',
      remote: { baseUrl: 'http://127.0.0.1:8787/openai/v1', apiKey: 'imajin-local-proxy' },
    });
    expect(plugin.enabled).toBe(true);
    expect(plugin.config.memoryEmbeddings).toEqual({ main: choice });
    expect(plugin.config.agents.main.actAs).toBe(ownerDid);
    expect(plugin.config.agents.main.did).toBe(envelope.agentDid);
    expect(config.memory.search.remote).not.toHaveProperty('headers');
    expect(envelope.config.model.provider).toBe('unchanged-chat-provider');
    expect(envelope.secrets.map(secret => secret.name)).toEqual(['NANOCLAW_AGENT_KEYPAIR_PATH']);
    expect(tree.files.some(file => file.relativePath.endsWith('.env'))).toBe(false);
    expect(JSON.stringify(config)).not.toMatch(/Bearer |privateKey|OPENAI_API_KEY|DIRECT_BRAIN_API_KEY/);
    const setup = tree.files.find(file => file.relativePath === 'openclaw/SETUP.md')!.content;
    expect(setup).toContain('tool-result middleware capabilities approved');
    expect(setup).toContain('mode: "keyword-only"');
  });
  it.each(['openai', 'xai', 'zai', 'openrouter'])('preserves explicit existing connector %s without choosing a vendor', connector => {
    expect(validateMemoryEmbeddings({ ...choice, connector })).toEqual({ ...choice, connector });
  });
  it.each([
    null, [], false, 'model', {}, { ...choice, connector: 'anthropic' }, { ...choice, connector: 'unknown' },
    { ...choice, model: '' }, { ...choice, model: 'default' }, { ...choice, model: 'AUTO' },
    { ...choice, model: 'bad model' }, { ...choice, model: 'x'.repeat(201) }, { ...choice, model: 1 },
    { ...choice, apiKey: 'not-allowed' }, { ...choice, headers: {} }, { ...choice, baseUrl: 'https://other.invalid' },
  ])('refuses invalid choices and credential/endpoint overrides %#', value => {
    expect(() => validateMemoryEmbeddings(value)).toThrow('memoryEmbeddings');
  });
  it('validates direct envelope generation instead of allowing secret-bearing config', () => {
    expect(() => generateEnvelope({
      agentDid: 'did:imajin:agent', ownerDid: 'did:imajin:owner', handle: 'memory',
      intent: { brain: { placement: 'hosted', provider: 'openai' }, busRoutes: [], scopes: [], purpose: 'test',
        memoryEmbeddings: { ...choice, headers: {} } as never },
    })).toThrow('memoryEmbeddings');
  });
});
