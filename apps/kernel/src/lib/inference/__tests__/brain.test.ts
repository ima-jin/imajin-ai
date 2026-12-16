import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mocks ──────────────────────────────────────────────────────────────────

const { mockLoadGemini, mockLoadAnthropic, mockLoadXai, mockLoadOpenai, mockLoadMoonshot, mockLoadZai, mockLoadLocal, mockLoadOpenrouter } = vi.hoisted(() => ({
  mockLoadGemini: vi.fn(),
  mockLoadAnthropic: vi.fn(),
  mockLoadXai: vi.fn(),
  mockLoadOpenai: vi.fn(),
  mockLoadMoonshot: vi.fn(),
  mockLoadZai: vi.fn(),
  mockLoadLocal: vi.fn(),
  mockLoadOpenrouter: vi.fn(),
}));

vi.mock('@/src/lib/gemini/connector', () => ({
  loadGeminiCredentials: mockLoadGemini,
}));

vi.mock('@/src/lib/anthropic/connector', () => ({
  loadAnthropicCredentials: mockLoadAnthropic,
  ANTHROPIC_BASE_URL: 'https://api.anthropic.com/v1',
}));

vi.mock('@/src/lib/xai/connector', () => ({
  loadXaiCredentials: mockLoadXai,
  XAI_BASE_URL: 'https://api.x.ai/v1',
}));

vi.mock('@/src/lib/openai/connector', () => ({
  loadOpenaiCredentials: mockLoadOpenai,
  OPENAI_BASE_URL: 'https://api.openai.com/v1',
}));

vi.mock('@/src/lib/moonshot/connector', () => ({
  loadMoonshotCredentials: mockLoadMoonshot,
  MOONSHOT_BASE_URL: 'https://api.moonshot.ai/v1',
}));

vi.mock('@/src/lib/zai/connector', () => ({
  loadZaiCredentials: mockLoadZai,
  ZAI_BASE_URL: 'https://api.z.ai/api/paas/v4',
}));

vi.mock('@/src/lib/local/connector', () => ({
  loadLocalCredentials: mockLoadLocal,
}));

vi.mock('@/src/lib/openrouter/connector', () => ({
  loadOpenrouterCredentials: mockLoadOpenrouter,
  OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
}));

const { mockBrainWarn } = vi.hoisted(() => ({ mockBrainWarn: vi.fn() }));
vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: mockBrainWarn, error: vi.fn() }),
}));

// Mock the DB lookup for app registrant DID
const { mockDbSelect } = vi.hoisted(() => {
  const mockDbSelect = vi.fn();
  return { mockDbSelect };
});
vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ col, val }),
}));

vi.mock('@/src/db', () => ({
  db: {
    select: (...args: unknown[]) => ({
      from: () => ({
        where: () => ({
          limit: () => mockDbSelect(),
        }),
      }),
    }),
  },
  registryApps: { appDid: 'app_did', ownerDid: 'owner_did' },
}));

// ─── Subject ────────────────────────────────────────────────────────────────

import { resolveBrain, listBrainConnectors, listUsableBrains, listUsableModels, NoBrainSealedError, NoModelSelectedError } from '../brain';
import { forwardOpenAiCompatible } from '../completions/openai-compatible-adapter';

const { mockRecordUsage, mockEgressSafeFetch } = vi.hoisted(() => ({
  mockRecordUsage: vi.fn(),
  mockEgressSafeFetch: vi.fn(),
}));
vi.mock('../usage-ledger', () => ({ recordInferenceUsage: mockRecordUsage }));
vi.mock('@/src/lib/kernel/egress-fetch', () => ({ egressSafeFetch: mockEgressSafeFetch }));

const OWNER = 'did:imajin:farmer';
const APP = 'did:imajin:agrifortress';
const GEMINI_KEY = 'AIzaSy-GEMINI-SEALED';
const ANTHROPIC_KEY = 'sk-ant-SEALED';
const XAI_KEY = 'xai-SEALED';
const OPENAI_KEY = 'sk-SEALED';
const MOONSHOT_KEY = 'sk-moonshot-SEALED';
const ZAI_KEY = 'zai-SEALED';
const OPENROUTER_KEY = 'sk-or-SEALED';
const APP_KEY = 'AIzaSy-APP-SEALED';

beforeEach(() => {
  // resetAllMocks, not clearAllMocks: resolution short-circuits on the first
  // sealed connector, so a test that seals Gemini leaves its queued Anthropic
  // `mockResolvedValueOnce` unconsumed. clearAllMocks keeps those queues, which
  // then satisfy a later test that expects nothing to be sealed.
  vi.resetAllMocks();
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ data: [] })));
  mockLoadGemini.mockResolvedValue(undefined);
  mockLoadAnthropic.mockResolvedValue(undefined);
  mockLoadXai.mockResolvedValue(undefined);
  mockLoadOpenai.mockResolvedValue(undefined);
  mockLoadMoonshot.mockResolvedValue(undefined);
  mockLoadZai.mockResolvedValue(undefined);
  mockLoadLocal.mockResolvedValue(undefined);
  mockLoadOpenrouter.mockResolvedValue(undefined);
  // Default: no app registrant found (no parent org DID)
  mockDbSelect.mockResolvedValue([]);
});

afterEach(() => vi.unstubAllGlobals());

