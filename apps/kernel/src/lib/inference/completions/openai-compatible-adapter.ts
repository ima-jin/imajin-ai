/**
 * OpenAI-compatible completions passthrough adapter (#1925).
 *
 * Covers every `BRAIN_CONNECTORS` entry whose `provider` is `'openai'` — today
 * Gemini and xAI, and the OpenAI/Moonshot entries landing in #1927/#1930 —
 * because they all speak the exact wire format the client already sent. There
 * is nothing to translate: the sealed `baseURL` + `apiKey` are handed straight
 * to the upstream host and its response — including raw SSE bytes and
 * `tool_calls` deltas — is forwarded back untouched. This IS the "passthrough"
 * the epic names: no AI SDK round-trip, no schema translation, so streaming
 * and tool-call fidelity are exactly what the upstream provider sent.
 *
 * The sealed key rides only the outgoing `Authorization` header. It is never
 * echoed into the client-facing response, and an upstream error body is
 * forwarded as-is rather than re-wrapped with request context that could leak
 * it — the same invariant the xAI models route (`#1924`) already holds.
 */
import { createLogger } from '@imajin/logger';
import type { ResolvedBrain } from '../brain';
import { fetchUpstream, UpstreamTimeoutError, UpstreamUnavailableError } from './errors';
import { egressSafeFetch } from '@/src/lib/kernel/egress-fetch';
import { stripTrailingSlashes } from '@/src/lib/kernel/utils';
import type { ChatCompletionsRequestBody, CompletionsRequestMetadata } from './types';
import { recordInferenceUsage } from '../usage-ledger';
import { turnUsageAttribution } from '../turn-usage';
import { inferenceStream, inferenceText, protectedInference } from '../org-inference-safety';

const log = createLogger('kernel:inference:completions:openai-compatible');

/**
 * Generous enough for a non-trivial completion (including tool round-trips
 * some providers pipeline server-side) without leaving a connection hanging
 * indefinitely on a provider that has gone dark.
 */
const UPSTREAM_TIMEOUT_MS = 120_000;

export async function forwardOpenAiCompatible(
  brain: ResolvedBrain,
  body: ChatCompletionsRequestBody,
  meta: CompletionsRequestMetadata,
): Promise<Response> {
  try {
    return await forwardOpenAiCompatibleInternal(brain, body, meta);
  } catch (error) {
    if (protectedInference(brain) && !(error instanceof UpstreamTimeoutError)) {
      throw new UpstreamUnavailableError(brain.connector, 'Provider request failed');
    }
    throw error;
  }
}

