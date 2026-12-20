/**
 * MCP corpus proxy tools (#1730).
 *
 * The kernel is the auth gateway; the corpus engine (`apps/corpus/`, #1728) is
 * the backend that actually indexes and searches threads. These tools do
 * nothing but:
 *   1. Check the caller's scope (`corpus:read` / `corpus:write`), via the same
 *      per-tool `requiredScope` gate every other MCP tool uses (server.ts).
 *   2. Resolve an optional onBehalfOf corpus target, checking its live
 *      owner-issued grant in the shared transport before minting a claim.
 *   3. Return whatever the corpus service answered.
 *
 * No indexing/search/sync logic lives here — see apps/corpus/src/engine for
 * that. The kernel does not depend on apps/corpus; the two talk HTTP.
 *
 * Template: modelled on tools/inference.ts + tools/warp.ts (thin proxy to an
 * out-of-process service, in-band error return, ctx.did as the owner key).
 * Shared transport owns grant checks, claim minting and delegated access audit.
 */
import type { McpTool, McpToolContext } from '../types';
import type { CorpusCallContext } from '../../kernel/corpus-call-context';
import { str, num, json } from './utils';
import type { CorpusAccessScope } from '../../kernel/corpus-access-claim';
import { corpusRequest as requestCorpus, searchCorpus, CorpusServiceError, type CorpusSearchParams } from '../../kernel/corpus-client';
import { searchLayeredCorpus, validateCorpusOwners } from '../../kernel/corpus-layered-search';

// ── HTTP proxy ─────────────────────────────────────────────────────────────

/**
 * Call `/corpus/:did/<path>` on the corpus service and return the parsed JSON
 * body. Every call carries a fresh, kernel-signed `CorpusAccessClaim` (#1772)
 * scoped to `did`/`scope` (see `corpus-http.ts`, shared with the dashboard's
 * `corpus-client.ts`), so the corpus service can verify the caller may act as
 * `did` without a per-request callback to the kernel. Throws on a non-2xx
 * response so the MCP dispatch's try/catch in server.ts turns it into an
 * in-band `isError` result, same as every other tool's failure path.
 */
async function corpusRequest(
  method: 'GET' | 'POST' | 'DELETE',
  did: string,
  scope: CorpusAccessScope,
  path: string,
  body?: unknown,
  context?: CorpusCallContext & { targetDid?: string; tool: string; ownerDids?: string[] },
): Promise<unknown> {
  try {
    return path === '/search'
      ? await searchCorpusRequest(did, body as CorpusSearchParams, context)
      : await requestCorpus(method, did, scope, path, body, context?.targetDid, context);
  } catch (error) {
    if (error instanceof CorpusServiceError) {
      error.message = `corpus_service_error: ${error.status} ${error.message}`;
    }
    throw error;
  }
}

async function searchCorpusRequest(
  did: string, params: CorpusSearchParams,
  context?: CorpusCallContext & { targetDid?: string; tool: string; ownerDids?: string[] },
) {
  // Explicit legacy targets and source-pinned calls keep their single-owner contract.
  if (!context?.ownerDids && (context?.targetDid !== undefined || params.source)) {
    return searchCorpus(did, params, context);
  }
  return searchLayeredCorpus(did, params, context, context?.ownerDids);
}

// ── Arg helpers ─────────────────────────────────────────────────────────────

const targetSchema = {
  type: 'string',
  pattern: String.raw`^did:[a-z0-9]+:[^\s]+$`,
  description: 'Target corpus DID. Active org members can read; owners/admins can write. Explicit owner grants also work. Agents need a live corpus-scoped delegation and cannot exceed their principal.',
} as const;

function operationContext(args: Record<string, unknown>, tool: string, ctx: McpToolContext) {
  const targetDid = args.onBehalfOf;
  if (targetDid !== undefined && (typeof targetDid !== 'string' || !/^did:[a-z0-9]+:[^\s]+$/.test(targetDid))) {
    throw new CorpusServiceError(400, 'onBehalfOf must be a DID');
  }
  return {
    targetDid: targetDid as string | undefined, tool,
    ...(ctx.actingFor ? { memberDid: ctx.actingFor, actorDid: ctx.did } : {}),
    ...(ctx.connectionCaller ? { actorDid: ctx.connectionCaller.actorDid } : {}),
  };
}