describe('usable picker catalogs (#3027)', () => {
  function serveCatalogs() {
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).includes('api.moonshot.ai')) {
        return Response.json({ data: [{ id: 'kimi-k3' }, { id: 'kimi-k2.7-code' }, { id: 'kimi-k2.7-code' }] });
      }
      return Response.json({ data: [{ id: 'grok-picked' }, { id: 'grok-other' }] });
    });
  }

  it('lists full pickers only for usable granted cards and marks precisely the picked entries', async () => {
    mockLoadAnthropic.mockResolvedValue({ apiKey: 'fixture' }); // sealed but modelless
    mockLoadXai.mockResolvedValue({ apiKey: 'fixture', modelId: 'grok-picked' });
    mockLoadMoonshot.mockResolvedValue({ apiKey: 'fixture', modelId: 'kimi-k3' });
    serveCatalogs();

    const models = await listUsableModels(OWNER);

    expect(models.map(({ modelId, connector, picked }) => ({ modelId, connector, picked }))).toEqual([
      { modelId: 'grok-picked', connector: 'xai', picked: true },
      { modelId: 'grok-other', connector: 'xai', picked: false },
      { modelId: 'kimi-k3', connector: 'moonshot', picked: true },
      { modelId: 'kimi-k2.7-code', connector: 'moonshot', picked: false },
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(models.some((model) => ['anthropic', 'openai'].includes(model.connector))).toBe(false);
  });

  it('does not fetch any catalog for unsealed, ungranted or modelless cards', async () => {
    mockLoadGemini.mockResolvedValue({ apiKey: 'fixture' });
    expect(await listUsableModels(OWNER)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    await expect(resolveBrain(OWNER, { model: 'imajin/foreign-model' })).rejects.toBeInstanceOf(NoModelSelectedError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('resolves every listed bare or imajin ref through the advertised credential', async () => {
    mockLoadXai.mockResolvedValue({ apiKey: 'fixture', modelId: 'grok-picked' });
    mockLoadMoonshot.mockResolvedValue({ apiKey: 'fixture', modelId: 'kimi-k3' });
    serveCatalogs();
    for (const row of await listUsableModels(OWNER)) {
      for (const ref of [row.modelId, `imajin/${row.modelId}`]) {
        expect(await resolveBrain(OWNER, { model: ref })).toMatchObject({
          connector: row.connector, credentialDid: row.credentialDid, modelId: row.modelId,
        });
      }
    }
  });

  it('meters a non-picked listed Moonshot model rather than the earlier sealed xAI card', async () => {
    mockLoadXai.mockResolvedValue({ apiKey: 'fixture', modelId: 'grok-picked' });
    mockLoadMoonshot.mockResolvedValue({ apiKey: 'fixture', modelId: 'kimi-k3' });
    serveCatalogs();
    const listed = (await listUsableModels(OWNER)).find((row) => row.modelId === 'kimi-k2.7-code')!;
    const brain = await resolveBrain(OWNER, { model: `imajin/${listed.modelId}` });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      id: 'completion-fixture', choices: [], usage: { prompt_tokens: 123, completion_tokens: 45 },
    }));

    const response = await forwardOpenAiCompatible(brain, { model: listed.modelId, messages: [] }, { sessionId: 'fixture-session' });

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenLastCalledWith('https://api.moonshot.ai/v1/chat/completions', expect.objectContaining({
      body: JSON.stringify({ model: 'kimi-k2.7-code', messages: [] }),
    }));
    expect(mockRecordUsage).toHaveBeenCalledOnce();
    expect(mockRecordUsage).toHaveBeenCalledWith(expect.objectContaining({
      principalDid: OWNER, provider: 'moonshot', model: listed.modelId,
      tokensIn: 123, tokensOut: 45, sessionId: 'fixture-session',
    }));
  });

  it('keeps picked-match priority when catalogs overlap, otherwise uses walk order', async () => {
    mockLoadXai.mockResolvedValue({ apiKey: 'fixture', modelId: 'x-picked' });
    mockLoadMoonshot.mockResolvedValue({ apiKey: 'fixture', modelId: 'shared' });
    vi.mocked(fetch).mockImplementation(async () => Response.json({ data: [{ id: 'shared' }, { id: 'other' }] }));
    const models = await listUsableModels(OWNER);
    expect(models.filter((row) => row.modelId === 'shared')).toEqual([
      expect.objectContaining({ connector: 'moonshot', picked: true }),
    ]);
    expect(models.find((row) => row.modelId === 'other')?.connector).toBe('xai');
    expect((await resolveBrain(OWNER, { model: 'shared' })).connector).toBe('moonshot');
    expect((await resolveBrain(OWNER, { model: 'other' })).connector).toBe('xai');
  });

  it('retains the registrant card catalog even when its picked model duplicates the owner pick', async () => {
    const ORG = 'did:imajin:org';
    mockDbSelect.mockResolvedValue([{ ownerDid: ORG }]);
    mockLoadMoonshot.mockImplementation(async (did) =>
      did === APP ? undefined : { apiKey: did, modelId: 'shared' });
    vi.mocked(fetch).mockImplementation(async (_url, init) => Response.json({
      data: [{ id: init?.headers && (init.headers as Record<string, string>).Authorization === `Bearer ${ORG}` ? 'org-only' : 'owner-only' }],
    }));
    const context = { ownerDid: OWNER, appDid: APP };
    const models = await listUsableModels(context);
    expect(models.find((row) => row.modelId === 'shared')?.credentialDid).toBe(OWNER);
    expect(models.find((row) => row.modelId === 'org-only')?.credentialDid).toBe(ORG);
    expect(await resolveBrain(context, { model: 'org-only' })).toMatchObject({ credentialDid: ORG, modelId: 'org-only' });
  });

  it('respects connector restrictions even when another sealed picker has the requested id', async () => {
    mockLoadXai.mockResolvedValue({ apiKey: 'fixture', modelId: 'grok-picked' });
    mockLoadMoonshot.mockResolvedValue({ apiKey: 'fixture', modelId: 'kimi-k3' });
    serveCatalogs();
    expect(await resolveBrain(OWNER, { connectors: ['xai'], model: 'kimi-k2.7-code' })).toMatchObject({
      connector: 'xai', modelId: 'grok-picked',
    });
    expect(mockLoadMoonshot).not.toHaveBeenCalled();
  });
});

// ─── Resolution order ───────────────────────────────────────────────────────

describe('resolveBrain — connection-first resolution (#1621)', () => {
  it('resolves the sealed Gemini connection as an OpenAI-compatible brain', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' });

    const brain = await resolveBrain(OWNER);

    expect(brain).toEqual({
      connector: 'gemini',
      credentialDid: OWNER,
      provider: 'openai',
      modelId: 'gemini-3.6-flash',
      apiKey: GEMINI_KEY,
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    });
    expect(mockLoadGemini).toHaveBeenCalledWith(OWNER);
  });

  it('falls through to Anthropic when no Gemini connection is sealed', async () => {
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    const brain = await resolveBrain(OWNER);

    expect(brain).toEqual({
      connector: 'anthropic',
      credentialDid: OWNER,
      provider: 'anthropic',
      modelId: 'claude-opus-4-6',
      apiKey: ANTHROPIC_KEY,
    });
    expect(mockLoadGemini).toHaveBeenCalledWith(OWNER);
    expect(mockLoadAnthropic).toHaveBeenCalledWith(OWNER);
  });

  it('prefers the first sealed connector and does not consult later ones', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' });
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY });

    const brain = await resolveBrain(OWNER);

    expect(brain.connector).toBe('gemini');
    expect(mockLoadAnthropic).not.toHaveBeenCalled();
  });

  it('resolves per-DID for the acting identity, not a shared credential', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' });
    await resolveBrain('did:imajin:alice');

    mockLoadGemini.mockResolvedValueOnce({ apiKey: 'other-key', modelId: 'gemini-3.6-flash' });
    await resolveBrain('did:imajin:bob');

    expect(mockLoadGemini).toHaveBeenNthCalledWith(1, 'did:imajin:alice');
    expect(mockLoadGemini).toHaveBeenNthCalledWith(2, 'did:imajin:bob');
  });
});

