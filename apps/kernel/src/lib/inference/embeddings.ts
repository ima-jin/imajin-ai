import type { ResolvedBrain } from './brain';
import type { CompletionsRequestMetadata } from './completions/types';
import { fetchUpstream } from './completions/errors';
import { recordInferenceUsage } from './usage-ledger';
import { egressSafeFetch } from '@/src/lib/kernel/egress-fetch';
import { stripTrailingSlashes } from '@/src/lib/kernel/utils';
import { turnUsageAttribution } from './turn-usage';
import { inferenceText } from './org-inference-safety';

export interface EmbeddingsBody {
  model: string;
  input: string | string[];
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Same credential, ledger and budget resource as chat; the upstream key stays kernel-side. */
export async function forwardEmbeddings(
  brain: ResolvedBrain, body: EmbeddingsBody, meta: CompletionsRequestMetadata,
): Promise<Response> {
  if (!brain.baseURL) throw new Error('Embeddings endpoint unavailable');
  const url = `${stripTrailingSlashes(brain.baseURL)}/embeddings`;
  const init = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(brain.apiKey ? { Authorization: `Bearer ${brain.apiKey}` } : {}),
    },
    // Project explicitly: callers cannot inject provider options or identity fields.
    body: JSON.stringify({ model: body.model, input: body.input, encoding_format: 'float' }),
  };
  const response = brain.connector === 'local'
    ? await egressSafeFetch(url, init, { connector: brain.connector, timeoutMs: 30_000, pinnedIp: brain.pinnedIp })
    : await fetchUpstream(brain.connector, url, init, 30_000);
  const text = inferenceText(brain, await response.text());
  let parsed: { usage?: { prompt_tokens?: unknown; cost?: unknown }; id?: unknown } | undefined;
  try { parsed = JSON.parse(text); } catch { /* Unknown usage is still a metered attempt. */ }
  const cost = parsed?.usage?.cost;
  await recordInferenceUsage({
    ...meta,
    principalDid: brain.credentialDid,
    ...turnUsageAttribution(brain),
    agentDid: brain.actorDid ?? meta.agentDid,
    provider: brain.connector,
    model: body.model,
    tokensIn: tokenCount(parsed?.usage?.prompt_tokens),
    tokensOut: 0,
    explicitCostUsd: brain.connector === 'openrouter' && typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
      ? cost : undefined,
    externalId: typeof parsed?.id === 'string' ? parsed.id : undefined,
    metadata: { format: 'embeddings' },
    ...(response.ok ? {} : { status: 'error' as const }),
  });
  // Do not relay upstream diagnostics: they may echo credential-bearing request headers.
  if (!response.ok) return Response.json({ error: 'embeddings_unavailable' }, { status: response.status });
  return new Response(text, { headers: { 'Content-Type': 'application/json' } });
}
