/**
 * Warp connector error types (#1428).
 *
 * Deliberately dependency-free, mirroring `src/lib/vault/errors.ts`. The error
 * mapping used by the routes must be importable without dragging in the DB-backed
 * identity lookup that `dispatch.ts` needs, so the class lives here rather than
 * alongside the client that throws it.
 */

/** Value-free worker validation, registration and availability failures. */
export class WarpHostError extends Error {
  constructor(readonly status: number, readonly code: string, detail: string) {
    super(detail);
    this.name = 'WarpHostError';
  }
}

/** Provider accepted a run but reported a different worker. Inspect; never retry. */
export class WarpHostMismatchError extends Error {
  constructor(readonly runId: string) {
    super('warp_host_mismatch: provider reported a different worker; inspect the accepted run, do not redispatch');
    this.name = 'WarpHostMismatchError';
  }
}

/** Same non-disclosing denial for foreign runs and absent signed receipts. */
export class WarpRunAccessError extends Error {
  readonly status = 403;

  constructor() {
    super('warp_run_forbidden');
    this.name = 'WarpRunAccessError';
  }
}

/** Byte budget refusal before any brief storage or provider call. */
export class WarpBriefSizeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`warp_brief_too_large: final brief must not exceed ${maxBytes} UTF-8 bytes, including corpus context`);
    this.name = 'WarpBriefSizeError';
  }
}

/** Provider accepted work; do not retry dispatch after an audit failure. */
export class WarpBriefEventError extends Error {
  constructor(readonly runId: string) {
    super(`warp_brief_event_failed: run ${runId} was accepted but its brief event could not be recorded`);
    this.name = 'WarpBriefEventError';
  }
}

/**
 * A non-2xx response from Warp, reduced to RFC-7807 problem metadata.
 * Narrow fields only: never echo request prompts or sealed credentials.
 */
export class WarpApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly detail: string | undefined;
  readonly retryable: boolean | undefined;
  readonly traceId: string | undefined;

  constructor(
    message: string,
    params: {
      status: number;
      code?: string;
      detail?: string;
      retryable?: boolean;
      traceId?: string;
    },
  ) {
    super(message);
    this.name = 'WarpApiError';
    this.status = params.status;
    this.code = params.code;
    this.detail = params.detail;
    this.retryable = params.retryable;
    this.traceId = params.traceId;
  }
}