// ─── Whose card pays (#1624) ────────────────────────────────────────────────

describe('resolveBrain — owner then app/org DID', () => {
  /**
   * The walk is DID-major and owner-first on purpose: a human's own sealed brain
   * must outrank the app's, so an app can never quietly displace the credential
   * a user chose. Only if the owner has sealed nothing does the app subsidise.
   */
  it('prefers the owner\'s own card over the app\'s', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' });

    const brain = await resolveBrain({ ownerDid: OWNER, appDid: APP });

    expect(brain.credentialDid).toBe(OWNER);
    expect(brain.apiKey).toBe(GEMINI_KEY);
    expect(mockLoadGemini).toHaveBeenCalledTimes(1);
    expect(mockLoadGemini).toHaveBeenCalledWith(OWNER);
  });

  it('falls back to the app/org card when the owner has sealed nothing', async () => {
    mockLoadGemini
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ apiKey: APP_KEY, baseUrl: 'https://app.example/openai', modelId: 'gemini-3.6-flash' });

    const brain = await resolveBrain({ ownerDid: OWNER, appDid: APP });

    expect(brain).toEqual({
      connector: 'gemini',
      credentialDid: APP,
      provider: 'openai',
      modelId: 'gemini-3.6-flash',
      apiKey: APP_KEY,
      baseURL: 'https://app.example/openai',
    });
    expect(mockLoadGemini).toHaveBeenNthCalledWith(1, OWNER);
    expect(mockLoadGemini).toHaveBeenNthCalledWith(2, APP);
  });

  it('exhausts every connector for the owner before trying the app', async () => {
    mockLoadAnthropic
      .mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' })
      .mockResolvedValueOnce({ apiKey: 'app-anthropic-key', modelId: 'claude-opus-4-6' });

    const brain = await resolveBrain({ ownerDid: OWNER, appDid: APP });

    // Owner's Anthropic beats the app's Gemini: DID-major, not connector-major.
    expect(brain.credentialDid).toBe(OWNER);
    expect(brain.connector).toBe('anthropic');
  });

  it('checks a DID only once when owner and app are the same', async () => {
    await resolveBrain({ ownerDid: OWNER, appDid: OWNER }).catch(() => undefined);

    expect(mockLoadGemini).toHaveBeenCalledTimes(1);
    expect(mockLoadAnthropic).toHaveBeenCalledTimes(1);
  });

  it('treats a bare string as the owner DID, with no app subsidy', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' });

    const brain = await resolveBrain(OWNER);

    expect(brain.credentialDid).toBe(OWNER);
    expect(mockLoadGemini).toHaveBeenCalledTimes(1);
  });

  it('resolves from the app alone when no owner DID is supplied', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: APP_KEY, modelId: 'gemini-3.6-flash' });

    const brain = await resolveBrain({ appDid: APP });

    expect(brain.credentialDid).toBe(APP);
    expect(mockLoadGemini).toHaveBeenCalledWith(APP);
  });
});

// ─── Gemini has no hardcoded default model (#1769) ────────────────────

describe('resolveBrain — fails closed when a connected connector has no model selected (#1769)', () => {
  /**
   * Gemini deliberately carries no `defaultModelId`: Google retires/renames
   * model ids often enough that a hardcoded fallback goes stale silently —
   * gemini-2.0-flash was shut down while still hardcoded (#1764). The owner
   * must pick a live model from GET /gemini/api/models. Anthropic joins this
   * contract too as of #1953 — see below.
   */
  it('throws NoModelSelectedError when the sealed Gemini key has no modelId', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY });

    await expect(resolveBrain(OWNER)).rejects.toBeInstanceOf(NoModelSelectedError);
  });

  it('names the connector and its token route in the error, without the key', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY });

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoModelSelectedError);

    expect(err.message).toContain('Gemini');
    expect(err.message).toContain('/gemini/api/token');
    expect(err.message).not.toContain(GEMINI_KEY);
    expect(JSON.stringify(err.failures)).not.toContain(GEMINI_KEY);
    expect(JSON.stringify(mockBrainWarn.mock.calls)).not.toContain(GEMINI_KEY);
  });

  /**
   * #2195 revises this: a sealed-but-modelless card used to abort the whole
   * walk (`NoModelSelectedError` thrown the instant Gemini resolved with no
   * model), starving every later connector of a look even on the SAME DID.
   * Now it is skipped and recorded, and the walk keeps going.
   */
  it('falls through to a healthy Anthropic connector when Gemini is sealed but has no model chosen (#2195)', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY });
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    const brain = await resolveBrain(OWNER);

    expect(brain.connector).toBe('anthropic');
    expect(mockLoadAnthropic).toHaveBeenCalledWith(OWNER);
  });

  it('resolves fine once a modelId is sealed alongside the key', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' });

    const brain = await resolveBrain(OWNER);

    expect(brain.modelId).toBe('gemini-3.6-flash');
  });

  /**
   * The #1953 decision, applied to Anthropic: no `defaultModelId` (#1769
   * precedent). Anthropic used to be the one exception — this used to carry
   * the hardcoded `claude-sonnet-4-20250514` snapshot — and #1953 closes
   * that gap so a sealed Anthropic key with no model chosen fails closed
   * the same way every other connector's does.
   */
  it('fails closed with NoModelSelectedError when no model is sealed on the Anthropic card (#1953)', async () => {
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY });

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoModelSelectedError);

    expect(err).toBeInstanceOf(NoModelSelectedError);
    expect(err.message).toContain('/anthropic/api/token');
    expect(err.message).not.toContain(ANTHROPIC_KEY);
  });
});

