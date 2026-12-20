import { forEachSequential } from '../async/sequential';
import type { CorpusCallContext } from './corpus-call-context';
import {
  corpusRequest, CorpusServiceError,
  type CorpusSearchHit, type CorpusSearchParams, type CorpusSearchResult,
} from './corpus-client';
import { grantedCorpusOwners, memberCorpusOwners } from './corpus-owner';

export interface CorpusSearchLayer {
  ownerDid: string;
  status: 'searched' | 'denied';
  requiredScope?: 'corpus:read';
}

export interface LayeredCorpusSearchResult extends CorpusSearchResult {
  results: (CorpusSearchHit & { ownerDid: string })[];
  layers: CorpusSearchLayer[];
}

/** Selectors never grant authority; the shared transport rechecks every layer. */
export function validateCorpusOwners(value: unknown, onBehalfOf?: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (onBehalfOf !== undefined) throw new CorpusServiceError(400, 'ownerDids and onBehalfOf are mutually exclusive');
  if (!Array.isArray(value) || value.length < 1 || value.length > 20
    || value.some(did => typeof did !== 'string' || !/^did:[a-z0-9]+:[^\s]+$/.test(did))) {
    throw new CorpusServiceError(400, 'ownerDids must contain 1 to 20 DIDs');
  }
  return [...new Set(value as string[])];
}

/**
 * Fuse by within-partition rank: raw BM25 scores from independent indexes are
 * not comparable. Equal ranks prefer the earlier owner; scores remain intact.
 */
export async function searchLayeredCorpus(
  did: string,
  params: CorpusSearchParams,
  context: CorpusCallContext = {},
  ownerDids?: string[],
): Promise<LayeredCorpusSearchResult> {
  const principalDid = context.memberDid ?? did;
  const owners = ownerDids ?? [...new Set([
    ...await memberCorpusOwners(principalDid),
    ...await grantedCorpusOwners(principalDid),
    principalDid,
  ])];
  const layers: CorpusSearchLayer[] = [];
  const responses: { ownerDid: string; value: CorpusSearchResult }[] = [];
  await forEachSequential(owners, async ownerDid => {
    try {
      const value = await corpusRequest('POST', did, 'corpus:read', '/search', params, ownerDid, {
        ...context, searchLayer: true,
      }) as CorpusSearchResult;
      // Default discovery includes only existing corpora, not empty group stubs.
      if (ownerDids || ownerDid === principalDid || value.results.length || value.freshness?.length) {
        responses.push({ ownerDid, value });
        layers.push({ ownerDid, status: 'searched' });
      }
    } catch (error) {
      if (!(error instanceof CorpusServiceError) || error.status !== 403) throw error;
      // Never return backend text, freshness, counts or evidence from a refusal.
      layers.push({ ownerDid, status: 'denied', requiredScope: 'corpus:read' });
    }
  });
  return mergeLayers(responses, layers, params);
}

function mergeLayers(
  responses: { ownerDid: string; value: CorpusSearchResult }[],
  layers: CorpusSearchLayer[],
  params: CorpusSearchParams,
): LayeredCorpusSearchResult {
  const ranked = responses.flatMap(({ ownerDid, value }, layer) =>
    value.results.map((hit, rank) => ({ hit: { ...hit, ownerDid }, rank, layer })));
  ranked.sort((a, b) => a.rank - b.rank || a.layer - b.layer);
  const unique = new Map<string, CorpusSearchHit & { ownerDid: string }>();
  for (const { hit } of ranked) {
    const key = `${hit.ownerDid}\0${hit.source}\0${hit.id}`;
    if (!unique.has(key)) unique.set(key, hit);
  }
  const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 10) || 1));
  const budget = Math.max(0, Math.min(100_000, Math.floor(params.budget ?? 4000) || 0));
  let remaining = budget;
  const results = [...unique.values()].slice(0, limit).map(hit => ({
    ...hit,
    evidence: hit.evidence.map(quote => {
      const excerpt = quote.slice(0, remaining * 4);
      remaining -= Math.ceil(excerpt.length / 4);
      return excerpt;
    }).filter(Boolean),
  }));
  return {
    results, layers, totalHits: unique.size, tokensUsed: budget - remaining,
    freshness: responses.flatMap(({ ownerDid, value }) =>
      (value.freshness ?? []).map(source => ({ ...source, ownerDid }))),
    degraded: [...new Set(responses.flatMap(({ value }) => value.degraded ?? []))],
  };
}
