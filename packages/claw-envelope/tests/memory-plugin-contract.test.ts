import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateEnvelope } from '../src/generate';
import { renderOpenClaw } from '../src/renderers/openclaw';
import { handleAgentRequest, readAgentCredential } from '../../openclaw-infer-passthrough/src/agent-handler';

// Optional cross-repository checkout, pinned by the caller to plugin PR #207.
// Ordinary unit CI asserts the serialized contract without needing a sibling checkout.
const pluginRoot = process.env.IMAJIN_MEMORY_PLUGIN_SOURCE;
afterEach(() => vi.unstubAllGlobals());

describe.skipIf(!pluginRoot)('generated bundle against merged Imajin memory plugin', () => {
  it.each(['did:imajin:person', 'did:imajin:org'])('semantic vectors and keyword-only outages preserve effective owner %s', async ownerDid => {
    const plugin = await import(/* @vite-ignore */ `${pluginRoot}/src/memory-embeddings.ts`);
    const { AgentInferenceAuth } = await import(/* @vite-ignore */ `${pluginRoot}/src/inference-auth.ts`);
    const envelope = generateEnvelope({
      agentDid: 'did:imajin:box', ownerDid, handle: 'memory-box',
      intent: { brain: { placement: 'hosted', provider: 'unchanged-chat' }, scopes: [], busRoutes: [], purpose: 'Memory',
        memoryEmbeddings: { connector: 'openai', model: 'text-embedding-3-small' } },
    });
    const tree = renderOpenClaw(envelope);
    const document = JSON.parse(tree.files.find(file => file.relativePath === 'openclaw/openclaw.json')!.content);
    const config = document.plugins.entries.imajin.config;
    const before = JSON.stringify(document);
    expect(document.memory.search).toEqual(plugin.buildImajinMemorySearchConfig(config, config.memoryEmbeddings.main));
    const agentKey = generateKeyPairSync('ed25519');
    const kernelKey = generateKeyPairSync('ed25519');
    const identity = { config: config.agents.main, signer: {
      did: envelope.agentDid, signChallenge: async (message: string) => sign(null, Buffer.from(message), agentKey.privateKey).toString('hex'),
    } };
    let outage: number | 'unreachable' | undefined;
    const kernelCalls: Array<{ owner: string; model: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://kernel.test/infer/v1/embeddings');
      const headers = new Headers(init.headers);
      expect(headers.get('x-acting-as')).toBe(ownerDid);
      expect(headers.get('authorization')).not.toBe('Bearer imajin-local-proxy');
      if (outage === 'unreachable') throw new TypeError('unreachable');
      if (outage) return Response.json({ error: 'unavailable' }, { status: outage });
      const body = JSON.parse(String(init.body));
      kernelCalls.push({ owner: ownerDid, model: body.model });
      return Response.json({ data: body.input.map((text: string, index: number) => ({
        index, embedding: text.includes('orchard') || text.includes('harvest') ? [1, 0] : [0, 1],
      })), usage: { prompt_tokens: 4, total_tokens: 4 } });
    }));
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/auth/api/apps/token')) {
        const body = JSON.parse(String(init.body));
        expect(body.scope).toBe('infer:completions');
        expect(body.appDid).toBe(envelope.agentDid);
        expect(body.principalDid).toBe(envelope.agentDid);
        expect(verify(null, Buffer.from(`${body.appDid}:${body.principalDid}:${body.nonce}:${body.timestamp}`),
          agentKey.publicKey, Buffer.from(body.signature, 'hex'))).toBe(true);
        const unsigned = `${encode({ typ: 'app+jwt', alg: 'EdDSA' })}.${encode({
          azp: envelope.agentDid, sub: envelope.agentDid, aud: 'imajin:apps', exp: Math.floor(Date.now() / 1000) + 600,
        })}`;
        return Response.json({ token: `${unsigned}.${sign(null, Buffer.from(unsigned), kernelKey.privateKey).toString('base64url')}`,
          expiresIn: 600, scopes: ['infer:completions'] });
      }
      expect(url).toBe('http://127.0.0.1:8787/openai/v1/embeddings');
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const credential = readAgentCredential(headers, false);
      if ('status' in credential) throw new Error('Agent credential refused');
      const response = await handleAgentRequest('https://kernel.test', 1000, {
        endpoint: 'embeddings', credential, bodyText: String(init.body),
      });
      return new Response(response.body, { status: response.status, headers: response.headers });
    });
    const workspace = await mkdtemp(join(tmpdir(), 'provision-memory-contract-'));
    await writeFile(join(workspace, 'MEMORY.md'), 'The pear harvest is in autumn.\n');
    const auth = new AgentInferenceAuth('https://kernel.test', (id: string) => id === 'main' ? identity : undefined, fetcher);
    const deps = { auth, prepareIdentities: async () => {}, isActive: () => true,
      resolveAgentDir: () => '/agents/main', resolveWorkspace: () => workspace, fetcher };
    const adapter = plugin.createMemoryEmbeddingAdapter(config, deps);
    const created = await adapter.create({ config: document, agentDir: '/agents/main', ...document.memory.search });
    // Semantic relation with no lexical match: orchard -> harvest.
    expect(await created.provider.embed('orchard')).toEqual(await created.provider.embed('harvest'));
    expect(kernelCalls).toEqual(Array(2).fill({ owner: ownerDid, model: config.memoryEmbeddings.main.model }));
    const fallback = plugin.createMemorySearchFallback(config, deps, () => document);
    const event = { toolName: 'memory_search', args: { query: 'pear' }, result: { details: { unavailable: true, disabled: true } } };
    const ctx = { agentId: 'main', sessionKey: 'agent:main:test' };
    expect(await fallback({ ...event, result: { details: { results: [] } } }, ctx)).toBeUndefined();
    for (outage of [404, 'unreachable', 403] as const) {
      await expect(created.provider.embed('pear')).rejects.toThrow('keyword-only');
      const output = await fallback(event, ctx);
      expect(output.result.details).toMatchObject({ mode: 'keyword-only', results: [{ path: 'MEMORY.md' }] });
      expect(output.result.details.warning).toContain('Keyword-only');
      expect(output.result).not.toHaveProperty('isError');
    }
    expect(await fallback(event, { agentId: 'other', sessionKey: 'agent:other:test' })).toBeUndefined();
    expect(JSON.stringify(document)).toBe(before);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/auth/api/apps/token'))).toHaveLength(1);
  });
});
