import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), brain: vi.fn(), forward: vi.fn(), cap: vi.fn(), registration: vi.fn(), rate: vi.fn(),
}));
vi.mock('@/src/lib/inference/auth', () => ({ resolveInferenceAuth: mocks.auth }));
vi.mock('@/src/lib/inference/brain', () => ({ resolveBrain: mocks.brain }));
vi.mock('@/src/lib/inference/embeddings', () => ({ forwardEmbeddings: mocks.forward }));
vi.mock('@/src/lib/inference/spend-cap', () => ({ enforceSpendCap: mocks.cap }));
vi.mock('@/src/lib/kernel/connector-registry-store', () => ({
  readConnectorRegistration: mocks.registration,
  connectorRegistryId: (did: string, provider: string) => `${did}:${provider}`,
}));
vi.mock('@imajin/config', () => ({ rateLimit: mocks.rate, getClientIP: () => '127.0.0.1' }));
vi.mock('@/src/lib/kernel/cors', () => ({
  corsHeaders: () => ({ 'Access-Control-Allow-Origin': 'https://agent.test' }),
  corsOptions: () => new Response(null, { status: 204 }),
}));
vi.mock('@/src/lib/inference/brain-http-errors', () => ({
  mapBrainErrorToHttp: (error: Error) => error.message === 'cap' ? { status: 402, body: { error: 'spend_cap_exceeded' } } : undefined,
}));
vi.mock('@/src/lib/inference/completions/errors', () => ({ mapUpstreamErrorToHttp: () => undefined }));

import { POST, OPTIONS } from '../route';

const body = { model: 'embedding-model', input: ['remember this'] };
function request(value: unknown = body) {
  return { headers: new Headers({ 'x-imajin-session': 'session', 'x-imajin-turn': 'turn' }),
    json: async () => value } as Parameters<typeof POST>[0];
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.rate.mockReturnValue({ limited: false });
  mocks.auth.mockResolvedValue({ ok: true, context: { ownerDid: 'did:imajin:person', appDid: 'did:imajin:box' } });
  mocks.brain.mockResolvedValue({ modelId: body.model, connector: 'openai', credentialDid: 'did:imajin:person' });
  mocks.forward.mockImplementation(async () => Response.json({ data: [{ embedding: [0.1] }] }));
});

describe('embeddings route', () => {
  it('serves CORS preflight', async () => expect((await OPTIONS()).status).toBe(204));
  it('limits requests before authentication', async () => {
    mocks.rate.mockReturnValue({ limited: true, retryAfter: 10 });
    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('10');
    expect(mocks.auth).not.toHaveBeenCalled();
  });
  it('threads a speaker reference to the canonical turn resolver', async () => {
    const caller = { actorDid: 'did:imajin:bot', actingAs: 'did:imajin:org' };
    mocks.auth.mockResolvedValue({ ok: true, context: { ownerDid: caller.actingAs, caller } });
    await POST(request({ ...body, turnSpeakerReference: 'msg_prompt' }));
    expect(mocks.brain).toHaveBeenCalledWith(expect.objectContaining({
      caller, turn: { reference: 'msg_prompt' },
    }), expect.anything());
  });
  it.each([401, 403])('denies auth/scope/acting-as failures (%s) before credential resolution', async status => {
    mocks.auth.mockResolvedValue({ ok: false, error: 'denied', status });
    expect((await POST(request())).status).toBe(status);
    expect(mocks.brain).not.toHaveBeenCalled();
    expect(mocks.forward).not.toHaveBeenCalled();
  });
  it.each(['did:imajin:person', 'did:imajin:org'])('uses the verified effective identity and existing model budget for %s', async ownerDid => {
    const context = { ownerDid, appDid: 'did:imajin:box', caller: { actorDid: 'did:imajin:person', actingAs: ownerDid } };
    mocks.auth.mockResolvedValue({ ok: true, context });
    mocks.brain.mockResolvedValue({ credentialDid: ownerDid, connector: 'openai', modelId: body.model });
    mocks.registration.mockResolvedValue({ id: 'existing-budget', spendCap: { amount: 5 } });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://agent.test');
    expect(await response.json()).toEqual({ data: [{ embedding: [0.1] }] });
    expect(mocks.auth).toHaveBeenCalledWith(expect.anything(), 'infer:completions');
    expect(mocks.brain).toHaveBeenCalledWith({ ...context, turn: { reference: null } }, expect.objectContaining({ model: body.model }));
    expect(mocks.registration).toHaveBeenCalledWith(ownerDid, 'openai');
    expect(mocks.cap).toHaveBeenCalledWith('existing-budget', { amount: 5 });
    expect(mocks.forward).toHaveBeenCalledWith(expect.objectContaining({ credentialDid: ownerDid }), body,
      expect.objectContaining({ agentDid: 'did:imajin:box', sessionId: 'session', turnId: 'turn' }));
  });
  it('uses the canonical connector budget id without a registry row', async () => {
    await POST(request());
    expect(mocks.cap).toHaveBeenCalledWith('did:imajin:person:openai', undefined);
  });
  it('does not dispatch when the existing model budget is exhausted', async () => {
    mocks.cap.mockRejectedValue(new Error('cap'));
    expect((await POST(request())).status).toBe(402);
    expect(mocks.forward).not.toHaveBeenCalled();
  });
  it('does not substitute a chat model when embeddings are not available', async () => {
    mocks.brain.mockResolvedValue({ modelId: 'chat-model' });
    const response = await POST(request());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'embeddings_model_unavailable' });
    expect(mocks.cap).not.toHaveBeenCalled();
    expect(mocks.forward).not.toHaveBeenCalled();
  });
  it('accepts one string input', async () => {
    expect((await POST(request({ ...body, input: 'memory' }))).status).toBe(200);
  });
  it.each([
    null, [], {}, { ...body, model: '' }, { ...body, model: ' ' }, { ...body, model: 1 },
    { ...body, model: 'a'.repeat(257) }, { ...body, input: '' }, { ...body, input: ' ' },
    { ...body, input: [] }, { ...body, input: [1] }, { ...body, input: ['valid', null] },
    { ...body, input: Array(2049).fill('memory') }, { ...body, input: 'x'.repeat(1_000_000) },
    { ...body, input: 'é'.repeat(500_000) },
  ])('rejects invalid model/input rule case %#', async value => {
    expect((await POST(request(value))).status).toBe(400);
    expect(mocks.brain).not.toHaveBeenCalled();
  });
  it('rejects invalid JSON', async () => {
    const req = request();
    req.json = async () => { throw new SyntaxError(); };
    expect((await POST(req)).status).toBe(400);
  });
  it('does not leak pipeline exception details', async () => {
    mocks.forward.mockRejectedValue(new Error('private upstream diagnostic'));
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'embeddings_unavailable' });
  });
});
