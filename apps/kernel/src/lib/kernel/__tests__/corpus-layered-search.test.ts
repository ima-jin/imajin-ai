import { beforeEach, describe, expect, it, vi } from 'vitest';
import { corpusRequest, CorpusServiceError, type CorpusSearchResult } from '../corpus-client';
import { grantedCorpusOwners, memberCorpusOwners } from '../corpus-owner';
import { searchLayeredCorpus, validateCorpusOwners } from '../corpus-layered-search';

vi.mock('../corpus-client', async original => ({
  ...await original<typeof import('../corpus-client')>(), corpusRequest: vi.fn(),
}));
vi.mock('../corpus-owner', () => ({
  grantedCorpusOwners: vi.fn(), memberCorpusOwners: vi.fn(),
}));

const SELF = 'did:imajin:self';
const ORG = 'did:imajin:org';
const hit = (id: string, score = 1) => ({
  id, score, source: 'local:workspace', title: id, type: 'doc', state: 'open',
  updated: '2026-12-20', evidence: ['known ruling evidence'],
});
const response = (results = [hit('same')]): CorpusSearchResult => ({
  results, totalHits: results.length, tokensUsed: 6,
  freshness: [{ source: 'local:workspace', ownerDid: 'untrusted', lastSync: '', threadCount: 1 }],
  mode: 'bm25', degraded: ['semantic'],
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(memberCorpusOwners).mockResolvedValue([ORG]);
  vi.mocked(grantedCorpusOwners).mockResolvedValue([]);
  vi.mocked(corpusRequest).mockResolvedValue(response());
});

