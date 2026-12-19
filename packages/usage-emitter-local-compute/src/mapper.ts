export const HOST_SERVICES = {
  gx10: ['vllm', 'bge-m3', 'reranker', 'corpus'],
  'imajin-ml': ['whisper', 'ollama'],
} as const;

export type Host = keyof typeof HOST_SERVICES;
export type Service = (typeof HOST_SERVICES)[Host][number];

export interface ComputeRow {
  source: string;
  resource: string;
  provider: 'local';
  model: 'local';
  quantity: number;
  unit: 'tokens' | 'audio_seconds' | 'requests';
  cost_usd: 0;
  external_id: string;
  ts: string;
  session_id?: string;
}

export interface Observation {
  host: Host;
  service: Service;
  requestId: string;
  timestamp: string;
  sessionId?: string;
}

export function sourceFor(host: Host, service: Service): string {
  if (!(HOST_SERVICES[host] as readonly string[] | undefined)?.includes(service)) {
    throw new Error('Unsupported host/service pair');
  }
  return `infra:${host}:${service}`;
}

/** Count only completed compute operations, not health/metrics/discovery traffic. */
export function isComputeRequest(service: Service, method: string, path: string): boolean {
  if (method !== 'POST') return false;
  const pathname = path.split('?')[0];
  if (service === 'corpus' && /^\/corpus\/[^/]+\/(search|ingest|sources|sync|crawl)$/.test(pathname)) return true;
  const paths: Record<Service, readonly string[]> = {
    vllm: ['/v1/chat/completions', '/v1/completions', '/v1/embeddings'],
    'bge-m3': ['/v1/embeddings', '/embed'],
    reranker: ['/rerank', '/v1/rerank'],
    corpus: ['/search', '/query', '/ingest', '/api/search', '/api/query', '/api/ingest'],
    whisper: ['/api/whisper/transcribe', '/api/stream2text/transcribe', '/v1/audio/transcriptions'],
    ollama: ['/api/chat', '/api/generate', '/api/embed', '/api/embeddings', '/v1/chat/completions', '/v1/completions', '/v1/embeddings'],
  };
  return paths[service].includes(pathname);
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function nonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function tokenCount(value: unknown): value is number {
  return nonNegative(value) && Number.isSafeInteger(value);
}

function tokenSum(input: unknown, output: unknown): number | undefined {
  if (!tokenCount(input) || !tokenCount(output)) return undefined;
  const sum = input + output;
  return Number.isSafeInteger(sum) ? sum : undefined;
}

/** Native counts only. Missing accounting means one observed request, not guessed tokens/time. */
export function measuredQuantity(service: Service, payload: unknown): Pick<ComputeRow, 'quantity' | 'unit'> {
  const body = record(payload);
  if (service === 'whisper') {
    // imajin-ml reports info.duration separately from processing_time_ms.
    if (nonNegative(body.duration_seconds)) return { quantity: body.duration_seconds, unit: 'audio_seconds' };
    // Whisper verbose JSON's duration is audio duration, never elapsed wall/GPU time.
    if (nonNegative(body.duration)) return { quantity: body.duration, unit: 'audio_seconds' };
  } else {
    const usage = record(body.usage);
    if (tokenCount(usage.total_tokens)) return { quantity: usage.total_tokens, unit: 'tokens' };
    const openAiTotal = tokenSum(usage.prompt_tokens, usage.completion_tokens);
    if (openAiTotal !== undefined) return { quantity: openAiTotal, unit: 'tokens' };
    const ollamaTotal = service === 'ollama' && body.done === true
      ? tokenSum(body.prompt_eval_count, body.eval_count) : undefined;
    if (ollamaTotal !== undefined) return { quantity: ollamaTotal, unit: 'tokens' };
  }
  return { quantity: 1, unit: 'requests' };
}

export function mapObservation(observation: Observation, payload: unknown): ComputeRow {
  if (!observation.requestId || !Number.isFinite(Date.parse(observation.timestamp))) {
    throw new Error('Observation requires a request ID and timestamp');
  }
  if (observation.sessionId !== undefined && (!observation.sessionId.trim() || observation.sessionId.length > 256)) {
    throw new Error('Session ID must be nonblank and at most 256 characters');
  }
  return {
    source: sourceFor(observation.host, observation.service),
    resource: `infra:${observation.host}/${observation.service}`,
    provider: 'local',
    model: 'local',
    ...measuredQuantity(observation.service, payload),
    cost_usd: 0,
    external_id: observation.requestId,
    ts: observation.timestamp,
    ...(observation.sessionId ? { session_id: observation.sessionId } : {}),
  };
}

/**
 * Bounded streaming observer: retains accounting only, never accumulated output.
 * Overlong frames are discarded until the next delimiter, not parsed as suffixes.
 */
export class ResponseMeter {
  private pending = '';
  private discarded = false;
  private last: unknown;
  private readonly decoder = new TextDecoder();

  constructor(private readonly streaming: boolean, private readonly maxFrameBytes = 1024 * 1024) {}

  push(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    for (const part of text.split(/(\n)/)) {
      if (part === '\n' && this.streaming) {
        this.consume();
      } else if (!this.discarded) {
        this.pending += part;
        if (Buffer.byteLength(this.pending) > this.maxFrameBytes) {
          this.pending = '';
          this.discarded = true;
        }
      }
    }
  }

  finish(): unknown {
    this.pending += this.decoder.decode();
    this.consume();
    return this.last;
  }

  private consume(): void {
    let line = this.pending.trim();
    this.pending = '';
    const discarded = this.discarded;
    this.discarded = false;
    if (discarded) return;
    if (line.startsWith('data:')) line = line.slice(5).trim();
    try {
      const body = record(JSON.parse(line));
      // Do not retain transcripts, prompts, generated text, or error messages.
      if (body.usage || body.done === true || nonNegative(body.duration) || nonNegative(body.duration_seconds)) {
        this.last = {
          usage: body.usage,
          done: body.done,
          prompt_eval_count: body.prompt_eval_count,
          eval_count: body.eval_count,
          duration: body.duration,
          duration_seconds: body.duration_seconds,
        };
      }
    } catch { /* SSE comments, [DONE], and non-JSON output are not accounting. */ }
  }
}
