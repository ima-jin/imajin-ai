/**
 * Shared route scaffolding for the Anthropic Messages passthrough routes
 * (#1959): `POST /infer/v1/messages`, `POST /infer/v1/messages/count_tokens`,
 * and `GET /infer/v1/models`.
 *
 * These three routes share every concern EXCEPT the actual upstream call:
 * rate limiting, `infer:completions` auth, CORS, brain resolution forced to
 * the `anthropic` connector, and pipeline-error mapping. Factoring that out
 * here — rather than copying `/infer/v1/chat/completions`'s inline version
 * into three new files — is what keeps this feature's SonarCloud duplication
 * contribution near zero; the OpenAI-compatible route's own inline version
 * is intentionally left as-is (it has different dispatch logic and is not
 * this module's concern).
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import type { Logger } from '@imajin/logger';
import { corsHeaders } from '@/src/lib/kernel/cors';
import { rateLimit, getClientIP } from '@imajin/config';
import { resolveInferenceAuth, type InferenceAuthContext, type VerifiedInferenceOrgContext } from '../auth';
import { resolveBrain, type ResolvedBrain, type ResolveBrainOptions } from '../brain';
import { mapBrainErrorToHttp } from '../brain-http-errors';
import { mapUpstreamErrorToHttp } from '../completions/errors';
import type { ConnectionCaller } from '@/src/lib/kernel/connection-principal';
import { inferenceBrainContext } from '../route-context';

/** Same scope as #1925's completions passthrough — no new scope for this wire format. */
export const ANTHROPIC_MESSAGES_SCOPE = 'infer:completions';

/** Every route in this family speaks Anthropic's wire format exclusively — see `resolveAnthropicBrain`. */
const ANTHROPIC_ONLY = ['anthropic'] as const;

export interface GuardedAuth extends InferenceAuthContext {
  cors: Record<string, string>;
}

export type GuardResult<T> = { ok: true; value: T } | { ok: false; response: NextResponse };

/** Rate limit + `infer:completions` auth, common to every route in this family. */
export async function guardAnthropicAuth(request: NextRequest): Promise<GuardResult<GuardedAuth>> {
  const cors = corsHeaders(request);

  const ip = getClientIP(request);
  const rl = rateLimit(`infer-anthropic:${ip}`, 30, 60_000);
  if (rl.limited) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Too many requests', retryAfter: rl.retryAfter },
        { status: 429, headers: { ...cors, 'Retry-After': String(rl.retryAfter) } },
      ),
    };
  }

  const auth = await resolveInferenceAuth(request, ANTHROPIC_MESSAGES_SCOPE);
  if (!auth.ok) {
    return { ok: false, response: NextResponse.json({ error: auth.error }, { status: auth.status, headers: cors }) };
  }

  return { ok: true, value: { cors, ...auth.context } };
}

export interface GuardedRequest extends GuardedAuth {
  bodyText: string;
}

/** {@link guardAnthropicAuth}, plus reading (and requiring a non-empty) request body — for the two `POST` routes. */
export async function guardAnthropicRequest(request: NextRequest): Promise<GuardResult<GuardedRequest>> {
  const authResult = await guardAnthropicAuth(request);
  if (!authResult.ok) return authResult;

  const { cors } = authResult.value;
  const bodyText = await request.text();
  if (!bodyText) {
    return { ok: false, response: NextResponse.json({ error: 'Request body is required' }, { status: 400, headers: cors }) };
  }

  return { ok: true, value: { ...authResult.value, bodyText } };
}

/**
 * Resolve the sealed Anthropic connector for this caller, forced to the
 * `anthropic` connector only. This route family speaks Anthropic's wire
 * format exclusively, so a principal whose only sealed brain is a
 * different provider (e.g. xAI) must fail closed with `NoBrainSealedError`
 * here rather than silently resolving a credential that cannot serve
 * Anthropic-shaped bytes — see `resolveBrain`'s `ResolveBrainOptions` doc.
 *
 * `model` (#2195) threads the client's requested model id through as the
 * routing key among this DID's sealed Anthropic-shaped cards, exactly like
 * the OpenAI-compatible completions route already does for its own table.
 */
export function resolveAnthropicBrain(
  ownerDid: string,
  appDid: string | undefined,
  model?: string,
  orgContext?: VerifiedInferenceOrgContext,
  caller?: ConnectionCaller,
  turn?: { reference: unknown },
): Promise<ResolvedBrain> {
  const options: ResolveBrainOptions = model ? { connectors: ANTHROPIC_ONLY, model } : { connectors: ANTHROPIC_ONLY };
  const context = appDid || orgContext || caller
    ? { ownerDid, ...(appDid ? { appDid } : {}), ...(orgContext ? { orgContext } : {}), ...(caller ? { caller } : {}) } : ownerDid;
  return resolveBrain(turn && typeof context !== 'string' ? inferenceBrainContext(context, turn) : context, options);
}

/**
 * Best-effort extraction of the client's requested `model` field from the
 * raw Anthropic Messages body (#2195) — used only to pick which sealed
 * connector serves the call. The sealed connector's own `modelId` still wins
 * in the forwarded request (see `applySealedModel`); this never overrides
 * that. Never throws: an unparseable body is caught by the route's own JSON
 * validation a moment later (`applySealedModel`), so this quietly returns
 * `undefined` instead of duplicating that error path.
 */
export function extractRequestedModel(bodyText: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;

  const model = (parsed as Record<string, unknown>).model;
  return typeof model === 'string' ? model : undefined;
}

/** Attaches CORS headers to an adapter's response without altering its body/status. */
export function withCorsHeaders(response: Response, cors: Record<string, string>): Response {
  for (const [key, value] of Object.entries(cors)) {
    response.headers.set(key, value);
  }
  return response;
}

/**
 * Map a pipeline failure to a typed HTTP response, shared by every route in
 * this family — the same two-mapper composition
 * `/infer/v1/chat/completions`'s `handleCompletionsError` uses.
 */
export function mapAnthropicPipelineError(
  err: unknown,
  ownerDid: string,
  cors: Record<string, string>,
  log: Logger,
  logScope: string,
  fallback: { error: string; message: string },
): NextResponse {
  const mapped = mapBrainErrorToHttp(err) ?? mapUpstreamErrorToHttp(err);
  if (mapped) {
    log.warn({ ownerDid, error: mapped.body['error'], detail: mapped.body['detail'] }, `${logScope}: pipeline error`);
    return NextResponse.json(mapped.body, { status: mapped.status, headers: cors });
  }

  log.error({ err: String(err), ownerDid }, `${logScope}: pipeline failed`);
  return NextResponse.json(
    { error: fallback.error, message: fallback.message, detail: String(err) },
    { status: 500, headers: cors },
  );
}