// ─── The owner's sealed model choice ───────────────────────────────

describe('resolveBrain — app registrant org DID walk', () => {
  const ORG = 'did:imajin:agrifortress-org';

  it('walks up to the app registrant org DID when owner and app have no key', async () => {
    // Gemini key sealed on the org DID (3rd hop), not user or app
    mockLoadGemini.mockImplementation(async (did: string) =>
      did === ORG ? { apiKey: 'AIzaSy-ORG-KEY', modelId: 'gemini-3.6-flash' } : undefined,
    );
    mockDbSelect.mockResolvedValueOnce([{ ownerDid: ORG }]);

    const brain = await resolveBrain({ ownerDid: OWNER, appDid: APP });

    expect(brain.credentialDid).toBe(ORG);
    expect(brain.apiKey).toBe('AIzaSy-ORG-KEY');
    expect(brain.connector).toBe('gemini');
  });

  it('owner key still wins over org key', async () => {
    mockLoadGemini.mockImplementation(async (did: string) =>
      did === OWNER
        ? { apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' }
        : did === ORG ? { apiKey: 'AIzaSy-ORG-KEY', modelId: 'gemini-3.6-flash' } : undefined,
    );
    mockDbSelect.mockResolvedValueOnce([{ ownerDid: ORG }]);

    const brain = await resolveBrain({ ownerDid: OWNER, appDid: APP });

    expect(brain.credentialDid).toBe(OWNER);
    expect(brain.apiKey).toBe(GEMINI_KEY);
  });

  it('dedupes the registrant DID when it equals the owner', async () => {
    mockLoadGemini.mockResolvedValue(undefined);
    mockDbSelect.mockResolvedValueOnce([{ ownerDid: OWNER }]);

    await resolveBrain({ ownerDid: OWNER, appDid: APP }).catch(() => undefined);

    // Gemini should only be probed twice (owner + app), not three times
    expect(mockLoadGemini).toHaveBeenCalledTimes(2);
  });

  it('skips the registrant hop gracefully when the app is not in the registry', async () => {
    mockDbSelect.mockResolvedValueOnce([]);

    await expect(resolveBrain({ ownerDid: OWNER, appDid: APP })).rejects.toThrow(NoBrainSealedError);
  });
});

describe('resolveBrain — sealing a key is choosing a model', () => {
  it('uses the sealed modelId over the connector default', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-2.5-pro' });

    expect((await resolveBrain(OWNER)).modelId).toBe('gemini-2.5-pro');
  });

  it('uses the sealed baseUrl over the connector default', async () => {
    mockLoadGemini.mockResolvedValueOnce({
      apiKey: GEMINI_KEY,
      baseUrl: 'https://my-gateway.example/openai',
      modelId: 'gemini-3.6-flash',
    });

    expect((await resolveBrain(OWNER)).baseURL).toBe('https://my-gateway.example/openai');
  });

  it('lets an Anthropic owner pick their Claude model', async () => {
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-20250514' });

    const brain = await resolveBrain(OWNER);

    expect(brain.modelId).toBe('claude-opus-4-20250514');
    expect(brain.provider).toBe('anthropic');
  });

  it('omits baseURL for Anthropic when none is sealed, leaving the SDK default', async () => {
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    expect(await resolveBrain(OWNER)).not.toHaveProperty('baseURL');
  });
});

// ─── Fail closed ────────────────────────────────────────────────────────────

describe('resolveBrain — fail closed with no env fallback', () => {
  /**
   * The whole point of #1621: the kernel brings no brain. Env keys are being
   * removed, so a stray GEMINI_API_KEY / ANTHROPIC_API_KEY in the process must
   * NOT satisfy resolution — otherwise a user's inference silently runs on a
   * shared node credential.
   */
  it('throws even when env API keys are present', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'env-gemini-key');
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-anthropic-key');
    vi.stubEnv('OPENAI_API_KEY', 'env-openai-key');

    await expect(resolveBrain(OWNER)).rejects.toBeInstanceOf(NoBrainSealedError);

    vi.unstubAllEnvs();
  });

  it('names every available connector and its scope so the error is actionable', async () => {
    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err).toBeInstanceOf(NoBrainSealedError);
    expect(err.message).toContain('inference_no_brain');
    expect(err.message).toContain(OWNER);
    expect(err.message).toContain('gemini:infer');
    expect(err.message).toContain('/gemini/api/token');
    expect(err.message).toContain('anthropic:infer');
    expect(err.message).toContain('/anthropic/api/token');
  });

  it('reports every DID it tried, so a failed app subsidy is visible', async () => {
    const err = await resolveBrain({ ownerDid: OWNER, appDid: APP })
      .catch((e: unknown) => e as NoBrainSealedError);

    expect(err.triedDids).toEqual([OWNER, APP]);
    expect(err.message).toContain(OWNER);
    expect(err.message).toContain(APP);
  });

  it('carries the available connector ids for programmatic callers', async () => {
    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err.availableConnectors).toEqual(['gemini', 'anthropic', 'xai', 'openai', 'moonshot', 'zai', 'local', 'openrouter']);
    expect(err.triedDids).toEqual([OWNER]);
  });

  it('fails closed rather than resolving when no DID is supplied at all', async () => {
    const err = await resolveBrain({}).catch((e: unknown) => e as NoBrainSealedError);

    expect(err).toBeInstanceOf(NoBrainSealedError);
    expect(err.triedDids).toEqual([]);
    expect(mockLoadGemini).not.toHaveBeenCalled();
  });

  it('never puts a credential in the error message', async () => {
    const err = await resolveBrain(OWNER).catch((e: unknown) => e as Error);

    expect(err.message).not.toContain(GEMINI_KEY);
    expect(err.message).not.toContain(ANTHROPIC_KEY);
  });

  it('reports connector probe failures on the error rather than swallowing them', async () => {
    mockLoadGemini.mockRejectedValueOnce(new Error('vault integrity failure'));

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err).toBeInstanceOf(NoBrainSealedError);
    expect(err.failures).toEqual([
      { connector: 'gemini', credentialDid: OWNER, cause: 'credential_probe_failed' },
    ]);
  });
});

