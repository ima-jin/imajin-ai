import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), egress: vi.fn(), usage: vi.fn() }));
vi.mock('../completions/errors', () => ({ fetchUpstream: mocks.fetch }));
vi.mock('../usage-ledger', () => ({ recordInferenceUsage: mocks.usage }));
vi.mock('@/src/lib/kernel/egress-fetch', () => ({ egressSafeFetch: mocks.egress }));
import { forwardEmbeddings } from '../embeddings';
import type { ResolvedBrain } from '../brain';

const brain: ResolvedBrain = {
  connector: 'openai', provider: 'openai', credentialDid: 'did:imajin:org',
  actorDid: 'did:imajin:box', modelId: 'embedding-model',
  apiKey: randomUUID(), baseURL: 'https://api.openai.com/v1/',
};
const body = { model: brain.modelId, input: ['memory'] };
const vector = { data: [{ index: 0, embedding: [0.1, 0.2] }], usage: { prompt_tokens: 10, total_tokens: 10 } };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.fetch.mockImplementation(async () => Response.json(vector));
  mocks.egress.mockImplementation(async () => Response.json(vector));
});
describe('embeddings upstream and metering', () => {
  it('redacts a speaker key echoed by an embeddings provider before metering', async () => {
    mocks.fetch.mockResolvedValue(Response.json({ ...vector, id: brain.apiKey, diagnostic: brain.apiKey }));
    const response = await forwardEmbeddings({ ...brain, keySource: 'speaker_personal' }, body, {});
    expect(await response.text()).not.toContain(brain.apiKey);
    expect(JSON.stringify(mocks.usage.mock.calls)).not.toContain(brain.apiKey);
  });
  it('returns vectors and records the existing model resource owner, box actor and input tokens', async () => {
    const response = await forwardEmbeddings(brain, body, { sessionId: 'session', turnId: 'turn' });
    const returned = await response.json();
    expect(returned).toEqual(vector);
    expect(mocks.fetch).toHaveBeenCalledWith('openai', 'https://api.openai.com/v1/embeddings', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${brain.apiKey}` },
      body: JSON.stringify({ ...body, encoding_format: 'float' }),
    }, 30_000);
    expect(mocks.usage).toHaveBeenCalledTimes(1);
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({
      principalDid: brain.credentialDid, agentDid: brain.actorDid, provider: 'openai', model: body.model,
      tokensIn: 10, tokensOut: 0, sessionId: 'session', turnId: 'turn', metadata: { format: 'embeddings' },
    }));
    expect(JSON.stringify(returned)).not.toContain(brain.apiKey);
  });
  it('uses the invoking app when there is no resolved actor', async () => {
    await forwardEmbeddings({ ...brain, actorDid: undefined }, body, { agentDid: 'did:imajin:caller' });
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ agentDid: 'did:imajin:caller' }));
  });
  it('uses pinned egress for owner-controlled local destinations with no bearer', async () => {
    await forwardEmbeddings({ ...brain, connector: 'local', apiKey: '', pinnedIp: '203.0.113.1' }, body, {});
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.egress).toHaveBeenCalledWith(expect.any(String),
      expect.objectContaining({ headers: { 'Content-Type': 'application/json' } }),
      { connector: 'local', pinnedIp: '203.0.113.1', timeoutMs: 30_000 });
  });
  it.each([404, 503])('meters an unavailable route (%s) as a failed attempt without leaking upstream text', async status => {
    mocks.fetch.mockResolvedValue(Response.json({ error: brain.apiKey }, { status }));
    const response = await forwardEmbeddings(brain, body, {});
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: 'embeddings_unavailable' });
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', tokensIn: undefined }));
  });
  it.each([undefined, -1, '10', 1.2, Infinity])('does not invent input usage for invalid token counts (%s)', async count => {
    mocks.fetch.mockResolvedValue(Response.json({ usage: { prompt_tokens: count } }));
    await forwardEmbeddings(brain, body, {});
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ tokensIn: undefined }));
  });
  it('meters non-JSON successful responses with unknown usage', async () => {
    mocks.fetch.mockResolvedValue(new Response('not-json'));
    await forwardEmbeddings(brain, body, {});
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ tokensIn: undefined }));
  });
  it('retains explicit OpenRouter cost and upstream request id', async () => {
    mocks.fetch.mockResolvedValue(Response.json({ id: 'embedding-request', usage: { prompt_tokens: 10, cost: 0.0001 } }));
    await forwardEmbeddings({ ...brain, connector: 'openrouter' }, body, {});
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ explicitCostUsd: 0.0001, externalId: 'embedding-request' }));
  });
  it('rejects an absent endpoint before any request', async () => {
    await expect(forwardEmbeddings({ ...brain, baseURL: undefined }, body, {})).rejects.toThrow('endpoint unavailable');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
