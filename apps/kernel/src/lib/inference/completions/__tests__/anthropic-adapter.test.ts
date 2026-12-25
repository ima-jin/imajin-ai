import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockGetModel, mockGenerateText, mockStreamText } = vi.hoisted(() => ({
  mockGetModel: vi.fn(),
  mockGenerateText: vi.fn(),
  mockStreamText: vi.fn(),
}));

vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

vi.mock('@imajin/llm', () => ({
  getModel: mockGetModel,
}));

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai');
  return { ...actual, generateText: mockGenerateText, streamText: mockStreamText };
});

const { mockRecordInferenceUsage } = vi.hoisted(() => ({ mockRecordInferenceUsage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../usage-ledger', () => ({ recordInferenceUsage: mockRecordInferenceUsage }));

import { forwardAnthropic } from '../anthropic-adapter';
import { UpstreamTimeoutError } from '../errors';
import type { ResolvedBrain } from '../../brain';
import { randomUUID } from 'node:crypto';

const ANTHROPIC_BRAIN: ResolvedBrain = {
  connector: 'anthropic',
  credentialDid: 'did:imajin:supplier',
  provider: 'anthropic',
  modelId: 'claude-sonnet-4-20250514',
  apiKey: 'anthropic-secret-key',
};

const FAKE_MODEL = { modelId: 'fake-model' };

describe('forwardAnthropic', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetModel.mockReturnValue(FAKE_MODEL);
  });
  it('records one hosted failed generation and no fallback', async () => {
    mockGenerateText.mockRejectedValueOnce(new Error('Upstream unavailable'));
    await expect(forwardAnthropic({ ...ANTHROPIC_BRAIN, instanceId: 'inst_hosted', actorDid: 'did:imajin:hosted' },
      { messages: [] }, { turnId: 'hosted-turn' })).rejects.toThrow();
    expect(mockRecordInferenceUsage).toHaveBeenCalledTimes(1);
    expect(mockRecordInferenceUsage).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'inst_hosted', agentDid: 'did:imajin:hosted', turnId: 'hosted-turn', status: 'error',
    }));
  });
  it('does not double meter when a hosted SDK stream fires both error and finish', async () => {
    async function* emptyStream() { yield { type: 'text-delta', text: 'partial' }; }
    mockStreamText.mockReturnValueOnce({ fullStream: emptyStream() });
    const response = await forwardAnthropic({ ...ANTHROPIC_BRAIN, instanceId: 'inst_hosted', keySource: 'org' },
      { messages: [], stream: true }, {});
    const { onError, onFinish } = mockStreamText.mock.calls[0][0];
    await onError();
    onFinish({ finishReason: 'error', usage: {}, response: {} });
    await response.text();
    expect(mockRecordInferenceUsage).toHaveBeenCalledTimes(1);
    expect(mockRecordInferenceUsage).toHaveBeenCalledWith(expect.objectContaining({ instanceId: 'inst_hosted', status: 'error' }));
  });
  it('protects personal turn keys in generated responses, usage and SDK failures', async () => {
    const brain = { ...ANTHROPIC_BRAIN, keySource: 'speaker_personal' as const };
    mockGenerateText.mockResolvedValueOnce({
      text: brain.apiKey, toolCalls: [], finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 2 }, response: { id: brain.apiKey },
    });
    const response = await forwardAnthropic(brain, { messages: [] }, {});
    expect(await response.text()).not.toContain(brain.apiKey);
    expect(JSON.stringify(mockRecordInferenceUsage.mock.calls)).not.toContain(brain.apiKey);
    mockGetModel.mockImplementationOnce(() => { throw new Error(brain.apiKey); });
    const error = await forwardAnthropic(brain, { messages: [] }, {}).catch(error => error);
    expect(error.status).toBe(502);
    expect(String(error)).not.toContain(brain.apiKey);
  });
  it('uses credential-owner billing and org provenance for a generated org completion, without credential echoes', async () => {
    const apiKey = randomUUID();
    const orgUsage = { memberDid: 'did:imajin:member', orgDid: 'did:imajin:org', grantId: 'grant', connectionId: 'connection' };
    mockGenerateText.mockResolvedValueOnce({
      text: apiKey, toolCalls: [], finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 2 }, response: { id: apiKey },
    });
    const evidence = { speakerDid: orgUsage.memberDid, speakerReferenceId: 'msg_prompt', keySource: 'speaker_org_grant' as const };
    const response = await forwardAnthropic({ ...ANTHROPIC_BRAIN, apiKey, orgUsage, ...evidence }, { messages: [] }, {});
    expect(await response.text()).not.toContain(apiKey);
    expect(mockRecordInferenceUsage).toHaveBeenCalledWith(expect.objectContaining({
      principalDid: ANTHROPIC_BRAIN.credentialDid,
      ...evidence,
      metadata: { orgDid: orgUsage.orgDid, grantId: orgUsage.grantId, connectionId: orgUsage.connectionId },
      externalId: '[redacted]',
    }));
  });
  it('bills streamed org usage to the credential owner and hides provider errors', async () => {
    const apiKey = randomUUID();
    const orgUsage = { memberDid: 'did:imajin:member', orgDid: 'did:imajin:org', grantId: 'grant', connectionId: 'connection' };
    async function* parts() {
      yield { type: 'error', error: new Error(apiKey) };
    }
    mockStreamText.mockReturnValueOnce({ fullStream: parts() });
    const evidence = { speakerDid: orgUsage.memberDid, speakerReferenceId: 'msg_prompt', keySource: 'speaker_org_grant' as const };
    const response = await forwardAnthropic({ ...ANTHROPIC_BRAIN, apiKey, orgUsage, ...evidence }, { messages: [], stream: true }, {});
    const { onFinish } = mockStreamText.mock.calls[0][0];
    onFinish({ finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 2 }, response: { id: 'msg_test' } });
    expect(await response.text()).not.toContain(apiKey);
    expect(mockRecordInferenceUsage).toHaveBeenCalledWith(expect.objectContaining({ principalDid: ANTHROPIC_BRAIN.credentialDid, ...evidence }));
  });
  it.each(['model', 'generate', 'stream'])('does not expose org credentials from a %s failure', async failure => {
    const apiKey = randomUUID();
    const orgUsage = { memberDid: 'did:imajin:member', orgDid: 'did:imajin:org', grantId: 'grant', connectionId: 'connection' };
    if (failure === 'model') mockGetModel.mockImplementationOnce(() => { throw new Error(apiKey); });
    if (failure === 'generate') mockGenerateText.mockRejectedValueOnce(new Error(apiKey));
    if (failure === 'stream') mockStreamText.mockImplementationOnce(() => { throw new Error(apiKey); });
    await expect(forwardAnthropic({ ...ANTHROPIC_BRAIN, apiKey, orgUsage }, { messages: [], stream: failure === 'stream' }, {}))
      .rejects.toMatchObject({ status: 502, message: 'Organization inference upstream unavailable' });
  });

  it('resolves the model via getModel with the sealed key and no baseURL override', async () => {
    mockGenerateText.mockResolvedValueOnce({
      text: 'hi',
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });

    await forwardAnthropic(ANTHROPIC_BRAIN, { messages: [{ role: 'user', content: 'hi' }] }, {});

    expect(mockGetModel).toHaveBeenCalledWith('anthropic', 'claude-sonnet-4-20250514', { apiKey: 'anthropic-secret-key' });
  });

  describe('non-streaming', () => {
    it('calls generateText and returns a chat.completion JSON response', async () => {
      mockGenerateText.mockResolvedValueOnce({
        text: 'hello!',
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      });

      const res = await forwardAnthropic(
        ANTHROPIC_BRAIN,
        { messages: [{ role: 'user', content: 'hi' }] },
        { sessionId: 'sess_1', turnId: 'turn_1' },
      );

      expect(mockStreamText).not.toHaveBeenCalled();
      expect(mockGenerateText).toHaveBeenCalledTimes(1);
      const callArgs = mockGenerateText.mock.calls[0][0];
      expect(callArgs.model).toBe(FAKE_MODEL);
      expect(callArgs.messages).toEqual([{ role: 'user', content: 'hi' }]);

      expect(res.headers.get('Content-Type')).toBe('application/json');
      const body = await res.json();
      expect(body).toMatchObject({
        object: 'chat.completion',
        model: 'claude-sonnet-4-20250514',
        choices: [{ message: { role: 'assistant', content: 'hello!' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      });
    });

    it('forwards max_tokens and temperature from the request body', async () => {
      mockGenerateText.mockResolvedValueOnce({
        text: 'ok',
        toolCalls: [],
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });

      await forwardAnthropic(
        ANTHROPIC_BRAIN,
        { messages: [], max_tokens: 256, temperature: 0.2 },
        {},
      );

      const callArgs = mockGenerateText.mock.calls[0][0];
      expect(callArgs.maxOutputTokens).toBe(256);
      expect(callArgs.temperature).toBe(0.2);
    });

    it('translates an aborted generateText call into UpstreamTimeoutError', async () => {
      const abortErr = new Error('This operation was aborted');
      abortErr.name = 'TimeoutError';
      mockGenerateText.mockRejectedValueOnce(abortErr);

      await expect(forwardAnthropic(ANTHROPIC_BRAIN, { messages: [] }, {})).rejects.toBeInstanceOf(UpstreamTimeoutError);
    });

    it('rethrows a non-timeout generateText failure untouched', async () => {
      mockGenerateText.mockRejectedValueOnce(new Error('rate limited'));

      await expect(forwardAnthropic(ANTHROPIC_BRAIN, { messages: [] }, {})).rejects.toThrow('rate limited');
    });
  });

  describe('streaming', () => {
    it('meters SDK 5 input/output tokens from the completion callback', async () => {
      mockStreamText.mockReturnValueOnce({ fullStream: fakeFullStream() });
      await forwardAnthropic(ANTHROPIC_BRAIN, { messages: [], stream: true }, { sessionId: 'session-fixture' });
      const { onFinish } = mockStreamText.mock.calls[0][0];
      onFinish({
        finishReason: 'stop',
        usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
        response: { id: 'response-fixture' },
      });
      expect(mockRecordInferenceUsage).toHaveBeenCalledWith(expect.objectContaining({
        tokensIn: 7, tokensOut: 3, externalId: 'response-fixture', sessionId: 'session-fixture',
      }));
    });
    it('preserves incremental tool input, avoids duplicate calls, and forwards final usage', async () => {
      async function* toolStream() {
        yield { type: 'tool-input-start', id: 'call_1', toolName: 'lookup' };
        yield { type: 'tool-input-delta', id: 'call_1', delta: '{"query":"hello"}' };
        yield { type: 'tool-call', toolCallId: 'call_1', toolName: 'lookup', input: { query: 'hello' } };
        yield { type: 'finish', finishReason: 'tool-calls', totalUsage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } };
      }
      mockStreamText.mockReturnValueOnce({ fullStream: toolStream() });
      const response = await forwardAnthropic(ANTHROPIC_BRAIN, { messages: [], stream: true }, {});
      const text = await response.text();
      expect(text.match(/"name":"lookup"/g)).toHaveLength(1);
      expect(text).toContain('\\"query\\":\\"hello\\"');
      expect(text).toContain('"prompt_tokens":7');
      expect(text).toContain('"completion_tokens":3');
      expect(text).toContain('"finish_reason":"tool_calls"');
    });
    async function* fakeFullStream() {
      yield { type: 'text-delta', text: 'Hel' };
      yield { type: 'text-delta', text: 'lo' };
      yield { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 } };
    }

    it('calls streamText with default tool-input streaming and returns an SSE Response', async () => {
      mockStreamText.mockReturnValueOnce({ fullStream: fakeFullStream() });

      const res = await forwardAnthropic(ANTHROPIC_BRAIN, { messages: [{ role: 'user', content: 'hi' }], stream: true }, {});

      expect(mockGenerateText).not.toHaveBeenCalled();
      const callArgs = mockStreamText.mock.calls[0][0];
      expect(callArgs.toolCallStreaming).toBeUndefined();

      expect(res.headers.get('Content-Type')).toBe('text/event-stream');
      const text = await res.text();
      expect(text).toContain('"content":"Hel"');
      expect(text).toContain('"content":"lo"');
      expect(text).toContain('"finish_reason":"stop"');
      expect(text).toContain('data: [DONE]');
    });

    it('emits a graceful error frame and still terminates with [DONE] when the stream throws mid-flight', async () => {
      async function* throwingStream(): AsyncGenerator<unknown> {
        yield { type: 'text-delta', text: 'partial' };
        throw new Error('connection reset');
      }
      mockStreamText.mockReturnValueOnce({ fullStream: throwingStream() });

      const res = await forwardAnthropic(ANTHROPIC_BRAIN, { messages: [], stream: true }, {});
      const text = await res.text();

      expect(text).toContain('"content":"partial"');
      expect(text).toContain('upstream_error');
      expect(text).toContain('data: [DONE]');
    });
  });
});