// ─── One bad card does not take the others down (#1637) ─────────────────────

describe('resolveBrain — a throwing connector is skipped, not fatal', () => {
  /**
   * The #1637 failure in one test: Gemini is first in BRAIN_CONNECTORS, and under
   * Tier 1 its sealed-but-ungranted key made `loadCredentials` throw. That escaped
   * resolution entirely, so a healthy Anthropic key was never reached and ALL
   * inference for the DID went down.
   */
  it('falls through to a healthy connector when an earlier one throws', async () => {
    mockLoadGemini.mockRejectedValueOnce(new Error('gemini_credential_pending'));
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    const brain = await resolveBrain(OWNER);

    expect(brain.connector).toBe('anthropic');
    expect(brain.apiKey).toBe(ANTHROPIC_KEY);
  });

  it('keeps walking to the app/org DID when the owner\'s card throws', async () => {
    mockLoadGemini
      .mockRejectedValueOnce(new Error('vault unavailable'))
      .mockResolvedValueOnce({ apiKey: APP_KEY, modelId: 'gemini-3.6-flash' });

    const brain = await resolveBrain({ ownerDid: OWNER, appDid: APP });

    expect(brain.credentialDid).toBe(APP);
    expect(brain.apiKey).toBe(APP_KEY);
  });

  it('still fails closed when every connector throws', async () => {
    mockLoadGemini.mockRejectedValue(new Error('gemini boom'));
    mockLoadAnthropic.mockRejectedValue(new Error('anthropic boom'));
    mockLoadXai.mockRejectedValue(new Error('xai boom'));
    mockLoadOpenai.mockRejectedValue(new Error('openai boom'));
    mockLoadMoonshot.mockRejectedValue(new Error('moonshot boom'));
    mockLoadZai.mockRejectedValue(new Error('zai boom'));
    mockLoadLocal.mockRejectedValue(new Error('local boom'));
    mockLoadOpenrouter.mockRejectedValue(new Error('openrouter boom'));

    const err = await resolveBrain({ ownerDid: OWNER, appDid: APP })
      .catch((e: unknown) => e as NoBrainSealedError);

    expect(err).toBeInstanceOf(NoBrainSealedError);
    // Every (DID, connector) pair was attempted, and each failure is recorded.
    expect(err.failures.map((f) => `${f.credentialDid}/${f.connector}`)).toEqual([
      `${OWNER}/gemini`,
      `${OWNER}/anthropic`,
      `${OWNER}/xai`,
      `${OWNER}/openai`,
      `${OWNER}/moonshot`,
      `${OWNER}/zai`,
      `${OWNER}/local`,
      `${OWNER}/openrouter`,
      `${APP}/gemini`,
      `${APP}/anthropic`,
      `${APP}/xai`,
      `${APP}/openai`,
      `${APP}/moonshot`,
      `${APP}/zai`,
      `${APP}/local`,
      `${APP}/openrouter`,
    ]);
  });

  it('says the walk was degraded without embedding the underlying error', async () => {
    mockLoadGemini.mockRejectedValueOnce(new Error(`vault said ${GEMINI_KEY}`));

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err.message).toContain('1 connector probe(s) failed');
    // A vault/provider message can carry the value being read; neither error
    // metadata nor captured logs may retain it.
    expect(err.message).not.toContain(GEMINI_KEY);
    expect(JSON.stringify(err.failures)).not.toContain(GEMINI_KEY);
    expect(JSON.stringify(mockBrainWarn.mock.calls)).not.toContain(GEMINI_KEY);
  });

  it('records no failures when the DIDs simply have nothing sealed', async () => {
    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err.failures).toEqual([]);
    expect(err.message).not.toContain('probe(s) failed');
  });
});

// ─── Restricting the walk to specific connectors (#1959) ────────────────────

describe('resolveBrain — connectors option restricts the walk (#1959)', () => {
  /**
   * The Anthropic Messages raw passthrough (#1959) speaks exactly one wire
   * format, so it must never resolve a brain it cannot forward to.
   */
  it('only walks the named connector, skipping an earlier-sealed one', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' });
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    const brain = await resolveBrain(OWNER, { connectors: ['anthropic'] });

    expect(brain.connector).toBe('anthropic');
    expect(mockLoadGemini).not.toHaveBeenCalled();
  });

  it('fails closed with NoBrainSealedError naming only the restricted connector, even when a different connector is sealed', async () => {
    mockLoadXai.mockResolvedValueOnce({ apiKey: XAI_KEY, modelId: 'grok-4' });

    const err = await resolveBrain(OWNER, { connectors: ['anthropic'] }).catch((e: unknown) => e as NoBrainSealedError);

    expect(err).toBeInstanceOf(NoBrainSealedError);
    expect(err.availableConnectors).toEqual(['anthropic']);
    expect(err.message).toContain('anthropic:infer');
    expect(err.message).not.toContain('xai:infer');
    expect(mockLoadXai).not.toHaveBeenCalled();
  });

  it('still walks owner then app/org DIDs, narrowed to the restricted connector', async () => {
    mockLoadAnthropic
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ apiKey: 'app-anthropic-key', modelId: 'claude-opus-4-6' });

    const brain = await resolveBrain({ ownerDid: OWNER, appDid: APP }, { connectors: ['anthropic'] });

    expect(brain.credentialDid).toBe(APP);
    expect(mockLoadGemini).not.toHaveBeenCalled();
  });

  it('walks every connector when no restriction is given, unchanged from before #1959', async () => {
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    const brain = await resolveBrain(OWNER);

    expect(brain.connector).toBe('anthropic');
    expect(mockLoadGemini).toHaveBeenCalledWith(OWNER);
  });
});

