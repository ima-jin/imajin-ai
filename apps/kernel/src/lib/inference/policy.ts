/**
 * Inference policy layer (#1213) — where the brain gets plugged in.
 *
 * Signature: infer(ctx, vocab, credentialContext) → CandidateIntent[]
 *
 * The vocabulary supplies the intent schema (systemPrompt + consent tiers); the
 * MODEL comes from a sealed connector card via `resolveBrain` (#1621). Two axes
 * decide which card:
 *   - WHOSE credential (#1624): the acting owner DID first, then the invoking
 *     app/org DID, so an app can subsidise compute without moving attribution.
 *   - WHICH provider (#1621): each DID's sealed connectors, in resolver order.
 *
 * The kernel holds no model credential of its own and there is no env fallback,
 * so the credential context is required rather than optional — a call with no
 * DID has no brain to run on, and making it optional is exactly how the capture
 * route silently lost per-DID resolution.
 */

import { eq } from 'drizzle-orm';
import { APICallError } from 'ai';
import { db, inferenceSessions } from '@/src/db';
import { getModel, generateText } from '@imajin/llm/model';
import { createLogger } from '@imajin/logger';
import { resolveBrain, ModelDeprecatedError, type BrainCredentialContext, type ResolvedBrain } from './brain';
import type { CandidateIntent, InferenceContext, IntentVocabulary } from './types';
import { inferenceText } from './org-inference-safety';
import { ExternalMcpError } from '@/src/lib/kernel/external-mcp-policy';

const log = createLogger('kernel:inference:policy');

/**
 * Owner/app DID context for credential resolution (#1624).
 *
 * Declared by the brain resolver, which owns the walk order; re-exported here
 * because callers reach it through `infer`.
 */
export type ModelCredentialContext = BrainCredentialContext;

const SYSTEM_SUFFIX = `
Respond with a JSON array of candidate intents, ranked by confidence (highest first).
Each object must have exactly these fields:
  intentType: string   — one of the intent types listed above
  confidence: number   — 0.0 to 1.0
  metadata: object     — structured payload extracted from the transcript
Return ONLY the JSON array, no surrounding text.
`.trim();

/**
 * Run the inference policy: transcript + priors + vocab → ranked CandidateIntent[].
 *
 * Updates the session row with the resulting candidate intents and advances
 * status to ready for consent gate.
 *
 * @param credentialContext - Whose sealed card may supply the model: the acting
 *   owner DID, optionally with an invoking app/org DID that may subsidise it
 *   (#1624). A bare string is treated as the owner DID. Required: there is no
 *   kernel-owned or env-var brain, so a call with no DID cannot resolve a
 *   credential. Throws `NoBrainSealedError` when none of the DIDs has sealed one.
 *   Consent and attribution stay attached to the owner DID regardless of which
 *   DID paid.
 */
