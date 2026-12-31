import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { describe, expect, it, vi } from 'vitest';
import { generateEnvelope } from '../../src/generate.js';
import { renderOpenClaw } from '../../src/renderers/openclaw.js';
import type { ContextEnvelopeInput } from '../../src/types.js';
import { install } from '../../../../deploy/agent-passthrough/install.mjs';
import { validateConfig } from '../../../../deploy/agent-passthrough/update.mjs';

const pluginSchema = JSON.parse(readFileSync(new URL('../fixtures/openclaw-map-mode.schema.json', import.meta.url), 'utf8'));
const validatesMapMode = new Ajv().compile(pluginSchema);
const coreSchema = JSON.parse(readFileSync(new URL('../fixtures/openclaw-2026.12.1.schema.json', import.meta.url), 'utf8'));
const validatesCore = new Ajv({ strict: false, validateFormats: false }).compile(coreSchema);
const mcpSchema = JSON.parse(readFileSync(new URL('../fixtures/openclaw-mcp-server.schema.json', import.meta.url), 'utf8'));
const validatesMcpServer = new Ajv().compile(mcpSchema);

const input: ContextEnvelopeInput = {
  agentDid: 'did:imajin:agent-openclaw-poc',
  ownerDid: 'did:imajin:owner-ryan',
  handle: 'OpenClaw POC',
  intent: {
    scopes: ['messages:read', 'messages:write'],
    busRoutes: [{ eventType: 'chat.message.received', description: 'Inbound DM dispatch.' }],
    brain: { placement: 'hosted', provider: 'anthropic:claude' },
    purpose: 'First OpenClaw instance inside an Imajin context.',
  },
};

