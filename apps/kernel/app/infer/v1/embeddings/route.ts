import { NextRequest, NextResponse } from 'next/server';
import { rateLimit, getClientIP } from '@imajin/config';
import { corsHeaders } from '@/src/lib/kernel/cors';
import { resolveInferenceAuth } from '@/src/lib/inference/auth';
import { inferenceBrainContext, inferenceTurnReference } from '@/src/lib/inference/route-context';
import { resolveBrain } from '@/src/lib/inference/brain';
import { mapBrainErrorToHttp } from '@/src/lib/inference/brain-http-errors';
import { mapUpstreamErrorToHttp } from '@/src/lib/inference/completions/errors';
import { forwardEmbeddings, type EmbeddingsBody } from '@/src/lib/inference/embeddings';
import { enforceSpendCap } from '@/src/lib/inference/spend-cap';
import { resolveSessionHeaders } from '@/src/lib/inference/session-headers';
import { connectorRegistryId, readConnectorRegistration } from '@/src/lib/kernel/connector-registry-store';

export const dynamic = 'force-dynamic';

function validBody(body: unknown): body is EmbeddingsBody {
  if (!body || typeof body !== 'object') return false;
  const { model, input } = body as Partial<EmbeddingsBody>;
  if (typeof model !== 'string' || !model.trim() || model.length > 256) return false;
  const inputs = Array.isArray(input) ? input : [input];
  return inputs.length > 0 && inputs.length <= 2048
    && inputs.every(value => typeof value === 'string' && value.trim().length > 0)
    && Buffer.byteLength(JSON.stringify(inputs), 'utf8') <= 1_000_000;
}

export async function POST(request: NextRequest) {
  const cors = corsHeaders(request);
  const limited = rateLimit(`infer-v1-embeddings:${getClientIP(request)}`, 30, 60_000);
  if (limited.limited) return NextResponse.json({ error: 'Too many requests' }, {
    status: 429, headers: { ...cors, 'Retry-After': String(limited.retryAfter) },
  });
  const auth = await resolveInferenceAuth(request, 'infer:completions');
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status, headers: cors });
  let body: unknown;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: cors });
  }
  if (!validBody(body)) return NextResponse.json({ error: 'A model and non-empty text input (at most 2048 strings / 1MB) are required' }, { status: 400, headers: cors });
  try {
    const brain = await resolveBrain(inferenceBrainContext(auth.context, inferenceTurnReference(request, body)), {
      model: body.model,
      connectors: ['gemini', 'xai', 'openai', 'moonshot', 'zai', 'local', 'openrouter'],
    });
    // Chat's default-model fallback must never turn an embeddings call into a chat-model call.
    if (brain.modelId !== body.model) return NextResponse.json({ error: 'embeddings_model_unavailable' }, { status: 404, headers: cors });
    const registration = await readConnectorRegistration(brain.credentialDid, brain.connector);
    await enforceSpendCap(registration?.id ?? connectorRegistryId(brain.credentialDid, brain.connector), registration?.spendCap);
    const response = await forwardEmbeddings(brain, body, {
      ...resolveSessionHeaders(request), agentDid: auth.context.appDid,
    });
    for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
    return response;
  } catch (error) {
    const mapped = mapBrainErrorToHttp(error) ?? mapUpstreamErrorToHttp(error);
    return NextResponse.json({ error: mapped?.body.error ?? 'embeddings_unavailable' }, { status: mapped?.status ?? 503, headers: cors });
  }
}

export { corsOptions as OPTIONS } from '@/src/lib/kernel/cors';