// ─── The table is the source of truth ───────────────────────────────────────

describe('listBrainConnectors', () => {
  it('reports the brain connectors in resolution order', () => {
    expect(listBrainConnectors()).toEqual(['gemini', 'anthropic', 'xai', 'openai', 'moonshot', 'zai', 'local', 'openrouter']);
  });
});

// ─── xAI (#1924) ────────────────────────────────────────────────────────────

describe('resolveBrain — the xAI card (#1924)', () => {
  /**
   * xAI speaks the OpenAI-compatible surface, so the resolved brain must name
   * the `openai` adapter pointed at api.x.ai — not a new provider. Getting this
   * wrong fails at `getModel()` with "Unknown provider", well after resolution.
   */
  it('resolves as an OpenAI-compatible brain pointed at xAI', async () => {
    mockLoadXai.mockResolvedValueOnce({ apiKey: XAI_KEY, modelId: 'grok-4' });

    const brain = await resolveBrain(OWNER);

    expect(brain).toEqual({
      connector: 'xai',
      credentialDid: OWNER,
      provider: 'openai',
      modelId: 'grok-4',
      apiKey: XAI_KEY,
      baseURL: 'https://api.x.ai/v1',
    });
  });

  /**
   * The #1769 decision, applied to a third provider: no `defaultModelId`, so a
   * sealed key with no model chosen fails closed with "pick a model" instead of
   * silently running whichever Grok id was hardcoded when this shipped.
   */
  it('fails closed with NoModelSelectedError when no model is sealed', async () => {
    mockLoadXai.mockResolvedValueOnce({ apiKey: XAI_KEY });

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoModelSelectedError);

    expect(err).toBeInstanceOf(NoModelSelectedError);
    expect(err.message).toContain('/xai/api/token');
    expect(err.message).not.toContain(XAI_KEY);
  });

  /**
   * Appended, not inserted: the table's order IS resolution priority, so an
   * existing dual-sealed DID must keep the brain it already had.
   */
  it('does not displace an earlier sealed connector', async () => {
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });
    mockLoadXai.mockResolvedValueOnce({ apiKey: XAI_KEY, modelId: 'grok-4' });

    expect((await resolveBrain(OWNER)).connector).toBe('anthropic');
    expect(mockLoadXai).not.toHaveBeenCalled();
  });

  it('names xai:infer and its token route in the fail-closed error', async () => {
    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err.message).toContain('xai:infer');
    expect(err.message).toContain('/xai/api/token');
  });
});

// ─── OpenAI (#1927) ─────────────────────────────────────────────────────────

describe('resolveBrain — the OpenAI card (#1927)', () => {
  /**
   * OpenAI's own adapter is `openai` pointed at api.openai.com — the plain,
   * unmodified case the `openai` provider adapter exists for.
   */
  it('resolves as an OpenAI brain', async () => {
    mockLoadOpenai.mockResolvedValueOnce({ apiKey: OPENAI_KEY, modelId: 'gpt-5.5' });

    const brain = await resolveBrain(OWNER);

    expect(brain).toEqual({
      connector: 'openai',
      credentialDid: OWNER,
      provider: 'openai',
      modelId: 'gpt-5.5',
      apiKey: OPENAI_KEY,
      baseURL: 'https://api.openai.com/v1',
    });
  });

  /**
   * The #1769 decision, applied to a fourth provider: no `defaultModelId`, so a
   * sealed key with no model chosen fails closed with "pick a model" instead of
   * silently running whichever OpenAI id was hardcoded when this shipped.
   */
  it('fails closed with NoModelSelectedError when no model is sealed', async () => {
    mockLoadOpenai.mockResolvedValueOnce({ apiKey: OPENAI_KEY });

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoModelSelectedError);

    expect(err).toBeInstanceOf(NoModelSelectedError);
    expect(err.message).toContain('/openai/api/token');
    expect(err.message).not.toContain(OPENAI_KEY);
  });

  /**
   * Appended, not inserted: the table's order IS resolution priority, so an
   * existing dual-sealed DID must keep the brain it already had.
   */
  it('does not displace an earlier sealed connector', async () => {
    mockLoadXai.mockResolvedValueOnce({ apiKey: XAI_KEY, modelId: 'grok-4' });
    mockLoadOpenai.mockResolvedValueOnce({ apiKey: OPENAI_KEY, modelId: 'gpt-5.5' });

    expect((await resolveBrain(OWNER)).connector).toBe('xai');
    expect(mockLoadOpenai).not.toHaveBeenCalled();
  });

  it('names openai:infer and its token route in the fail-closed error', async () => {
    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err.message).toContain('openai:infer');
    expect(err.message).toContain('/openai/api/token');
  });
});

// ─── Moonshot AI (#1930) ────────────────────────────────────────────────────

describe('resolveBrain — the Moonshot card (#1930)', () => {
  /**
   * Moonshot speaks the OpenAI-compatible surface, so the resolved brain must
   * name the `openai` adapter pointed at api.moonshot.ai — not a new
   * provider, the same move xAI/OpenAI already make.
   */
  it('resolves as an OpenAI-compatible brain pointed at Moonshot', async () => {
    mockLoadMoonshot.mockResolvedValueOnce({ apiKey: MOONSHOT_KEY, modelId: 'kimi-k2-0905-preview' });

    const brain = await resolveBrain(OWNER);

    expect(brain).toEqual({
      connector: 'moonshot',
      credentialDid: OWNER,
      provider: 'openai',
      modelId: 'kimi-k2-0905-preview',
      apiKey: MOONSHOT_KEY,
      baseURL: 'https://api.moonshot.ai/v1',
    });
  });

  /**
   * The #1769 decision, applied to a fifth provider: no `defaultModelId`, so a
   * sealed key with no model chosen fails closed with "pick a model" instead
   * of silently running whichever Kimi id was hardcoded when this shipped.
   */
  it('fails closed with NoModelSelectedError when no model is sealed', async () => {
    mockLoadMoonshot.mockResolvedValueOnce({ apiKey: MOONSHOT_KEY });

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoModelSelectedError);

    expect(err).toBeInstanceOf(NoModelSelectedError);
    expect(err.message).toContain('/moonshot/api/token');
    expect(err.message).not.toContain(MOONSHOT_KEY);
  });

  /**
   * Appended, not inserted: the table's order IS resolution priority, so an
   * existing dual-sealed DID must keep the brain it already had.
   */
  it('does not displace an earlier sealed connector', async () => {
    mockLoadOpenai.mockResolvedValueOnce({ apiKey: OPENAI_KEY, modelId: 'gpt-5.5' });
    mockLoadMoonshot.mockResolvedValueOnce({ apiKey: MOONSHOT_KEY, modelId: 'kimi-k2-0905-preview' });

    expect((await resolveBrain(OWNER)).connector).toBe('openai');
    expect(mockLoadMoonshot).not.toHaveBeenCalled();
  });

  it('names moonshot:infer and its token route in the fail-closed error', async () => {
    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err.message).toContain('moonshot:infer');
    expect(err.message).toContain('/moonshot/api/token');
  });
});