describe('layered corpus search', () => {
  it('discovers orgs first, granted owners next and the acting principal last, only once each', async () => {
    vi.mocked(grantedCorpusOwners).mockResolvedValue([ORG, 'did:imajin:granted']);
    const result = await searchLayeredCorpus(SELF, { query: 'ruling' });
    expect(result.layers.map(layer => layer.ownerDid)).toEqual([ORG, 'did:imajin:granted', SELF]);
    expect(result.results.map(row => row.ownerDid)).toEqual([ORG, 'did:imajin:granted', SELF]);
    expect(result.freshness?.map(source => source.ownerDid)).toEqual([ORG, 'did:imajin:granted', SELF]);
    expect(result.totalHits).toBe(3); // Same source/id in distinct owners is not a duplicate.
    expect(result.degraded).toEqual(['semantic']);
  });

  it('fuses within-layer ranks, preferring ordered owners at comparable rank without altering raw scores', async () => {
    vi.mocked(corpusRequest)
      .mockResolvedValueOnce(response([hit('org-best', 0.8), hit('org-next', 0.5)]))
      .mockResolvedValueOnce(response([hit('own-best', 0.81), hit('own-next', 0.51)]));
    const result = await searchLayeredCorpus(SELF, { query: 'ruling' });
    expect(result.results.map(row => row.id)).toEqual(['org-best', 'own-best', 'org-next', 'own-next']);
    expect(result.results[0].score).toBe(0.8);
  });

  it('honors explicit order and skips discovery, including duplicate selectors', async () => {
    const owners = validateCorpusOwners([SELF, ORG, SELF]);
    const result = await searchLayeredCorpus(SELF, { query: 'ruling' }, {}, owners);
    expect(result.results.map(row => row.ownerDid)).toEqual([SELF, ORG]);
    expect(memberCorpusOwners).not.toHaveBeenCalled();
    expect(grantedCorpusOwners).not.toHaveBeenCalled();
  });

  it('preserves mode and ref provenance when there is only one searched partition', async () => {
    vi.mocked(memberCorpusOwners).mockResolvedValue([]);
    const provenance = { source: 'local:workspace', ref: 'commit-ref', chunks: [{ docId: 'same', contentHash: 'content-hash' }] };
    vi.mocked(corpusRequest).mockResolvedValue({ ...response(), provenance });
    const result = await searchLayeredCorpus(SELF, { query: 'ruling', source: provenance.source, ref: provenance.ref });
    expect(result.mode).toBe('bm25');
    expect(result.provenance).toEqual(provenance);
    expect(result.results[0].ownerDid).toBe(SELF);
  });

  it('reports a denied layer without leaking refusal payload or dropping own hits', async () => {
    vi.mocked(corpusRequest).mockRejectedValueOnce(new CorpusServiceError(403, 'private backend details'));
    const result = await searchLayeredCorpus(SELF, { query: 'ruling' });
    expect(result.layers).toEqual([
      { ownerDid: ORG, status: 'denied', requiredScope: 'corpus:read' },
      { ownerDid: SELF, status: 'searched' },
    ]);
    expect(result.results.map(row => row.ownerDid)).toEqual([SELF]);
    expect(result.freshness).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('private backend details');
  });

  it('distinguishes all-denied from authorized empty corpora', async () => {
    vi.mocked(corpusRequest).mockRejectedValue(new CorpusServiceError(403, 'denied'));
    const denied = await searchLayeredCorpus(SELF, { query: 'ruling' });
    expect(denied.results).toEqual([]);
    expect(denied.layers.every(layer => layer.status === 'denied')).toBe(true);
    vi.mocked(corpusRequest).mockResolvedValue({ results: [], totalHits: 0, tokensUsed: 0, freshness: [] });
    const empty = await searchLayeredCorpus(SELF, { query: 'ruling' });
    expect(empty.layers).toEqual([{ ownerDid: SELF, status: 'searched' }]);
    const explicit = await searchLayeredCorpus(SELF, { query: 'ruling' }, {}, [ORG]);
    expect(explicit.layers).toEqual([{ ownerDid: ORG, status: 'searched' }]);
  });

  it('deduplicates within an owner and applies one result limit and evidence budget', async () => {
    vi.mocked(corpusRequest).mockResolvedValue(response([hit('same'), hit('same'), hit('other')]));
    const result = await searchLayeredCorpus(SELF, { query: 'ruling', limit: 2, budget: 1 });
    expect(result.results).toHaveLength(2);
    expect(result.totalHits).toBe(4);
    expect(result.results.map(row => row.evidence)).toEqual([['know'], []]);
    expect(result.tokensUsed).toBe(1);
    const noBudget = await searchLayeredCorpus(SELF, { query: 'ruling', budget: 0 });
    expect(noBudget.tokensUsed).toBe(0);
    expect(noBudget.results.every(row => row.evidence.length === 0)).toBe(true);
  });

  it.each([400, 404, 500, 502])('does not disguise service failure %s as a denied layer or successful partial result', async status => {
    vi.mocked(corpusRequest).mockRejectedValueOnce(new CorpusServiceError(status, 'unavailable'));
    await expect(searchLayeredCorpus(SELF, { query: 'ruling' })).rejects.toMatchObject({ status });
  });

  it('fails closed on authorization discovery/storage failure', async () => {
    vi.mocked(memberCorpusOwners).mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(searchLayeredCorpus(SELF, { query: 'ruling' })).rejects.toThrow('storage unavailable');
    expect(corpusRequest).not.toHaveBeenCalled();
  });

  it('uses a delegated principal for discovery and retains the agent signer at every transport boundary', async () => {
    const context = { memberDid: SELF, actorDid: 'did:imajin:agent', tool: 'corpus_search' };
    await searchLayeredCorpus('did:imajin:agent', { query: 'ruling' }, context);
    expect(memberCorpusOwners).toHaveBeenCalledWith(SELF);
    for (const owner of [ORG, SELF]) {
      expect(corpusRequest).toHaveBeenCalledWith(
        'POST', 'did:imajin:agent', 'corpus:read', '/search', { query: 'ruling' }, owner, { ...context, searchLayer: true },
      );
    }
  });
});

describe('ownerDids validation', () => {
  it.each([null, [], '', {}, 1, ['org'], [null], ['did:imajin:has space'], Array(21).fill(SELF)])('refuses invalid selector %j', value => {
    expect(() => validateCorpusOwners(value)).toThrow('ownerDids must contain 1 to 20 DIDs');
    expect(corpusRequest).not.toHaveBeenCalled();
  });
  it('rejects ambiguous onBehalfOf and ownerDids', () => {
    expect(() => validateCorpusOwners([SELF], ORG)).toThrow('mutually exclusive');
  });
  it('allows omission and the maximum list size', () => {
    expect(validateCorpusOwners(undefined)).toBeUndefined();
    expect(validateCorpusOwners(Array.from({ length: 20 }, (_, i) => `did:imajin:org${i}`))).toHaveLength(20);
  });
});