async function forwardOpenAiCompatibleInternal(
  brain: ResolvedBrain,
  body: ChatCompletionsRequestBody,
  meta: CompletionsRequestMetadata,
): Promise<Response> {
  if (!brain.baseURL) {
    // Every current openai-compatible BRAIN_CONNECTORS entry declares a
    // defaultBaseUrl; this only trips if a future entry forgets to. Fail
    // loudly rather than silently falling back to some other host with this
    // DID's key.
    throw new Error(`completions_no_base_url: connector '${brain.connector}' has no baseURL configured`);
  }
  // Kernel routing metadata is never a provider option.
  const { turnSpeakerReference: _speakerReference, ...providerBody } = body;

  const stream = Boolean(body.stream);
  // #1923: ask OpenAI-compatible upstreams to emit a final usage-bearing SSE
  // chunk so a streaming call is meterable without breaking the "raw byte
  // passthrough" contract for the client-facing bytes themselves (see
  // `meterStreamForUsage` below — it taps a SEPARATE teed branch, the client
  // branch is untouched). Non-streaming requests are left exactly as before
  // (`{ ...body, model: brain.modelId }`): every OpenAI-compatible provider
  // already includes `usage` on the plain JSON response with no extra field
  // needed. `openrouterUsageOptions` (#2188) additionally asks OpenRouter for
  // its own `usage.cost` — every other field the caller sent (`tools`,
  // `tool_choice`, `response_format`, ...) still flows through `...body`
  // byte-for-byte untouched.
  const upstreamBody = stream
    ? { ...providerBody, model: brain.modelId, stream_options: { include_usage: true }, ...openrouterUsageOptions(brain) }
    : { ...providerBody, model: brain.modelId, ...openrouterUsageOptions(brain) };
  const upstreamUrl = `${stripTrailingSlashes(brain.baseURL)}/chat/completions`;

  log.info(
    {
      connector: brain.connector,
      model: brain.modelId,
      sessionId: meta.sessionId ?? null,
      turnId: meta.turnId ?? null,
      stream,
    },
    'completions passthrough: forwarding to OpenAI-compatible upstream',
  );

  // #1957: `local`'s `baseURL` is owner-supplied, not a hardcoded trusted
  // provider host like every other entry in this table — it goes through
  // the egress-safe fetch (resolve-then-connect, pinned to the address
  // validated when `baseUrl` was saved) instead of a bare `fetchUpstream`.
  const upstream = brain.connector === 'local'
    ? await egressSafeFetch(
        upstreamUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(brain.apiKey ? { Authorization: `Bearer ${brain.apiKey}` } : {}),
            Accept: stream ? 'text/event-stream' : 'application/json',
          },
          body: JSON.stringify(upstreamBody),
        },
        { connector: brain.connector, timeoutMs: UPSTREAM_TIMEOUT_MS, pinnedIp: brain.pinnedIp },
      )
    : await fetchUpstream(
        brain.connector,
        upstreamUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${brain.apiKey}`,
            Accept: stream ? 'text/event-stream' : 'application/json',
            ...openrouterAttributionHeaders(brain),
          },
          body: JSON.stringify(upstreamBody),
        },
        UPSTREAM_TIMEOUT_MS,
      );

  if (!upstream.ok) {
    log.warn(
      { connector: brain.connector, status: upstream.status, sessionId: meta.sessionId ?? null, turnId: meta.turnId ?? null },
      'completions passthrough: upstream rejected the request',
    );
  }

  const headers = new Headers();
  const contentType = upstream.headers.get('content-type');
  if (contentType) headers.set('Content-Type', inferenceText(brain, contentType));
  if (stream) {
    headers.set('Cache-Control', 'no-cache');
    headers.set('Connection', 'keep-alive');
  }

  // #1923: every call writes one usage.incurred row, but HOW usage is read
  // off differs by shape so the client-facing bytes stay an untouched
  // passthrough either way:
  //   - non-streaming: the whole body is one JSON blob anyway, so buffering
  //     it once to read `.usage` before forwarding costs nothing a raw
  //     passthrough wasn't already going to do (one round trip either way).
  //   - streaming: `tee()` splits the upstream body into two independent
  //     streams — one returned to the client byte-for-byte untouched, the
  //     other drained internally by `meterStreamForUsage` to find the final
  //     usage-bearing SSE chunk `stream_options.include_usage` asked for.
  //     Metering never delays or alters what the client receives.
  if (stream && upstream.body) {
    const [clientBody, meterBody] = inferenceStream(brain, upstream.body).tee();
    meterStreamForUsage(meterBody, brain, meta, upstream.ok);
    return new Response(clientBody, { status: upstream.status, headers });
  }

  const text = inferenceText(brain, await upstream.text());
  await recordOpenAiCompatibleUsage(text, brain, meta, upstream.ok);
  return new Response(text, { status: upstream.status, headers });
}

/**
 * OpenRouter's optional attribution headers (#2188) — recommended by
 * OpenRouter so calls show up correctly attributed on their dashboard.
 * Every other OpenAI-compatible connector's headers are unaffected.
 */
function openrouterAttributionHeaders(brain: ResolvedBrain): Record<string, string> {
  return brain.connector === 'openrouter'
    ? { 'HTTP-Referer': 'https://imajin.ai', 'X-Title': 'Imajin' }
    : {};
}

/**
 * OpenRouter-only request field (#2188): ask for `usage.cost` (denominated
 * directly in USD) on every response, streaming or not, so metering can use
 * OpenRouter's own figure instead of the local `pricing.ts` estimate — see
 * `recordOpenAiCompatibleUsage`/`meterStreamForUsage` below. A no-op object
 * for every other connector, which never reads this field.
 */
function openrouterUsageOptions(brain: ResolvedBrain): Record<string, unknown> {
  return brain.connector === 'openrouter' ? { usage: { include: true } } : {};
}

/** OpenAI wire-format `usage`, as carried on both the JSON and SSE shapes. */
interface OpenAiCompatibleUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  /**
   * OpenRouter-only (#2188): total call cost in USD, present when the
   * request set `usage: { include: true }` (see `openrouterUsageOptions`).
   * Every other OpenAI-compatible provider omits this field, so it is
   * `undefined` for them and `recordInferenceUsage` falls back to
   * `computeCostUsd` as before.
   */
  cost?: number;
}

/** The subset of an OpenAI-compatible response/chunk this adapter reads for metering + auditing (#2202/#2204). */
interface OpenAiCompatibleMeterable {
  /** The upstream request/completion id — identical on every SSE chunk of one call. Persisted as `usage.incurred.external_id`. */
  id?: string;
  usage?: OpenAiCompatibleUsage;
}

/**
 * Parse a non-streaming JSON response body for `usage` and write the
 * usage.incurred row. Never throws: a body this adapter does not
 * understand (or a provider that omits `usage` entirely) still gets a
 * degraded row with null tokens rather than none at all. Awaited by the
 * caller before the response is returned — the whole body is already
 * buffered by this point, so there is no streaming latency left to protect.
 *
 * `upstreamOk` (#2202) marks the row `status: 'error'` when the upstream
 * rejected the request (4xx/5xx) instead of writing an indistinguishable
 * null-cost "success" row — see `recordInferenceUsage`'s `status` doc.
 */
async function recordOpenAiCompatibleUsage(rawBody: string, brain: ResolvedBrain, meta: CompletionsRequestMetadata, upstreamOk: boolean): Promise<void> {
  let parsed: OpenAiCompatibleMeterable | undefined;
  try {
    parsed = JSON.parse(rawBody) as OpenAiCompatibleMeterable;
  } catch {
    // Not JSON (or not an object) — nothing to meter from, record the call anyway.
  }

  try {
    await recordInferenceUsage({
      sessionId: meta.sessionId,
      turnId: meta.turnId,
      warpRunId: meta.warpRunId,
      principalDid: brain.credentialDid,
      ...turnUsageAttribution(brain),
      agentDid: brain.actorDid ?? meta.agentDid,
      provider: brain.connector,
      model: brain.modelId,
      tokensIn: parsed?.usage?.prompt_tokens,
      tokensOut: parsed?.usage?.completion_tokens,
      // Only OpenRouter has an explicit upstream-cost contract (#2188).
      // Moonshot and the other direct providers use OUR token rate card.
      explicitCostUsd: brain.connector === 'openrouter' ? parsed?.usage?.cost : undefined,
      // #2204: the upstream response id, for the auditor chain view.
      externalId: parsed?.id,
      ...(upstreamOk ? {} : { status: 'error' }),
    });
  } catch (err) {
    log.error({ err: String(err), connector: brain.connector }, 'completions passthrough: usage ledger write failed');
  }
}

/** Accumulated usage + the first-seen `id`, mutated line by line while draining the SSE tap. */
interface StreamMeterAccumulator {
  usage: OpenAiCompatibleUsage | undefined;
  externalId: string | undefined;
}

/** Merge one parsed SSE data-frame into `acc` in place — extracted so `drainMeterStream`'s loop body stays a single call, not four branches. */
function mergeMeterableLine(found: OpenAiCompatibleMeterable | undefined, acc: StreamMeterAccumulator): void {
  if (!found) return;
  if (found.usage) acc.usage = found.usage;
  // #2204: every chunk of one streamed completion echoes the same `id` —
  // captured from the first chunk that carries one, since the final
  // usage-bearing chunk isn't guaranteed to repeat it.
  if (!acc.externalId && found.id) acc.externalId = found.id;
}

/** Drain the SSE tap to completion, accumulating `{ usage, externalId }` across every chunk. */
async function drainMeterStream(body: ReadableStream<Uint8Array>): Promise<StreamMeterAccumulator> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const acc: StreamMeterAccumulator = { usage: undefined, externalId: undefined };
  let buffer = '';

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) mergeMeterableLine(parseSseUsageLine(line), acc);
  }

  // Flush the meter's own trailing frame; client-facing bytes are untouched.
  mergeMeterableLine(parseSseUsageLine(buffer + decoder.decode()), acc);
  return acc;
}

/**
 * Drain a teed copy of the upstream SSE stream looking for the final
 * usage-bearing chunk, then write the usage.incurred row. Runs
 * independently of the client-facing stream — a slow or malformed tap must
 * never affect what the client receives, so every failure here is caught
 * and logged rather than propagated.
 */
function meterStreamForUsage(
  body: ReadableStream<Uint8Array>,
  brain: ResolvedBrain,
  meta: CompletionsRequestMetadata,
  upstreamOk: boolean,
): void {
  (async () => {
    const { usage, externalId } = await drainMeterStream(body);

    await recordInferenceUsage({
      sessionId: meta.sessionId,
      turnId: meta.turnId,
      warpRunId: meta.warpRunId,
      principalDid: brain.credentialDid,
      agentDid: brain.actorDid ?? meta.agentDid,
      ...turnUsageAttribution(brain),
      provider: brain.connector,
      model: brain.modelId,
      tokensIn: usage?.prompt_tokens,
      tokensOut: usage?.completion_tokens,
      explicitCostUsd: brain.connector === 'openrouter' ? usage?.cost : undefined,
      externalId,
      ...(upstreamOk ? {} : { status: 'error' }),
    });
  })().catch((err: unknown) => {
    log.warn({ err: String(err), connector: brain.connector }, 'completions passthrough: usage stream tap failed');
  });
}

/** Extract `{ id, usage }` from one `data: {...}` SSE line, or `undefined` when this line isn't a data frame. */
function parseSseUsageLine(line: string): OpenAiCompatibleMeterable | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return undefined;
  const payload = trimmed.slice(5).trim();
  if (payload === '[DONE]' || payload.length === 0) return undefined;
  try {
    return JSON.parse(payload) as OpenAiCompatibleMeterable;
  } catch {
    return undefined;
  }
}