// ─── Z.ai (#1931) ───────────────────────────────────────────────────────────

describe('resolveBrain — the Z.ai card (#1931)', () => {
  /**
   * Z.ai speaks the OpenAI-compatible surface, so the resolved brain must name
   * the `openai` adapter pointed at api.z.ai — not a new provider, the same
   * move xAI/OpenAI/Moonshot already make.
   */
  it('resolves as an OpenAI-compatible brain pointed at Z.ai', async () => {
    mockLoadZai.mockResolvedValueOnce({ apiKey: ZAI_KEY, modelId: 'glm-4.7' });

    const brain = await resolveBrain(OWNER);

    expect(brain).toEqual({
      connector: 'zai',
      credentialDid: OWNER,
      provider: 'openai',
      modelId: 'glm-4.7',
      apiKey: ZAI_KEY,
      baseURL: 'https://api.z.ai/api/paas/v4',
    });
  });

  /**
   * The #1769 decision, applied to a sixth provider: no `defaultModelId`, so a
   * sealed key with no model chosen fails closed with "pick a model" instead
   * of silently running whichever GLM id was hardcoded when this shipped.
   */
  it('fails closed with NoModelSelectedError when no model is sealed', async () => {
    mockLoadZai.mockResolvedValueOnce({ apiKey: ZAI_KEY });

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoModelSelectedError);

    expect(err).toBeInstanceOf(NoModelSelectedError);
    expect(err.message).toContain('/zai/api/token');
    expect(err.message).not.toContain(ZAI_KEY);
  });

  /**
   * Appended, not inserted: the table's order IS resolution priority, so an
   * existing dual-sealed DID must keep the brain it already had.
   */
  it('does not displace an earlier sealed connector', async () => {
    mockLoadMoonshot.mockResolvedValueOnce({ apiKey: MOONSHOT_KEY, modelId: 'kimi-k2-0905-preview' });
    mockLoadZai.mockResolvedValueOnce({ apiKey: ZAI_KEY, modelId: 'glm-4.7' });

    expect((await resolveBrain(OWNER)).connector).toBe('moonshot');
    expect(mockLoadZai).not.toHaveBeenCalled();
  });

  it('names zai:infer and its token route in the fail-closed error', async () => {
    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err.message).toContain('zai:infer');
    expect(err.message).toContain('/zai/api/token');
  });
});

// ─── OpenRouter (#2188) ─────────────────────────────────────────────────────

describe('resolveBrain — the OpenRouter card (#2188)', () => {
  /**
   * OpenRouter speaks the OpenAI-compatible surface, so the resolved brain
   * must name the `openai` adapter pointed at openrouter.ai — not a new
   * provider, the same move every other OpenAI-compatible connector makes.
   * OpenRouter's own `provider/model` ids (e.g. `typesafe/jev-1.13`) are
   * carried through as the sealed `modelId` untouched.
   */
  it('resolves as an OpenAI-compatible brain pointed at OpenRouter', async () => {
    mockLoadOpenrouter.mockResolvedValueOnce({ apiKey: OPENROUTER_KEY, modelId: 'typesafe/jev-1.13' });

    const brain = await resolveBrain(OWNER);

    expect(brain).toEqual({
      connector: 'openrouter',
      credentialDid: OWNER,
      provider: 'openai',
      modelId: 'typesafe/jev-1.13',
      apiKey: OPENROUTER_KEY,
      baseURL: 'https://openrouter.ai/api/v1',
    });
  });

  /**
   * The #1769 decision, applied to the eighth provider: no `defaultModelId`,
   * so a sealed key with no model chosen fails closed with "pick a model"
   * instead of silently running whichever OpenRouter id was hardcoded when
   * this shipped.
   */
  it('fails closed with NoModelSelectedError when no model is sealed', async () => {
    mockLoadOpenrouter.mockResolvedValueOnce({ apiKey: OPENROUTER_KEY });

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoModelSelectedError);

    expect(err).toBeInstanceOf(NoModelSelectedError);
    expect(err.message).toContain('/openrouter/api/token');
    expect(err.message).not.toContain(OPENROUTER_KEY);
  });

  /**
   * Appended, not inserted: the table's order IS resolution priority, so an
   * existing dual-sealed DID must keep the brain it already had.
   */
  it('does not displace an earlier sealed connector', async () => {
    mockLoadLocal.mockResolvedValueOnce({ apiKey: '', modelId: 'llama3', baseUrl: 'http://ollama.lan:11434' });
    mockLoadOpenrouter.mockResolvedValueOnce({ apiKey: OPENROUTER_KEY, modelId: 'typesafe/jev-1.13' });

    expect((await resolveBrain(OWNER)).connector).toBe('local');
    expect(mockLoadOpenrouter).not.toHaveBeenCalled();
  });

  it('names openrouter:infer and its token route in the fail-closed error', async () => {
    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoBrainSealedError);

    expect(err.message).toContain('openrouter:infer');
    expect(err.message).toContain('/openrouter/api/token');
  });
});

// ─── Route by requested model, skip modelless cards (#2195) ─────────────────

