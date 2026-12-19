import { describe, expect, it } from 'vitest';
import { HOST_SERVICES, isComputeRequest, mapObservation, measuredQuantity, ResponseMeter, sourceFor, type Observation, type Service } from '../src/mapper';

const observation: Observation = {
  host: 'gx10', service: 'vllm', requestId: 'completion-1',
  timestamp: '2026-12-18T12:00:00Z', sessionId: 'warp-run-3139',
};

describe('local compute mapping', () => {
  it('reports vLLM native tokens at zero cost with the original run, never caller identity', () => {
    expect(mapObservation(observation, {
      usage: { prompt_tokens: 20, completion_tokens: 7 },
      issuerDid: 'did:imajin:personal', acting_for: 'did:imajin:business',
    })).toEqual({
      source: 'infra:gx10:vllm', resource: 'infra:gx10/vllm', provider: 'local', model: 'local',
      quantity: 27, unit: 'tokens', cost_usd: 0, external_id: 'completion-1',
      ts: observation.timestamp, session_id: observation.sessionId,
    });
  });

  it('handles embedding total_tokens and direct Ollama completed counters', () => {
    expect(measuredQuantity('bge-m3', { usage: { total_tokens: 33 } })).toEqual({ quantity: 33, unit: 'tokens' });
    expect(measuredQuantity('ollama', { done: true, prompt_eval_count: 12, eval_count: 8 }))
      .toEqual({ quantity: 20, unit: 'tokens' });
    expect(measuredQuantity('whisper', { duration: 12.345 })).toEqual({ quantity: 12.345, unit: 'audio_seconds' });
    expect(measuredQuantity('whisper', { duration: 0 })).toEqual({ quantity: 0, unit: 'audio_seconds' });
    expect(measuredQuantity('whisper', { duration_seconds: 12.5, processing_time_ms: 999999 }))
      .toEqual({ quantity: 12.5, unit: 'audio_seconds' });
  });

  it.each([undefined, null, [], {}, { usage: { total_tokens: -1 } }, { usage: { total_tokens: 1.5 } },
    { usage: { total_tokens: Infinity } }, { usage: { total_tokens: '10' } },
    { usage: { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 1 } },
    { done: false, prompt_eval_count: 3, eval_count: 2 },
    { done: true, prompt_eval_count: -1, eval_count: 2 },
    { done: true, prompt_eval_count: Number.MAX_SAFE_INTEGER, eval_count: 1 },
  ])('counts exactly one request when native accounting is absent or invalid: %j', (payload) => {
    expect(measuredQuantity('ollama', payload)).toEqual({ quantity: 1, unit: 'requests' });
  });

  it.each([-1, NaN, Infinity, '12', null])('does not invent audio seconds from invalid duration %j', (duration) => {
    expect(measuredQuantity('whisper', { duration })).toEqual({ quantity: 1, unit: 'requests' });
    expect(measuredQuantity('whisper', { duration_seconds: duration, processing_time_ms: 999 }))
      .toEqual({ quantity: 1, unit: 'requests' });
  });

  it('covers all box services and omits absent sessions rather than inventing joins', () => {
    for (const host of ['gx10', 'imajin-ml'] as const) {
      for (const service of HOST_SERVICES[host]) {
        const row = mapObservation({ ...observation, host, service, sessionId: undefined }, {});
        expect(row).toMatchObject({ source: `infra:${host}:${service}`, resource: `infra:${host}/${service}`, quantity: 1, unit: 'requests' });
        expect(row).not.toHaveProperty('session_id');
      }
    }
    expect(() => sourceFor('gx10', 'whisper')).toThrow('Unsupported');
    expect(() => sourceFor('unknown' as 'gx10', 'vllm')).toThrow('Unsupported');
  });

  it.each([{ requestId: '' }, { timestamp: 'bad' }, { sessionId: '' }, { sessionId: ' ' }, { sessionId: 'x'.repeat(257) }])('rejects invalid observation %j', (invalid) => {
    expect(() => mapObservation({ ...observation, ...invalid }, {})).toThrow();
  });

  it.each([
    ['vllm', '/v1/chat/completions'], ['vllm', '/v1/completions'], ['bge-m3', '/v1/embeddings'],
    ['bge-m3', '/embed'], ['reranker', '/rerank'], ['reranker', '/v1/rerank'],
    ['corpus', '/search'], ['corpus', '/api/ingest'], ['whisper', '/api/whisper/transcribe'],
    ['corpus', '/corpus/did%3Aimajin%3Aowner/search'], ['corpus', '/corpus/did:imajin:owner/ingest'],
    ['whisper', '/api/stream2text/transcribe'], ['ollama', '/api/chat'], ['ollama', '/api/generate'],
    ['ollama', '/api/embed'],
  ])('recognizes %s compute %s but not metrics/discovery traffic', (service, path) => {
    expect(isComputeRequest(service as Service, 'POST', `${path}?mode=normal`)).toBe(true);
    expect(isComputeRequest(service as Service, 'GET', path)).toBe(false);
    expect(isComputeRequest(service as Service, 'POST', '/metrics')).toBe(false);
    expect(isComputeRequest(service as Service, 'POST', '/health')).toBe(false);
  });
});

describe('bounded response observation', () => {
  function observe(text: string, streaming: boolean, maxFrameBytes?: number) {
    const meter = new ResponseMeter(streaming, maxFrameBytes);
    // Exercise split UTF-8 sequences and arbitrary JSON/SSE chunk boundaries.
    for (const byte of Buffer.from(text)) meter.push(Uint8Array.of(byte));
    return meter.finish();
  }

  it('keeps only the final SSE accounting, not content or [DONE]', () => {
    const result = observe(': keepalive\n\ndata: {"choices":[{"delta":{"content":"私"}}]}\n\n'
      + 'data: {"usage":{"total_tokens":42}}\n\ndata: [DONE]\n\n', true);
    expect(measuredQuantity('vllm', result)).toEqual({ quantity: 42, unit: 'tokens' });
    expect(JSON.stringify(result)).not.toContain('choices');
  });

  it('reads the final Ollama NDJSON frame without retaining generated text', () => {
    const result = observe('{"response":"private text","done":false}\n'
      + '{"response":"","done":true,"prompt_eval_count":4,"eval_count":6}\n', true);
    expect(measuredQuantity('ollama', result)).toEqual({ quantity: 10, unit: 'tokens' });
    expect(JSON.stringify(result)).not.toContain('response');
  });

  it('reads pretty JSON Whisper duration, drops transcript and ignores invalid output', () => {
    expect(observe('{\n "text": "transcript",\n "duration": 2.5\n}', false)).toMatchObject({ duration: 2.5 });
    expect(observe('{"text":"transcript","duration_seconds":12.5,"processing_time_ms":999}', false))
      .toMatchObject({ duration_seconds: 12.5 });
    expect(observe('{"text":"only transcript"}', false)).toBeUndefined();
    expect(observe('not JSON', false)).toBeUndefined();
  });

  it('discards oversized frames, recovers at a newline, and bounds non-stream JSON too', () => {
    const oversized = `data: ${'x'.repeat(500)}`;
    expect(observe(`${oversized}\ndata: {"usage":{"total_tokens":3}}\n`, true, 80)).toMatchObject({ usage: { total_tokens: 3 } });
    expect(observe(oversized, false, 80)).toBeUndefined();
  });
});