/** A single string, or an array of strings — the shape `state`/`type` take. */
function stringOrStringArray(args: Record<string, unknown>, key: string): string | string[] | undefined {
  const value = args[key];
  if (typeof value === 'string' && value.length > 0) return value;
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value as string[];
  return undefined;
}

function stringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  return Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]) : undefined;
}

// ── corpus_search ────────────────────────────────────────────────────────────

const stringOrArraySchema = {
  oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
} as const;

const searchTool: McpTool = {
  name: 'corpus_search',
  requiredScope: 'corpus:read',
  description:
    'Search your corpus for prior threads matching a query. Returns evidence (quotes ' +
    '+ state + link), not conclusions. Defaults to org corpora first, then your principal corpus; ' +
    'ownerDids selects ordered layers with per-hit ownerDid and denied-layer reporting. Requires corpus:read on each layer.',
  inputSchema: {
    type: 'object',
    properties: {
      onBehalfOf: targetSchema,
      ownerDids: {
        type: 'array', minItems: 1, maxItems: 20, items: targetSchema,
        description: 'Ordered corpus owner DIDs; duplicates collapse. Mutually exclusive with onBehalfOf. Omit for member orgs, granted corpora, then the acting principal. Source-pinned calls without this list remain single-owner.',
      },
      query: { type: 'string', description: 'Search query text.' },
      kind: { type: 'string', enum: ['decision'], description: 'Return projected DECISION cards and rulings with verbatim evidence and provenance.' },
      sourceType: { type: 'string', description: 'Filter by source type, e.g. "github" or "discord".' },
      source: { type: 'string', description: 'Filter by a specific source, e.g. "github:ima-jin/imajin-ai".' },
      state: {
        ...stringOrArraySchema,
        description: 'Filter by thread state (or a list of states), e.g. "open" or ["open", "draft"].',
      },
      type: {
        ...stringOrArraySchema,
        description: 'Filter by thread type (or a list of types), e.g. "issue" or ["issue", "pr"].',
      },
      labels: { type: 'array', items: { type: 'string' }, description: 'Filter by label names.' },
      author: { type: 'string', description: 'Filter by author.' },
      limit: { type: 'number', description: 'Max results to return.' },
      budget: { type: 'number', description: 'Token budget for evidence excerpts.' },
      ref: {
        type: 'string',
        description:
          'Pin results to a previously-ingested git sha for "source", for reproducible retrieval. Requires "source".',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const query = str(args, 'query');
    if (query === undefined) throw new CorpusServiceError(400, 'query is required');
    if (args.kind !== undefined && args.kind !== 'decision') {
      throw new CorpusServiceError(400, 'kind must be decision');
    }

    const context = operationContext(args, 'corpus_search', ctx);
    const ownerDids = validateCorpusOwners(args.ownerDids, context.targetDid);
    const sourceType = str(args, 'sourceType');
    const source = str(args, 'source');
    const state = stringOrStringArray(args, 'state');
    const type = stringOrStringArray(args, 'type');
    const labels = stringArray(args, 'labels');
    const author = str(args, 'author');
    const limit = num(args, 'limit');
    const budget = num(args, 'budget');
    const ref = str(args, 'ref');

    const result = await corpusRequest('POST', ctx.did, 'corpus:read', '/search', {
      query,
      ...(args.kind === 'decision' ? { kind: 'decision' } : {}),
      ...(sourceType === undefined ? {} : { sourceType }),
      ...(source === undefined ? {} : { source }),
      ...(state === undefined ? {} : { state }),
      ...(type === undefined ? {} : { type }),
      ...(labels === undefined ? {} : { labels }),
      ...(author === undefined ? {} : { author }),
      ...(limit === undefined ? {} : { limit }),
      ...(budget === undefined ? {} : { budget }),
      ...(ref === undefined ? {} : { ref }),
    }, { ...context, ownerDids });

    return json(result);
  },
};

// ── corpus_load ──────────────────────────────────────────────────────────────

const loadTool: McpTool = {
  name: 'corpus_load',
  requiredScope: 'corpus:write',
  description: 'Load thread documents into your corpus from a source. Requires an active corpus:write grant.',
  inputSchema: {
    type: 'object',
    properties: {
      onBehalfOf: targetSchema,
      source: { type: 'string', description: 'The source these documents came from, e.g. "github:ima-jin/imajin-ai".' },
      documents: {
        type: 'array',
        items: { type: 'object' },
        description: 'ThreadDocument objects to ingest (issues, PRs, discussions, docs, etc.).',
      },
    },
    required: ['source', 'documents'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const source = str(args, 'source');
    if (source === undefined) throw new CorpusServiceError(400, 'source is required');

    const documents = args.documents;
    if (!Array.isArray(documents)) throw new CorpusServiceError(400, 'documents must be an array of ThreadDocument');

    const result = await corpusRequest('POST', ctx.did, 'corpus:write', '/ingest', documents, operationContext(args, 'corpus_load', ctx));
    return json(result);
  },
};

// ── corpus_sync ──────────────────────────────────────────────────────────────

const syncTool: McpTool = {
  name: 'corpus_sync',
  requiredScope: 'corpus:write',
  description: 'Trigger incremental refresh of corpus sources. Requires an active corpus:write grant.',
  inputSchema: {
    type: 'object',
    properties: {
      onBehalfOf: targetSchema,
      source: { type: 'string', description: 'Optional source to sync. Omit to sync every source.' },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const source = str(args, 'source');
    const result = await corpusRequest('POST', ctx.did, 'corpus:write', '/sync', source === undefined ? {} : { source }, operationContext(args, 'corpus_sync', ctx));
    return json(result);
  },
};

// ── corpus_status ────────────────────────────────────────────────────────────

const statusTool: McpTool = {
  name: 'corpus_status',
  requiredScope: 'corpus:read',
  description:
    "Show what's indexed in your corpus — sources, thread counts, freshness. Requires an active corpus:read grant.",
  inputSchema: { type: 'object', properties: { onBehalfOf: targetSchema }, additionalProperties: false },
  async handler(args, ctx) {
    const result = await corpusRequest('GET', ctx.did, 'corpus:read', '/status', undefined, operationContext(args, 'corpus_status', ctx));
    return json(result);
  },
};

const sourcesListTool: McpTool = {
  name: 'corpus_sources_list',
  requiredScope: 'corpus:read',
  description: 'List corpus sources and freshness. Requires corpus:read on the target corpus.',
  inputSchema: statusTool.inputSchema,
  async handler(args, ctx) {
    return json(await corpusRequest('GET', ctx.did, 'corpus:read', '/status', undefined, operationContext(args, 'corpus_sources_list', ctx)));
  },
};

function sourceTool(remove: boolean): McpTool {
  const name = remove ? 'corpus_source_remove' : 'corpus_source_add';
  return {
    name,
    requiredScope: 'corpus:write',
    description: `${remove ? 'Remove' : 'Register'} a corpus source. Requires corpus:write on the target corpus. GitHub credentials use the owner connector reference only.`,
    inputSchema: {
      type: 'object',
      properties: {
        onBehalfOf: targetSchema,
        source: { type: 'string', minLength: 1 },
        ...(!remove ? { credentialRef: { type: 'string', description: 'Owner GitHub connector reference, e.g. github:work. Never a token.' } } : {}),
      },
      required: ['source'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const source = str(args, 'source');
      if (!source?.trim()) throw new CorpusServiceError(400, 'source is required');
      const credentialRef = args.credentialRef;
      if (credentialRef !== undefined && (typeof credentialRef !== 'string' || !credentialRef.startsWith('github:') || credentialRef.length <= 7)) {
        throw new CorpusServiceError(400, 'credentialRef must be an owner GitHub connector reference');
      }
      return json(await corpusRequest(
        remove ? 'DELETE' : 'POST', ctx.did, 'corpus:write', remove ? '/source' : '/sources',
        { source, ...(!remove && credentialRef !== undefined ? { credentialRef } : {}) },
        operationContext(args, name, ctx),
      ));
    },
  };
}

export const corpusTools: McpTool[] = [searchTool, loadTool, syncTool, statusTool, sourcesListTool, sourceTool(false), sourceTool(true)];