describe('resolveBrain — model is the routing key (#2195)', () => {
  /**
   * The bug this closes: an Anthropic card whose model picker is broken used
   * to abort the whole walk before xAI ever got a look, and even a healthy
   * walk ignored `model` entirely and took the first sealed connector in
   * BRAIN_CONNECTORS table order regardless of what the caller asked for.
   */
  it('routes to the connector serving the requested model, skipping a modelless sealed card ahead of it', async () => {
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY });
    mockLoadXai.mockResolvedValueOnce({ apiKey: XAI_KEY, modelId: 'grok-4' });

    const brain = await resolveBrain(OWNER, { model: 'grok-4' });

    expect(brain.connector).toBe('xai');
    expect(brain.modelId).toBe('grok-4');
  });

  describe('two fully-usable connectors, one matching the request', () => {
    beforeEach(() => {
      mockLoadAnthropic.mockResolvedValue({ apiKey: ANTHROPIC_KEY, modelId: 'claude-x' });
      mockLoadOpenai.mockResolvedValue({ apiKey: OPENAI_KEY, modelId: 'gpt-6-astra' });
    });

    it('routes to openai when the requested model is sealed there', async () => {
      const brain = await resolveBrain(OWNER, { model: 'gpt-6-astra' });
      expect(brain.connector).toBe('openai');
    });

    it('routes to anthropic when the requested model is sealed there', async () => {
      const brain = await resolveBrain(OWNER, { model: 'claude-x' });
      expect(brain.connector).toBe('anthropic');
    });

    it('falls back to the first usable connector in table order when the request matches neither', async () => {
      const brain = await resolveBrain(OWNER, { model: 'some-other-model' });
      expect(brain.connector).toBe('anthropic');
    });
  });

  it('throws NoModelSelectedError naming the only sealed-but-unusable card when nothing serves the request', async () => {
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY });

    const err = await resolveBrain(OWNER, { model: 'claude-x' }).catch((e: unknown) => e as NoModelSelectedError);

    expect(err).toBeInstanceOf(NoModelSelectedError);
    expect(err.message).toContain('Anthropic Claude');
    expect(err.message).not.toContain(ANTHROPIC_KEY);
  });

  it('falls back to a usable brain rather than throwing when a modelless card exists alongside it', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY });
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    const brain = await resolveBrain(OWNER, { model: 'unrequested-model' });

    expect(brain.connector).toBe('anthropic');
  });

  it('names every sealed-but-unusable card, not just the first, when nothing at all is usable', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY });
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY });

    const err = await resolveBrain(OWNER).catch((e: unknown) => e as NoModelSelectedError);

    expect(err).toBeInstanceOf(NoModelSelectedError);
    expect(err.message).toContain('Gemini');
    expect(err.message).toContain('Anthropic Claude');
    expect(err.failures).toEqual([
      { connector: 'gemini', credentialDid: OWNER, cause: 'no_model_selected' },
      { connector: 'anthropic', credentialDid: OWNER, cause: 'no_model_selected' },
    ]);
  });

  it('existing single-connector resolution is unaffected when no model is requested', async () => {
    mockLoadXai.mockResolvedValueOnce({ apiKey: XAI_KEY, modelId: 'grok-4' });

    const brain = await resolveBrain(OWNER);

    expect(brain.connector).toBe('xai');
    expect(brain.modelId).toBe('grok-4');
  });
});

// ─── listUsableBrains — the principal's usable brains (#2201) ───────────────

describe('listUsableBrains — the principal\'s usable brains for GET /infer/v1/models (#2201)', () => {
  it('lists every usable connector in resolution order, omitting a modelless sealed card', async () => {
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY });
    mockLoadXai.mockResolvedValueOnce({ apiKey: XAI_KEY, modelId: 'grok-4' });
    mockLoadOpenai.mockResolvedValueOnce({ apiKey: OPENAI_KEY, modelId: 'gpt-6-astra' });

    const brains = await listUsableBrains(OWNER);

    expect(brains.map((b) => b.connector)).toEqual(['xai', 'openai']);
    expect(brains[0].modelId).toBe('grok-4');
    expect(brains[1].modelId).toBe('gpt-6-astra');
  });

  it('returns an empty list rather than throwing when nothing is sealed', async () => {
    const brains = await listUsableBrains(OWNER);
    expect(brains).toEqual([]);
  });

  it('returns an empty list rather than throwing NoModelSelectedError when every sealed card is modelless', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY });
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY });

    const brains = await listUsableBrains(OWNER);

    expect(brains).toEqual([]);
  });

  it('visits every (DID, connector) pair rather than stopping at the first usable one', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' });
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    const brains = await listUsableBrains(OWNER);

    expect(brains.map((b) => b.connector)).toEqual(['gemini', 'anthropic']);
    expect(mockLoadAnthropic).toHaveBeenCalledWith(OWNER);
  });

  it('dedupes the same (connector, model) pair sealed on both the owner and the app', async () => {
    mockLoadXai.mockResolvedValue({ apiKey: XAI_KEY, modelId: 'grok-4' });

    const brains = await listUsableBrains({ ownerDid: OWNER, appDid: APP });

    expect(brains).toHaveLength(1);
    expect(brains[0].credentialDid).toBe(OWNER);
  });

  it('skips a connector that throws while probing, without aborting the list', async () => {
    mockLoadGemini.mockRejectedValueOnce(new Error('vault integrity failure'));
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    const brains = await listUsableBrains(OWNER);

    expect(brains.map((b) => b.connector)).toEqual(['anthropic']);
  });

  it('restricts the walk to the given connectors, same as resolveBrain\'s option (#1959)', async () => {
    mockLoadGemini.mockResolvedValueOnce({ apiKey: GEMINI_KEY, modelId: 'gemini-3.6-flash' });
    mockLoadAnthropic.mockResolvedValueOnce({ apiKey: ANTHROPIC_KEY, modelId: 'claude-opus-4-6' });

    const brains = await listUsableBrains(OWNER, { connectors: ['anthropic'] });

    expect(brains.map((b) => b.connector)).toEqual(['anthropic']);
    expect(mockLoadGemini).not.toHaveBeenCalled();
  });
});
