/**
 * Error → HTTP mapping for the Warp connector routes (#1428).
 *
 * Shared by the dispatch and run-status routes so both fail identically. Kept
 * separate from `dispatch.ts` because that module must stay usable from non-HTTP
 * callers (MCP tools), which have no NextResponse.
 *
 * Nothing here can leak the sealed Warp Agent key: gate failures are our own
 * error strings, and upstream failures arrive already reduced to RFC-7807
 * problem metadata by {@link WarpApiError}.
 */
import { NextResponse } from 'next/server';
import { CorpusContextError } from './corpus-context';
import { WarpApiError, WarpBriefEventError, WarpBriefSizeError, WarpHostError, WarpHostMismatchError, WarpRunAccessError } from './errors';
import { ExternalMcpError } from '@/src/lib/kernel/external-mcp-policy';

/** Status Warp returned, mapped to what *our* caller should see. */
function statusForUpstream(upstream: number): number {
  // Do not invite re-authentication against Imajin for a rejected Warp key.
  // A typed 403 remains actionable without intermediaries replacing a 502 body.
  if (upstream === 401 || upstream === 403) return 403;
  if (upstream >= 500) return 502;
  return upstream;
}
function upstreamErrorResponse(err: WarpApiError, cors: Record<string, string>, orgHeldKey: boolean): NextResponse {
  if (err.status === 401 || err.status === 403) {
    return NextResponse.json(
      {
        error: 'warp_key_rejected',
        upstreamStatus: err.status,
        detail: orgHeldKey
          ? 'Warp rejected the org-held Warp key. Ask an org admin to update it at /auth/connectors → Warp → Settings while acting as the org.'
          : 'Warp rejected the sealed Warp key. Update it at /auth/connectors → Warp → Settings.',
        retryable: false,
        ...(err.code === undefined ? {} : { code: err.code }),
        ...(err.traceId === undefined ? {} : { traceId: err.traceId }),
      },
      { status: statusForUpstream(err.status), headers: cors },
    );
  }
  return NextResponse.json(
    {
      error: 'warp_upstream_error',
      upstreamStatus: err.status,
      ...(err.code === undefined ? {} : { code: err.code }),
      ...(err.detail === undefined ? {} : { detail: err.detail }),
      ...(err.retryable === undefined ? {} : { retryable: err.retryable }),
      ...(err.traceId === undefined ? {} : { traceId: err.traceId }),
    },
    { status: statusForUpstream(err.status), headers: cors },
  );
}

/** Never serialize an error, its message/detail, or the request into route logs. */
export function warpErrorLogFields(err: unknown): { status?: number; code?: string; traceId?: string } {
  if (!(err instanceof WarpApiError)) return {};
  return { status: err.status, code: err.code, traceId: err.traceId };
}

/**
 * Translate a dispatch/status failure into a JSON response.
 *
 * Gate failures are deliberately distinguishable from upstream failures: a
 * caller that is missing the grant needs to visit the connector, whereas an
 * rejected upstream credentials need updating rather than re-authentication.
 */
export function warpErrorResponse(
  err: unknown,
  cors: Record<string, string>,
  { orgHeldKey = false }: { orgHeldKey?: boolean } = {},
): NextResponse {
  if (err instanceof WarpHostError) {
    return NextResponse.json({ error: err.code, detail: err.message }, { status: err.status, headers: cors });
  }
  if (err instanceof WarpHostMismatchError) {
    return NextResponse.json({
      error: 'warp_host_mismatch', runId: err.runId, accepted: true, retryable: false, detail: err.message,
    }, { status: 502, headers: cors });
  }
  if (err instanceof WarpRunAccessError) {
    return NextResponse.json({ error: 'warp_run_forbidden' }, { status: 403, headers: cors });
  }
  if (err instanceof ExternalMcpError) {
    return NextResponse.json({ error: err.message }, { status: err.status, headers: cors });
  }
  if (err instanceof WarpBriefSizeError) {
    return NextResponse.json({ error: 'warp_brief_too_large', maxBytes: err.maxBytes, detail: err.message },
      { status: 413, headers: cors });
  }
  if (err instanceof WarpBriefEventError) {
    return NextResponse.json({
      error: 'warp_brief_event_failed', runId: err.runId, accepted: true, retryable: false,
      detail: 'Run accepted but brief event recording failed. Inspect this run; do not redispatch.',
    }, { status: 502, headers: cors });
  }
  // Corpus retrieval failed for a dispatch that named `corpusContext` (#2021).
  // Fail-closed: this is deliberately returned instead of falling back to
  // dispatching without the requested context (which would make the run's
  // provenance a lie about what the agent was actually shown).
  if (err instanceof CorpusContextError) {
    return NextResponse.json(
      {
        error: 'corpus_context_failed',
        corpusStatus: err.corpusStatus,
        detail: err.message,
      },
      { status: err.status, headers: cors },
    );
  }

  if (err instanceof WarpApiError) {
    return upstreamErrorResponse(err, cors, orgHeldKey);
  }

  const message = err instanceof Error ? err.message : String(err);

  if (message.startsWith('warp_no_grant')) {
    return NextResponse.json(
      {
        error: 'warp_no_grant',
        detail: 'No active warp:dispatch grant — enable the scope on the Warp connector first.',
      },
      { status: 403, headers: cors },
    );
  }

  if (message.startsWith('warp_no_secret')) {
    return NextResponse.json(
      {
        error: 'warp_no_secret',
        detail: 'No Warp Agent key is sealed for this DID, or its delegation grant was revoked.',
      },
      { status: 409, headers: cors },
    );
  }

  // A terminal run refused a follow-up because `resume: true` was not given
  // (#1939) — conflict, not a bad request: the id and body were both fine, the
  // run's current state is what stands in the way.
  if (message.startsWith('warp_run_terminal')) {
    return NextResponse.json(
      {
        error: 'warp_run_terminal',
        detail: message.replace(/^warp_run_terminal: /, ''),
      },
      { status: 409, headers: cors },
    );
  }

  if (message.startsWith('warp_invalid_')) {
    return NextResponse.json({ error: message }, { status: 400, headers: cors });
  }

  return NextResponse.json({ error: 'warp_dispatch_failed' }, { status: 500, headers: cors });
}