describe('renderOpenClaw', () => {
  const configOf = (rendered: ReturnType<typeof renderOpenClaw>) =>
    JSON.parse(rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!.content);

  it.each(['did:imajin:person', 'did:imajin:business'])('enables Tokenjuice by default for a fresh bundle owned by %s', ownerDid => {
    const rendered = renderOpenClaw(generateEnvelope({ ...input, ownerDid }));
    const config = configOf(rendered);
    expect(config.plugins.entries.tokenjuice).toEqual({ enabled: true });
    expect(config.plugins.entries.imajin.config.agents.main.actAs).toBe(ownerDid);
    expect(validatesCore(config), JSON.stringify(validatesCore.errors)).toBe(true);
  });

  it.each(['did:imajin:person', 'did:imajin:business'])('preserves an explicit Tokenjuice opt-out for the agent owned by %s', ownerDid => {
    const envelope = generateEnvelope({ ...input, ownerDid });
    const before = JSON.stringify(envelope);
    const disabled = configOf(renderOpenClaw(envelope, { tokenjuice: false }));
    expect(disabled.plugins.entries.tokenjuice).toEqual({ enabled: false });
    expect(disabled.plugins.entries.imajin.config.agents.main.actAs).toBe(ownerDid);
    expect(validatesCore(disabled), JSON.stringify(validatesCore.errors)).toBe(true);
    expect(configOf(renderOpenClaw(envelope)).plugins.entries.tokenjuice.enabled).toBe(true);
    expect(configOf(renderOpenClaw(envelope, { tokenjuice: true })).plugins.entries.tokenjuice.enabled).toBe(true);
    expect(JSON.stringify(envelope)).toBe(before);
  });

  it.each(['false', null, 0, {}])('core schema rejects a non-boolean Tokenjuice enabled value %j', enabled => {
    const config = configOf(renderOpenClaw(generateEnvelope(input)));
    config.plugins.entries.tokenjuice.enabled = enabled;
    expect(validatesCore(config)).toBe(false);
  });

  it('re-renders a ryan-artifact-jin fixture with only the Tokenjuice config toggle changed', () => {
    // Offline fixture replay, not a fetch or apply of the live dev bundle.
    const envelope = generateEnvelope({
      ...input, agentDid: 'did:imajin:fixture-ryan-artifact-jin',
      ownerDid: 'did:imajin:fixture-artifact', handle: 'ryan-artifact-jin',
    });
    const enabled = configOf(renderOpenClaw(envelope));
    const { tokenjuice, ...previousEntries } = enabled.plugins.entries;
    expect(tokenjuice).toEqual({ enabled: true });
    const optedOut = configOf(renderOpenClaw(envelope, { tokenjuice: false }));
    expect(optedOut).toEqual({
      ...enabled,
      plugins: { ...enabled.plugins, entries: { ...previousEntries, tokenjuice: { enabled: false } } },
    });
    const setup = renderOpenClaw(envelope).files.find(file => file.relativePath === 'openclaw/SETUP.md')!.content;
    expect(setup).toContain('Also merge the generated `plugins.entries.tokenjuice` entry');
    expect(setup).toContain('agents change only on their next deliberate bundle apply');
  });

  it.each([false, true])('loads the whole rendered config through pinned OpenClaw core schema (embeddings=%s)', embeddings => {
    const rendered = renderOpenClaw(generateEnvelope({ ...input, intent: { ...input.intent,
      ...(embeddings ? { memoryEmbeddings: { connector: 'openai', model: 'text-embedding-3-small' } } : {}),
    } }));
    const config = JSON.parse(rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!.content);
    expect(validatesCore(config), JSON.stringify(validatesCore.errors)).toBe(true);
    expect(validatesMapMode(config.plugins.entries.imajin.config)).toBe(true);
    // Regression: the previous bundle passed plugin schema, but core rejects it.
    config.hooks.token = config.plugins.entries.imajin.config.agents.main.wsNotifications.hookToken;
    expect(validatesCore(config)).toBe(false);
    expect(validatesCore.errors).toEqual(expect.arrayContaining([expect.objectContaining({ instancePath: '/hooks/token' })]));
  });

  it.each([null, 1, {}, []])('core schema refuses invalid hook token %j', token => {
    expect(validatesCore({ hooks: { enabled: true, token } })).toBe(false);
  });

  it('validates the generated memory choice against the merged plugin schema', () => {
    const envelope = generateEnvelope({ ...input, intent: { ...input.intent,
      memoryEmbeddings: { connector: 'openai', model: 'text-embedding-3-small' } } });
    const tree = renderOpenClaw(envelope);
    const config = JSON.parse(tree.files.find(file => file.relativePath === 'openclaw/openclaw.json')!.content).plugins.entries.imajin.config;
    expect(validatesMapMode(config), JSON.stringify(validatesMapMode.errors)).toBe(true);
  });
  const envelope = generateEnvelope(input);
  const tree = renderOpenClaw(envelope);

  it('renders exactly the expected file list (snapshot of the output tree shape)', () => {
    expect(tree.harness).toBe('openclaw');
    expect(tree.files.map((f) => f.relativePath)).toEqual([
      'envelope/SOUL.md',
      'envelope/AGENTS.md',
      'envelope/MEMORY.md',
      'openclaw/AGENTS.md',
      'openclaw/SOUL.md',
      'openclaw/MEMORY.md',
      'openclaw/USER.md',
      'openclaw/memory/README.md',
      'openclaw/memory/context/README.md',
      'openclaw/openclaw.json',
      'openclaw/gateway-with-wake.mjs',
      'openclaw/SETUP.md',
    ]);
  });

  it.each(['did:imajin:person', 'did:imajin:business'])('sets actAs to the effective owning DID %s, never the session DID', ownerDid => {
    const rendered = renderOpenClaw(generateEnvelope({ ...input, ownerDid }));
    const document = JSON.parse(rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!.content);
    const config = document.plugins.entries.imajin.config;
    expect(config.agents.main.actAs).toBe(ownerDid);
    expect(config.actAs).toBe(config.agents.main.actAs);
  });

  it.each(['did:imajin:person', 'did:imajin:business'])('declares credential-free MCP for %s without claiming caller-auth readiness', ownerDid => {
    const rendered = renderOpenClaw(generateEnvelope({ ...input, ownerDid }));
    const document = JSON.parse(rendered.files.find(file => file.relativePath === 'openclaw/openclaw.json')!.content);
    expect(document.mcp).toEqual({ servers: { imajin: {
      enabled: false, transport: 'streamable-http', url: 'https://mcp.imajin.ai/mcp',
    } } });
    expect(validatesMcpServer(document.mcp.servers.imajin), JSON.stringify(validatesMcpServer.errors)).toBe(true);
    const setup = rendered.files.find(file => file.relativePath === 'openclaw/SETUP.md')!.content;
    expect(setup).toContain(`subject \`${input.agentDid}\``);
    expect(setup).toContain(`principal \`${ownerDid}\``);
    expect(setup).toContain('inference-only self-app grant cannot authenticate MCP');
    expect(setup).toContain("org's Imajin MCP connector toggle is not an agent-authentication switch");
    expect(setup).toContain('native MCP grants under the agent DID');
    expect(setup).toContain('ima-jin/imajin-ai#3605');
    expect(setup).toContain('ima-jin/openclaw-imajin-plugin#221');
    expect(setup).toContain('probe alone is not proof');
    expect(JSON.stringify(rendered)).not.toContain('waiting on');
  });

  it('guards the emitted MCP subset against unsupported fields and static credentials', () => {
    const server = { enabled: false, transport: 'streamable-http', url: 'https://mcp.imajin.ai/mcp' };
    for (const patch of [
      { enabled: 'false' }, { transport: 'http' }, { url: 'file:///mcp' },
      { disabled: true }, { oauth: true }, { headers: { Authorization: 'not-a-credential' } },
    ]) {
      expect(validatesMcpServer({ ...server, ...patch })).toBe(false);
    }
  });

  it('maps the envelope workspace files onto openclaw/*.md unmodified — no persona-squash step needed', () => {
    const soul = tree.files.find((f) => f.relativePath === 'openclaw/SOUL.md');
    const agents = tree.files.find((f) => f.relativePath === 'openclaw/AGENTS.md');
    const memory = tree.files.find((f) => f.relativePath === 'openclaw/MEMORY.md');
    expect(soul?.content).toBe(envelope.workspace['SOUL.md']);
    expect(agents?.content).toBe(envelope.workspace['AGENTS.md']);
    expect(memory?.content).toBe(envelope.workspace['MEMORY.md']);
  });

  it('renders USER.md with the real principal DID and grants, not placeholders', () => {
    const userMd = tree.files.find((f) => f.relativePath === 'openclaw/USER.md');
    expect(userMd?.content).toContain(input.ownerDid);
    expect(userMd?.content).toContain(input.agentDid);
    expect(userMd?.content).toContain('No live delegated capabilities');
    expect(userMd?.content).toContain('chat.message.received');
  });

  it('renders a valid openclaw.json with the imajin plugin configured against the agent DID + kernel URL, no static keys', () => {
    const openclawJson = tree.files.find((f) => f.relativePath === 'openclaw/openclaw.json');
    const parsed = JSON.parse(openclawJson!.content);
    const config = parsed.plugins.entries.imajin.config;
    expect(validatesMapMode(config), JSON.stringify(validatesMapMode.errors)).toBe(true);
    expect(parsed.plugins.entries.imajin.enabled).toBe(true);
    expect(config.gatewayAgent).toBe('main');
    expect(config.agents.main).toEqual({
      wsNotifications: config.wsNotifications,
      did: input.agentDid,
      actAs: input.ownerDid,
      keypair: { source: 'store', provider: 'default', id: expect.stringMatching(/^[A-Z][A-Z0-9_]*$/) },
    });
    expect(config.nodeUrl).toBe('https://jin.imajin.ai');
    // keypairPath is a placeholder path, never a raw key or an API-key-shaped string (NOT-PAT).
    expect(config.keypairPath).toMatch(/^\/path\/to\/.*\.json$/);
    expect(openclawJson!.content).not.toContain('privateKey');
    expect(JSON.stringify(parsed)).not.toMatch(/sk-[A-Za-z0-9]{10,}/);
  });

  it('rejects the legacy-only render shape and unsealed or malformed map identities', () => {
    const parsed = JSON.parse(tree.files.find(f => f.relativePath === 'openclaw/openclaw.json')!.content);
    const config = parsed.plugins.entries.imajin.config;
    const { agents, gatewayAgent, ...legacyOnly } = config;
    expect(validatesMapMode(legacyOnly)).toBe(false);
    expect(gatewayAgent).toBe('main');
    for (const patch of [
      { did: 'not-a-did' },
      { actAs: 'not-a-did' },
      { keypair: '/absolute/path/to/agent-keypair.json' },
      { keypair: { source: 'env', provider: 'default', id: 'KEYPAIR' } },
      { keypair: { source: 'store', provider: '', id: 'KEYPAIR' } },
      { keypair: { source: 'store', provider: 'default', id: '' } },
      { keypair: { source: 'store', provider: 'default', id: 'KEYPAIR', privateKey: null } },
    ]) {
      expect(validatesMapMode({ ...config, agents: { main: { ...agents.main, ...patch } } })).toBe(false);
    }
  });

  it.each(['lower-case', '123', 'Spaces + punctuation!', '日本語', ''])(
    'uses a deterministic, handle-independent valid store name for handle %j',
    handle => {
      const storeId = (agentDid: string) => {
        const rendered = renderOpenClaw(generateEnvelope({ ...input, handle, agentDid }));
        const config = JSON.parse(rendered.files.find(f => f.relativePath === 'openclaw/openclaw.json')!.content);
        return config.plugins.entries.imajin.config.agents.main.keypair.id;
      };
      const original = JSON.parse(tree.files.find(f => f.relativePath === 'openclaw/openclaw.json')!.content)
        .plugins.entries.imajin.config.agents.main.keypair.id;
      expect(storeId(input.agentDid)).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(storeId(input.agentDid)).toBe(original);
      expect(storeId('did:imajin:another-agent')).not.toBe(original);
    },
  );

  it('documents sealing the exact SecretRef via stdin, never argv or rendered key material', () => {
    const config = JSON.parse(tree.files.find(f => f.relativePath === 'openclaw/openclaw.json')!.content)
      .plugins.entries.imajin.config;
    const setup = tree.files.find(f => f.relativePath === 'openclaw/SETUP.md')!.content;
    expect(setup).toContain(`openclaw secrets store set ${config.agents.main.keypair.id} < /absolute/path/to/agent-keypair.json`);
    expect(setup).toContain('stdin, never argv');
    expect(setup).toContain('same OS user, with the same OpenClaw profile');
    expect(setup).toContain('^[A-Z][A-Z0-9_]*$');
    expect(tree.manualSteps.some(s => s.includes('Seal the keypair JSON') && s.includes('via stdin'))).toBe(true);
  });

  it('retains documented passthrough installer/updater fields consistent with map mode', async () => {
    const config = JSON.parse(tree.files.find(f => f.relativePath === 'openclaw/openclaw.json')!.content)
      .plugins.entries.imajin.config;
    expect(config.did).toBe(config.agents.main.did);
    expect(config.actAs).toBe(config.agents.main.actAs);
    // Only the operator-edited path is needed; source trust is covered by installer tests.
    const installedConfig = { ...config, keypairPath: '/absolute/path/to/agent-keypair.json' };
    expect(validateConfig(installedConfig)).toEqual({
      nodeUrl: config.nodeUrl, did: config.agents.main.did,
      actAs: config.agents.main.actAs, keypairPath: installedConfig.keypairPath,
    });
    await expect(install(installedConfig, { dryRun: true, trust: vi.fn() })).resolves.toMatchObject({ installed: false });
    const setup = tree.files.find(f => f.relativePath === 'openclaw/SETUP.md')!.content;
    expect(setup).toContain('`passthrough/install.mjs` reads them');
    expect(setup).toContain('`passthrough/update.mjs` still');
    expect(setup).toContain('it cannot resolve the OpenClaw sealed');
    expect(setup).toContain('retain the file for updater signing');
    expect(setup).toContain('The plugin ignores these top-level identity fields');
  });

  it('honors a custom kernelBaseUrl option', () => {
    const customTree = renderOpenClaw(envelope, {
      kernelBaseUrl: 'https://custom.example', mcpResourceUrl: 'https://dev-mcp.imajin.ai/mcp',
    });
    const openclawJson = customTree.files.find((f) => f.relativePath === 'openclaw/openclaw.json');
    const parsed = JSON.parse(openclawJson!.content) as { plugins: { entries: { imajin: { config: { nodeUrl: string } } } } };
    expect(parsed.plugins.entries.imajin.config.nodeUrl).toBe('https://custom.example');
    expect(JSON.parse(openclawJson!.content).mcp.servers.imajin.url).toBe('https://dev-mcp.imajin.ai/mcp');
  });

  it('renders the memory/context/ position stub when no operator context bundle is supplied', () => {
    const contextReadme = tree.files.find((f) => f.relativePath === 'openclaw/memory/context/README.md');
    expect(contextReadme?.content).toContain('position stub');
  });

  it('merges an operator-supplied context bundle under memory/context/ without changing the envelope schema', () => {
    const bundleTree = renderOpenClaw(envelope, { contextBundle: { 'project-notes.md': 'Some real operator context.' } });
    const bundled = bundleTree.files.find((f) => f.relativePath === 'openclaw/memory/context/project-notes.md');
    expect(bundled?.content).toBe('Some real operator context.');
    const contextReadme = bundleTree.files.find((f) => f.relativePath === 'openclaw/memory/context/README.md');
    expect(contextReadme?.content).not.toContain('Empty at first boot');
  });

  it('documents the plugin-install step as manual rather than scripting an OpenClaw install blind', () => {
    expect(tree.manualSteps.some((s) => s.toLowerCase().includes('openclaw-imajin-plugin'))).toBe(true);
    expect(tree.manualSteps.some((s) => s.includes('keypairPath'))).toBe(true);
  });

  it("documents that model provider selection is left to the operator, unlike NanoClaw's kernel-passthrough shim", () => {
    expect(tree.manualSteps.some((s) => s.toLowerCase().includes('model provider'))).toBe(true);
  });

  it("surfaces a brain deviation note in manualSteps when brain.via is 'direct'", () => {
    const directInput: ContextEnvelopeInput = {
      ...input,
      intent: {
        ...input.intent,
        brain: { placement: 'hosted', provider: 'anthropic:claude', via: 'direct', deviation: 'operator-run local model' },
      },
    };
    const directEnvelope = generateEnvelope(directInput);
    const directTree = renderOpenClaw(directEnvelope);
    expect(directTree.manualSteps.some((s) => s.includes('operator-run local model'))).toBe(true);
  });
});