export async function infer(
  ctx: InferenceContext,
  vocab: IntentVocabulary,
  credentialContext: string | ModelCredentialContext,
): Promise<CandidateIntent[]> {
  let rawText: string;
  // Set once brain resolution succeeds, so the catch block below can tell a
  // 404 from the chat-completions call (this DID's model, now dead upstream)
  // apart from a 404 that could theoretically surface from resolving the
  // brain itself (#1818) — the latter has no sealed model to name.
  let brain: ResolvedBrain | undefined;
  try {
    // Brain resolution is inside the try so a missing connection marks the
    // session failed like any other policy failure — otherwise the session
    // would sit in `inferring` forever with no candidates and no explanation.
    brain = await resolveBrain(credentialContext);
    const model = getModel(brain.provider, brain.modelId, {
      apiKey: brain.apiKey,
      ...(brain.baseURL === undefined ? {} : { baseURL: brain.baseURL }),
    });

    const systemPrompt = `${vocab.systemPrompt}\n\n${SYSTEM_SUFFIX}`;
    const userMessage = buildUserMessage(ctx);

    log.info(
      {
        sessionId: ctx.sessionId,
        vocab: vocab.name,
        connector: brain.connector,
        // Which DID's card paid — the owner's own, or the app subsidising it.
        credentialDid: brain.credentialDid,
        model: brain.modelId,
      },
      'running inference policy',
    );

    // maxRetries caps the AI SDK's OWN retry loop on top of this single call.
    // The default is 2 (3 attempts total) — on a genuine upstream 429 that
    // means one user request silently fans out into 3 rate-limited calls,
    // which is how a single request produced "Failed after 3 attempts" (#1764).
    // 1 retry is enough to absorb a transient blip; anything more just makes a
    // rate limit worse, and the caller (this pipeline, or its own caller) is
    // better positioned to decide whether/when to retry.
    const result = await generateText({
      model,
      system: systemPrompt,
      prompt: userMessage,
      maxRetries: 1,
    });
    rawText = inferenceText(brain, result.text);
  } catch (err) {
    if (brain?.orgUsage) {
      await markSessionFailed(ctx.sessionId);
      throw new ExternalMcpError(502, 'Organization inference upstream unavailable');
    }
    // #1818: the model sealed on a connector card can be retired upstream
    // after selection — Google (and other providers) keep dead model ids in
    // their own models-list API, so pick-time validation narrows this window
    // but cannot close it. Surface a 404/NotFound on the chat-completions
    // call as a typed, named error instead of letting it fall through to the
    // generic 500 below — the capture route maps this to 422 model_deprecated
    // so the UI can point the user back at the picker instead of reporting an
    // opaque crash.
    if (
      brain !== undefined &&
      APICallError.isInstance(err) &&
      (err.statusCode === 404 || /not found/i.test(err.message))
    ) {
      const deprecatedErr = new ModelDeprecatedError(brain.connector, brain.modelId);
      log.error(
        { err: String(err), sessionId: ctx.sessionId, connector: brain.connector, model: brain.modelId },
        'LLM inference failed: selected model retired upstream',
      );
      await markSessionFailed(ctx.sessionId);
      throw deprecatedErr;
    }

    // Rethrow the original error rather than wrapping it: the capture route
    // matches on error identity (NoBrainSealedError, RetryError, etc.) to
    // return typed HTTP responses (#1764). Wrapping in a generic Error here
    // erased that identity before it ever reached the route.
    log.error({ err: String(err), sessionId: ctx.sessionId }, 'LLM inference failed');
    await markSessionFailed(ctx.sessionId);
    throw err;
  }

  // Parse the JSON array from the model response.
  const candidates = parseCandidates(rawText, vocab, ctx.sessionId);

  // Persist candidate intents and advance session status.
  await db
    .update(inferenceSessions)
    .set({ candidateIntents: candidates, status: 'policy_done', updatedAt: new Date() })
    .where(eq(inferenceSessions.id, ctx.sessionId));

  log.info(
    { sessionId: ctx.sessionId, count: candidates.length, top: candidates[0]?.intentType },
    'inference policy complete',
  );

  return candidates;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function markSessionFailed(sessionId: string): Promise<void> {
  await db
    .update(inferenceSessions)
    .set({ status: 'failed', updatedAt: new Date() })
    .where(eq(inferenceSessions.id, sessionId));
}

function buildUserMessage(ctx: InferenceContext): string {
  const lines: string[] = [
    `Transcript: ${ctx.transcript || '(empty)'}`,
    `Time of day: ${ctx.priors.timeOfDay}`,
  ];
  if (ctx.priors.recentConnectionDids.length > 0) {
    lines.push(`Recent connections: ${ctx.priors.recentConnectionDids.join(', ')}`);
  }
  if (ctx.priors.recentActivitySummary) {
    lines.push(`Recent activity: ${ctx.priors.recentActivitySummary}`);
  }
  return lines.join('\n');
}

function parseCandidates(
  rawText: string,
  vocab: IntentVocabulary,
  sessionId: string,
): CandidateIntent[] {
  try {
    // Strip any markdown code fences the model may have added.
    const cleaned = rawText.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim();
    const parsed = JSON.parse(cleaned) as unknown;
    if (!Array.isArray(parsed)) throw new Error('Expected array');

    return parsed
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => ({
      intentType: typeof item['intentType'] === 'string' ? item['intentType'] : '',
        confidence: Number(item['confidence'] ?? 0),
        metadata: (typeof item['metadata'] === 'object' && item['metadata'] !== null)
          ? (item['metadata'] as Record<string, unknown>)
          : {},
        consentTier: vocab.resolveConsentTier(typeof item['intentType'] === 'string' ? item['intentType'] : ''),
      }))
      .filter((c) => c.intentType !== '')
      .sort((a, b) => b.confidence - a.confidence);
  } catch (err) {
    log.warn({ err: String(err), rawText, sessionId }, 'Failed to parse inference response');
    return [];
  }
}
