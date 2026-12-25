import { inDatabaseLane } from '@imajin/db/server';
/**
 * Warp Cloud Agent dispatch client (#1428).
 *
 * The wire: caller DID → active `warp:dispatch` grant → unwrap *their* sealed
 * Warp Agent key → `POST /agent/run` stamped `{username}-jin`.
 *
 * Credentials authorize the provider wire; they do not confer run ownership.
 * Run operations additionally require the original node-witnessed signed loop
 * receipt naming the caller as principal/actor or owner of an ancestor run.
 *
 * ## Secret handling
 * The Agent key is read inside `dispatchAgentRun` / `getAgentRun`, used as a
 * Bearer header, and dropped. It is never logged, never placed in a thrown
 * message, never returned, and never written to the bus event. Warp errors are
 * mapped to {@link WarpApiError} carrying only RFC-7807 problem metadata, so a
 * failed request can be surfaced to a caller verbatim without leaking anything.
 *
 * ## Verified request shape
 * `POST {base}/agent/run` takes `{ prompt, title?, config? }` where `config` is
 * Warp's `AmbientAgentConfig`. Note `config.mcp_servers` is a **map** of name →
 * server config, not an array. `GET {base}/agent/runs/{runId}` returns the run's
 * lifecycle state and `session_link`.
 *
 * ## Surface (#1639)
 * All HTTP and MCP operations share `assertRunAccess` before reaching Warp.
 * A shared org key never promotes another member to the run's recorded actor.
 *   - `GET  /agent/runs/{runId}`             → {@link getAgentRun}
 *   - `GET  /agent/runs/{runId}/transcript`  → {@link getAgentRunTranscript}
 *   - `GET  /agent/runs/{runId}/conversation`→ {@link getAgentRunConversation}
 *   - `GET  /agent/runs`                     → {@link listAgentRuns}
 *   - `POST /agent/runs/{runId}/cancel`      → {@link cancelAgentRun}
 *   - `POST /agent/runs/{runId}/followups`   → {@link sendFollowup}
 *
 * ## Completion watch (#1639, Stage 3)
 * Warp publishes no webhooks, so {@link watchRun} polls a dispatched run until it
 * stops and puts the outcome on the bus as `warp.run.completed` or
 * `warp.run.failed`. That is what turns dispatch from "fire and poll by hand"
 * into a closed loop.
 *
 * ## Timeout vs. still running, and resumed segments (#2032)
 * The in-request watch's 30-minute budget is a *watch* budget, not a verdict:
 * when it elapses with Warp still reporting a non-terminal state, that is
 * `warp.run.still_running`, not `warp.run.timeout` — the run may well still
 * finish, and the scheduled fallback sweep (`run-watch-sweep.ts`) keeps
 * checking it afterwards. `warp.run.timeout` is now reserved for the sweep's
 * own genuinely-unresolved case (`SWEEP_LOOKBACK_MS` elapsed with still no
 * terminal state). Separately, `send_followup`'s `resume: true` path
 * (`warp.run.resumed`, #1939) restarts a segment on an already-terminal
 * run’s `runId`; the sweep tracks “in flight” per-segment (latest
 * dispatch-or-resume timestamp vs. latest terminal timestamp) rather than
 * per-`runId` existence, so a resumed segment's own completion is observed
 * and published — carrying `resumedFrom`/`segment` — instead of being
 * invisible forever once the run's first segment already has a terminal row.
 *
 * ## Progress watch (#1682)
 * The same poll now also reports the run while it is still going, as
 * `warp.run.progress`: state transitions, new conversation messages, cost
 * movement, artifacts, and any early error. Those deltas were already being read
 * and discarded, which made a 30-minute run 30 minutes of silence. Terminal
 * behaviour is untouched — progress is never published for a terminal state.
 *
 * ## Lifecycle -> signed bus events, first-class BLOCKED (#1838)
 * FAILED now publishes its own `warp.run.failed` rather than sharing
 * `warp.run.completed`'s `state` field, and a run entering BLOCKED publishes
 * `warp.run.blocked` the moment the watch sees it — not 30 minutes later as a
 * generic timeout. {@link publishTerminalRunOutcome} and
 * {@link publishBlockedRunOutcome} are the shared publish path: both this
 * in-request watch AND the scheduled fallback sweep
 * (`apps/kernel/src/lib/warp/run-watch-sweep.ts`, `GET /api/cron/warp-run-watch`)
 * call them, so there is exactly one place that decides which event a run's
 * state becomes.
 *
 * ## Duplicate-publish race guard (#2043)
 * The in-request watch and the sweep both independently poll the same run,
 * so both can observe the same terminal state within moments of each other
 * and each try to publish it (see `run-watch-sweep.ts`'s module doc and
 * docs/warp-notification-chain.md, "Incidents 2026-09-05" (c)). #1838
 * closed the sweep-observes-after-watch direction with a durable-log
 * re-check (`hasTerminalEventForSegment`); this closes the remaining
 * reverse direction with a DB-level idempotent claim
 * (`kernel.warp_terminal_publish_claims`, migration 0128): before
 * publishing a terminal outcome, {@link watchRun} calls the
 * `claimTerminalPublish` function passed in via {@link WatchRunOptions} —
 * when provided — and skips the publish if the claim was not won. This
 * claim implementation remains injected; the separate receipt authorization
 * module reads durable loop history on every operation. The production claim
 * implementation
 * (`claimTerminalPublish`, `run-watch-sweep.ts`) is wired in by the
 * dispatch route's call site, not imported here.
 *
 * Webhook ingress was investigated first, per #1838's own preference order:
 * Warp's run object carries `triggerUrl` (see {@link WarpAgentRun}), but that
 * field documents what *triggered* the run — a Slack thread, a Linear issue, a
 * schedule — not a callback target Warp will POST a completion to, and Warp's
 * public API surface has no run-completion webhook registration endpoint. So
 * the fallback (b) from the issue is what is implemented: polling, now with a
 * scheduled sweep behind it so an in-request watch that the serverless
 * platform kills mid-flight (the watch is fire-and-forget background work in
 * the same invocation that already sent its response — see
 * `apps/kernel/app/warp/api/dispatch/route.ts`) is not the only thing that can
 * ever report a stuck run's outcome.
 *
 * ## Re-arming the watch on resume (#2055)
 * A fresh dispatch has always had two independent paths to its terminal
 * outcome — the in-request watch above AND the scheduled sweep. A resumed
 * run (`sendFollowup`'s `resume: true` path, #1939) did not: before this fix
 * its second (and later) terminal was observed by the sweep alone, so a
 * resumed run's outcome was both slower to surface (bounded by the sweep's
 * cron interval, not the watch's `WATCH_POLL_INTERVALS_MS`) and had no
 * backup path if that one sweep tick were ever delayed or skipped. The
 * followups route now re-arms {@link watchRun} immediately after an accepted
 * resume, the same way the dispatch route arms one for a fresh run — see
 * {@link WatchRunOptions.resumeContext} and {@link WarpFollowupAck.resumed}.
 * The pre-existing segment-aware claim (#2043) and sweep (#2032) needed no
 * change for this: {@link watchRun}'s terminal branch already claims
 * whichever segment `resumeContext` names, so a re-armed watch and the sweep
 * racing the very same resumed segment dedupe exactly like a fresh run's
 * watch and the sweep already did for segment 1.
 */
import { createLogger } from '@imajin/logger';
import { publish } from '@imajin/bus';
import { lookupIdentity } from '@/src/lib/kernel/lookup';
import { getNodeDid } from '@/src/lib/kernel/node-identity';
import { getMcpResource } from '@/src/lib/mcp/oauth-config';
import { requireAgentKey } from './connector';
import type { ConnectionCaller } from '@/src/lib/kernel/connection-principal';
import {
  CORPUS_CONTEXT_SEPARATOR,
  fetchCorpusContext,
  type CorpusContextInput,
  type CorpusContextMetadata,
} from './corpus-context';
import { readEnvironmentId } from './environment';
import { WarpApiError, WarpBriefEventError, WarpHostMismatchError, WarpRunAccessError } from './errors';
import { assertRunAccess, canAccessRun, dispatchRunAttribution, readRunReceipt, runCredentialCaller } from './run-access';
// Type-only: erased at compile time, so this adds no runtime dependency on
// './loop-emit'. The signing/ingest implementation is
// reached only through the dynamic `import()` in `bridgeWarpRunToLoop` below.
import type { WarpRunLoopTransition } from './loop-emit';
import { warpRunLoopRefs, warpRunPrArtifacts } from './loop-refs';
import type { WarpBrief } from './brief';
import { assertWarpBriefSize } from './brief-limit';
import { mapWithConcurrency } from '@/src/lib/async/sequential';

// Re-exported for callers that need to catch it without importing
// corpus-context.ts directly (mirroring the WarpApiError re-export below).
export { CorpusContextError } from './corpus-context';
export type { CorpusContextInput } from './corpus-context';

// Re-exported so callers of the client get the error type from one import; the
// class itself lives in ./errors so the route mapping can import it without
// pulling in this module's DB-backed identity lookup.
export { WarpApiError };

const log = createLogger('kernel');

/**
 * Bridge one warp.run.* transition onto the kernel loop registry rail
 * (#2296). Only dispatch supplies new attribution. All subsequent observations,
 * including sweeps and resumes, recover the original attribution from durable
 * receipts, never from an in-process run cache or the observer's node identity.
 *
 * Lifecycle telemetry stays best-effort. Brief-bearing observations are awaited
 * and report failure explicitly, including the already-accepted provider run ID.
 */
type PendingTransition = Omit<WarpRunLoopTransition, 'actorDid'> & { actorDid?: string };

async function bridgeWarpRunToLoop(transition: PendingTransition): Promise<void> {
  try {
    const receipt = transition.actorDid ? null : await readRunReceipt(transition.runId);
    const actorDid = transition.actorDid ?? receipt?.actorDid ?? receipt?.principalDid;
    if (!actorDid) throw new WarpRunAccessError();
    const { emitWarpRunLoopEvent } = await import('./loop-emit');
    const recorded = await emitWarpRunLoopEvent({
      ...transition,
      ...(receipt ? {
        principalDid: receipt.principalDid, parentRunId: receipt.parentRunId, orgDid: receipt.orgDid,
      } : {}),
      actorDid,
    });
    if (transition.brief && recorded !== true) throw new Error('Brief event was not recorded');
  } catch (err) {
    log.warn(
      { err: String(err), type: transition.type, runId: transition.runId },
      'warp.run -> loop.* bridge unavailable; the warp.run.* event still published normally',
    );
    if (transition.brief) throw new WarpBriefEventError(transition.runId);
  }
}

/** A provider mismatch is an accepted run to inspect, never a reason to redispatch. */
function assertConfirmedHost(run: WarpAgentRun, host: string | undefined): void {
  if (host !== undefined && run.host !== host) throw new WarpHostMismatchError(run.runId);
}

async function withRecordedHost(run: WarpAgentRun): Promise<WarpAgentRun> {
  if (run.host === null) run.host = (await readRunReceipt(run.runId))?.host ?? null;
  return run;
}

/**
 * Build one {@link WarpRunLoopTransition} for {@link bridgeWarpRunToLoop}
 * (#2296). Factored out because the six call sites below (dispatched,
 * resumed, progress, blocked, completed/failed, timeout) would otherwise
 * repeat this same object shape near-verbatim, differing only in a handful
 * of scalar fields — same reasoning `packages/bus/src/config.ts`'s
 * `loopLifecycleChain()`/`emitAndNotify()` helpers apply to their own
 * structurally-identical entries.
 */
function warpRunLoopTransition(
  type: WarpRunLoopTransition['type'],
  runId: string,
  principalDid: string,
  parentRunId: string | null,
  state: string,
  summary: string,
  details: Pick<WarpRunLoopTransition, 'at' | 'refs' | 'prArtifacts' | 'brief' | 'host'> & { actorDid?: string; orgDid?: string },
): PendingTransition {
  return { type, runId, principalDid, parentRunId, state, summary, ...details };
}

const DEFAULT_WARP_API_BASE_URL = 'https://app.warp.dev/api/v1';

/**
 * Drop every trailing `char`.
 *
 * Index walking rather than a regex: the obvious patterns for this (`/\/+$/`,
 * `/^-+|-+$/`) are anchored quantifiers that backtrack super-linearly, and both
 * call sites take externally-influenced input (a configured base URL, a handle).
 * A linear scan removes the need to reason about that at all.
 */
function trimTrailing(value: string, char: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === char) {
    end -= 1;
  }
  return value.slice(0, end);
}

/** Drop every leading and trailing `char`. See {@link trimTrailing}. */
function trimSurrounding(value: string, char: string): string {
  let start = 0;
  while (start < value.length && value[start] === char) {
    start += 1;
  }
  return trimTrailing(value.slice(start), char);
}

/** Warp REST base URL. Overridable so tests never point at the real platform. */
function warpApiBaseUrl(): string {
  const configured = process.env.WARP_API_BASE_URL?.trim();
  const base = configured && configured.length > 0 ? configured : DEFAULT_WARP_API_BASE_URL;
  return trimTrailing(base, '/');
}

/**
 * Environment a dispatch lands in, resolved highest-precedence first:
 *   1. `perCall` — this dispatch explicitly named one.
 *   2. the caller's own stored default (`warp-environment-id:{principalDid}`).
 *   3. the node DID's stored default — the node-wide setting.
 *   4. undefined ⇒ `environment_id` is omitted and Warp applies its own default.
 *
 * There is no env var in this chain by design (#1632): configuration belongs to a
 * DID, so the node-wide default is just the node's own stored field rather than a
 * second, process-scoped mechanism that no connector card could show or change.
 *
 * The node lookup is skipped whenever it cannot change the answer — the caller
 * already has a value, the caller *is* the node, or the node DID is unresolvable.
 * A failure reading it degrades to "no default": a preference must never be able
 * to fail a dispatch that is otherwise fully authorized.
 */
async function resolveEnvironmentId(
  principalDid: string,
  perCall: string | undefined,
): Promise<string | undefined> {
  if (perCall !== undefined) return perCall;

  const own = await readEnvironmentId(principalDid);
  if (own !== undefined) return own;

  let nodeDid = '';
  try {
    nodeDid = await getNodeDid();
  } catch (err) {
    log.warn({ err: String(err) }, 'Could not resolve node DID for Warp environment default');
    return undefined;
  }

  if (nodeDid.length === 0 || nodeDid === principalDid) return undefined;
  return readEnvironmentId(nodeDid);
}

// ── Types (mirroring Warp's published schema) ────────────────────────────────

/** One MCP server on the dispatched agent. Exactly one transport field is set. */
export interface WarpMcpServerConfig {
  /** SSE/HTTP transport — server URL. */
  url?: string;
  /** Stdio transport — command to run. */
  command?: string;
  /** Stdio transport — command arguments. */
  args?: string[];
  /** Environment variables for the server. */
  env?: Record<string, string>;
  /** HTTP headers for SSE/HTTP transport (e.g. an Authorization bearer). */
  headers?: Record<string, string>;
  /** Reference to a Warp shared MCP server by UUID. */
  warp_id?: string;
}

/** Warp `AmbientAgentConfig` — the subset this wire sends. */
interface WarpAgentConfig {
  name?: string;
  model_id?: string;
  base_prompt?: string;
  environment_id?: string;
  worker_host?: string;
  skill_spec?: string;
  mcp_servers?: Record<string, WarpMcpServerConfig>;
  computer_use_enabled?: boolean;
}

export interface DispatchAgentRunInput {
  /** The task for the cloud agent. Required and non-empty. */
  prompt: string;
  /** Human-readable run title. */
  title?: string;
  /**
   * `config.name` traceability tag. Defaults to `{username}-jin` for the caller,
   * which is the audit trail this issue exists to create — override only when a
   * caller genuinely needs to group runs under a different label.
   */
  name?: string;
  modelId?: string;
  basePrompt?: string;
  /**
   * Cloud environment UID for this run. Omit to inherit the caller's stored
   * default, then the node's — see {@link resolveEnvironmentId}.
   */
  environmentId?: string;
  /** Exact self-hosted worker registered for the acting principal. No fallback. */
  host?: string;
  /**
   * Continue an existing conversation (#1939). When set, Warp resumes from
   * where a prior run under this conversation left off — transcript
   * continuity, not just a reference. Top-level on `RunAgentRequest`, not
   * part of `config`.
   */
  conversationId?: string;
  /**
   * Parent run id for an orchestration hierarchy (#1939). The parent run must
   * exist and be visible to the caller's own key; Warp enforces that upstream
   * and its rejection is surfaced verbatim rather than pre-validated here.
   * Top-level on `RunAgentRequest`, not part of `config`.
   */
  parentRunId?: string;
  /**
   * Skill to use as the base prompt, `owner/repo:skill-name` or
   * `owner/repo:path/to/SKILL.md`. A versioned SKILL.md in the repo becomes the
   * dispatchable payload instead of a pasted prompt blob.
   */
  skillSpec?: string;
  /** Extra MCP servers, keyed by name. Merged over the imajin default. */
  mcpServers?: Record<string, WarpMcpServerConfig>;
  /**
   * Attach `mcp.imajin.ai` so the dispatched agent acts through our primitives
   * (Wire B).
   *
   * Off by default: our MCP surface is OAuth-protected, so an attached server
   * with no credential is a server the agent cannot use. Opt in and supply the
   * agent's own token via `mcpServers.imajin.headers` when it holds one.
   */
  attachImajinMcp?: boolean;
  computerUseEnabled?: boolean;
  /**
   * Retrieval context pulled from the acting principal's own corpus and
   * prepended to the prompt before dispatch (#2021's "one real consumer"
   * checklist item). The corpus DID is always `principalDid` — this has no
   * DID field of its own — so a dispatch can only ever be shown its own
   * corpus. See `corpus-context.ts` for the fail-closed contract: a lookup
   * failure here fails the whole dispatch rather than silently proceeding
   * without the requested context.
   */
  corpusContext?: CorpusContextInput;
}

/** Warp `RunStatusMessage` — why a run is in the state it is in. */
export interface WarpRunStatusMessage {
  message: string;
  /**
   * Warp's machine-readable `PlatformErrorCode`, present on terminal error
   * states. This is the field that makes a failed run self-diagnosable without
   * pulling the transcript.
   */
  errorCode: string | null;
  retryable: boolean | null;
}

/** Warp `RequestUsage` — what the run cost, in Warp's own units. */
export interface WarpRunUsage {
  inferenceCost: number | null;
  computeCost: number | null;
  platformCost: number | null;
}

/**
 * Warp `RunCreatorInfo`, reduced to identity.
 *
 * `email` and `photo_url` are deliberately dropped: nothing downstream of a run
 * read needs them, and a field we do not parse is a field that cannot end up in
 * a log line or a bus payload later.
 */
export interface WarpRunPrincipal {
  /** `user` or `service_account`. */
  type: string | null;
  uid: string | null;
  displayName: string | null;
}

/**
 * One artifact a run produced — a plan, a pull request, a screenshot, a file.
 *
 * `data` is Warp's own per-type object passed through unchanged (they own the
 * discriminated union; re-modelling it here would only drift). For a
 * `PULL_REQUEST` artifact it carries `{ url, branch }`, which is the PR linkage
 * that previously had to be found by searching GitHub by hand.
 */
export interface WarpRunArtifact {
  artifactType: string | null;
  createdAt: string | null;
  data: Record<string, unknown> | null;
}

/** Warp `AgentSkill` — the skill a run executed, when it ran one. */
export interface WarpRunSkill {
  name: string | null;
  /** Path to the SKILL.md, for file-based skills. */
  fullPath: string | null;
  /** Identifier, for Warp's bundled skills. */
  bundledSkillId: string | null;
}

/** Warp `ScheduleInfo` — only present on scheduled runs. */
export interface WarpRunSchedule {
  scheduleId: string | null;
  scheduleName: string | null;
  cronSchedule: string | null;
}

/**
 * What a caller learns about a run. Never includes credential material.
 *
 * The prompt is deliberately **not** parsed even though `GET /agent/runs/{runId}`
 * returns it (#1639). Keeping it out means a `WarpAgentRun` is safe to log and
 * safe to put on the bus wholesale — the same invariant `warp.agent.dispatched`
 * already relies on — so no caller has to re-audit which fields to strip.
 */
export interface WarpAgentRun {
  runId: string;
  state: string | null;
  sessionLink: string | null;
  title: string | null;
  configName: string | null;

  // ── #1639: the rest of what the same response already carried ──────────────

  /** RFC-3339. */
  createdAt: string | null;
  /** RFC-3339. */
  updatedAt: string | null;
  /** RFC-3339. Null until a worker picks the run up. */
  startedAt: string | null;
  /** Server-computed ISO-8601 duration, e.g. `PT2M30S` — the duration telemetry. */
  runTime: string | null;
  statusMessage: WarpRunStatusMessage | null;
  /** `API`, `SLACK`, `SCHEDULED_AGENT`, … */
  source: string | null;
  /** `LOCAL` or `REMOTE`. */
  executionLocation: string | null;
  sessionId: string | null;
  conversationId: string | null;
  parentRunId: string | null;
  /** Slack thread, Linear issue, or schedule that triggered the run. */
  triggerUrl: string | null;
  isSandboxRunning: boolean | null;
  requestUsage: WarpRunUsage | null;
  creator: WarpRunPrincipal | null;
  /** Who actually executed it — not always the creator (delegation). */
  executor: WarpRunPrincipal | null;
  /** Resolved from the run's `agent_config`. */
  modelId: string | null;
  /** Resolved from the run's `agent_config`. */
  environmentId: string | null;
  /** Provider worker_host, or the original signed dispatch target when omitted. */
  host?: string | null;
  /** Resolved from the run's `agent_config`. */
  skillSpec: string | null;
  agentSkill: WarpRunSkill | null;
  schedule: WarpRunSchedule | null;
  /** Empty rather than null when the run produced nothing — callers iterate it. */
  artifacts: WarpRunArtifact[];
}

/** One page of {@link listAgentRuns} results. */
export interface WarpAgentRunPage {
  runs: WarpAgentRun[];
  hasNextPage: boolean;
  /** Opaque cursor to pass back as `cursor` for the next page. */
  nextCursor: string | null;
}

/**
 * Filters for {@link listAgentRuns}. Every field is optional; omitting all of
 * them lists the caller's most recently updated runs.
 */
export interface ListAgentRunsInput {
  /** Warp `config.name` — i.e. the `{username}-jin` tag a dispatch was stamped with. */
  name?: string;
  /** Match any of these run states (`QUEUED`, `INPROGRESS`, `SUCCEEDED`, …). */
  states?: string[];
  environmentId?: string;
  /** RFC-3339 lower bound on `created_at`. */
  createdAfter?: string;
  /** 1–500; Warp defaults to 20. Out-of-range values are clamped, not rejected. */
  limit?: number;
  /** `nextCursor` from a previous page. */
  cursor?: string;
  /**
   * Filter to descendants of this run id (#1939) — Warp's own
   * `?ancestor_run_id=` lineage query. Lists every run spawned (directly or
   * transitively) via `parentRunId` from this ancestor.
   */
  ancestorRunId?: string;
}

/**
 * A run's raw transcript.
 *
 * The pre-signed download URL Warp redirects to is deliberately **not** returned:
 * it is a time-limited bearer capability for the transcript, so handing it back
 * would turn a scoped read into a shareable one.
 */
export interface WarpAgentRunTranscript {
  runId: string;
  content: string;
  /** Content type reported by the download, when it reported one. */
  contentType: string | null;
  /** True when `content` was cut at the size cap — see {@link TRANSCRIPT_MAX_CHARS}. */
  truncated: boolean;
}

/**
 * One block inside a normalized conversation message.
 *
 * `type` discriminates (`text`, `action`, `action_result`, `event`) and the rest
 * of the block is Warp's own snake_case shape, passed through. Warp owns that
 * union and extends it; mirroring it here would only drift, the same reasoning
 * the dispatch route applies to `mcp_servers`.
 */
export interface WarpConversationBlock {
  type: string;
  [field: string]: unknown;
}

/** One normalized message — `role` plus ordered content blocks. */
export interface WarpConversationMessage {
  role: string;
  content: WarpConversationBlock[];
  [field: string]: unknown;
}

/** A unit of work, with the nested steps any delegated work produced. */
export interface WarpConversationStep {
  id: string;
  messages: WarpConversationMessage[];
  steps: WarpConversationStep[];
  [field: string]: unknown;
}

/** Warp's normalized conversation for a run: messages, tool calls, and events. */
export interface WarpAgentRunConversation {
  runId: string;
  conversationId: string | null;
  steps: WarpConversationStep[];
}

/** Acknowledgement that Warp accepted a cancellation. */
export interface WarpAgentRunCancellation {
  runId: string;
  cancelled: true;
}

/**
 * Query mode for a follow-up. Warp does not infer this from a `/plan` prefix in
 * the message, so it has to be stated.
 */
export type WarpFollowupMode = 'normal' | 'plan' | 'orchestrate';

export interface SendFollowupInput {
  /** The message to deliver to the run. Required and non-empty. */
  message: string;
  /** Defaults to Warp's own default (`normal`) when omitted. */
  mode?: WarpFollowupMode;
  /**
   * Resume a terminal run via Warp's cloud-to-cloud handoff (#1939). Defaults
   * to `false` — a terminal run is refused unless this is explicitly `true`,
   * so a caller cannot accidentally wake a finished run back up.
   */
  resume?: boolean;
}

/**
 * Acknowledgement that Warp accepted a follow-up.
 *
 * Deliberately not the resulting run state: Warp routes the message according to
 * whatever the run is doing and documents `GET /agent/runs/{runId}` as the way to
 * observe the effect, so inventing a state here would be a guess.
 */
export interface WarpFollowupAck {
  runId: string;
  accepted: true;
  /**
   * Present only when this follow-up resumed an already-terminal run via
   * Warp's cloud-to-cloud handoff (#1939, #2055) — i.e. exactly when
   * {@link sendFollowup} also published `warp.run.resumed`. Lets the
   * followups route re-arm the in-request watch for the new segment the
   * same way the dispatch route arms one for a fresh run (see
   * `WatchRunOptions.resumeContext`): this module holds no DB dependency of
   * its own (see its top-of-file doc), so it cannot compute the new
   * segment number itself, only report the one piece of pre-resume state
   * (the prior segment's session id) the route needs to do so.
   */
  resumed?: { previousSessionId: string | null };
}

// ── Identity stamping ─────────────────────────────────────────────────────────

/** Strip a handle down to what Warp's `config.name` filter can round-trip. */
function slugify(value: string): string {
  const collapsed = value.toLowerCase().replaceAll(/[^a-z0-9-]+/g, '-');
  return trimSurrounding(collapsed, '-');
}

/**
 * The `{username}-jin` tag a dispatch is stamped with.
 *
 * Falls back to the DID's last segment when the identity has no handle: a
 * missing handle is a weaker audit trail, but an unlabelled run is worse than an
 * imperfectly labelled one, and dispatch must not fail over a cosmetic field.
 */
export async function resolveJinName(principalDid: string): Promise<string> {
  const identity = await lookupIdentity(principalDid);
  const handle = identity?.handle ? slugify(identity.handle) : '';
  if (handle.length > 0) {
    return `${handle}-jin`;
  }

  const segment = slugify(principalDid.split(':').at(-1) ?? '');
  return segment.length > 0 ? `${segment}-jin` : 'jin';
}

// ── HTTP ──────────────────────────────────────────────────────────────────────

/** Shape of Warp's error body (RFC 7807 + backward-compatible members). */
interface WarpProblemBody {
  error?: unknown;
  title?: unknown;
  detail?: unknown;
  type?: unknown;
  retryable?: unknown;
  trace_id?: unknown;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Finite numbers only — a NaN cost is worse than an absent one. */
function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** A nested object, or null when the field is absent, null, or an array. */
function objectOrNull(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * The trimmed run id, or a `warp_invalid_run_id` throw.
 *
 * Every per-run call validates through here so a blank id fails before the
 * credential is unwrapped rather than becoming a 404 from Warp.
 */
function requireRunId(runId: string): string {
  const trimmed = runId.trim();
  if (trimmed.length === 0) {
    throw new Error('warp_invalid_run_id: runId must be a non-empty string');
  }
  return trimmed;
}

/**
 * Path for a sub-resource of a run.
 *
 * The id is always URL-encoded: it reaches us from a route parameter, and an
 * unencoded `../` would otherwise let a caller reshape the upstream path.
 */
function runPath(runId: string, suffix = ''): string {
  return `/agent/runs/${encodeURIComponent(runId)}${suffix}`;
}

/**
 * Machine-readable error code from a problem `type` URI.
 *
 * Warp documents `type` as
 * `https://docs.warp.dev/.../errors/{error_code}`, so the code is the last path
 * segment. Returns undefined rather than guessing when the URI is absent.
 */
function errorCodeFromType(type: unknown): string | undefined {
  const uri = optionalString(type);
  if (!uri) return undefined;
  return optionalString(uri.split('/').at(-1));
}

async function readProblem(response: Response): Promise<WarpApiError> {
  let body: WarpProblemBody = {};
  try {
    body = (await response.json()) as WarpProblemBody;
  } catch {
    // Non-JSON error body (proxy HTML, empty 502). The status alone is the signal.
  }

  const summary =
    optionalString(body.title) ?? optionalString(body.error) ?? response.statusText ?? 'request failed';

  return new WarpApiError(`warp_api_error: ${response.status} ${summary}`, {
    status: response.status,
    code: errorCodeFromType(body.type),
    detail: optionalString(body.detail),
    retryable: typeof body.retryable === 'boolean' ? body.retryable : undefined,
    traceId: optionalString(body.trace_id),
  });
}

/** What a Warp call needs beyond its path. */
interface WarpRequestInit {
  method: 'GET' | 'POST';
  body?: unknown;
  /**
   * `manual` for the transcript endpoint, whose 302 points at a pre-signed
   * download URL we must fetch *without* the Agent key. See
   * {@link getAgentRunTranscript}.
   */
  redirect?: 'follow' | 'manual';
}

/**
 * Call the Warp REST API with the caller's Agent key, returning the raw response.
 *
 * `agentKey` is a parameter rather than resolved here so the only code that ever
 * holds it is the exported function that needed it, and it stays out of every
 * log line and error path in between.
 */
function warpRequest(agentKey: string, path: string, init: WarpRequestInit): Promise<Response> {
  return fetch(`${warpApiBaseUrl()}${path}`, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${agentKey}`,
      'Content-Type': 'application/json',
    },
    ...(init.redirect === undefined ? {} : { redirect: init.redirect }),
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

/**
 * The JSON body, or null when there isn't one.
 *
 * `POST /agent/runs/{id}/cancel` and `…/followups` answer with a bare string or
 * an empty object, so a hard `response.json()` here would turn a successful
 * mutation into a parse error. Endpoints that genuinely need a payload assert on
 * it themselves.
 */
async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** {@link warpRequest} plus the non-2xx → {@link WarpApiError} mapping. */
async function warpFetch(
  agentKey: string,
  path: string,
  init: WarpRequestInit,
): Promise<unknown> {
  const response = await warpRequest(agentKey, path, init);

  if (!response.ok) {
    throw await readProblem(response);
  }

  return readJsonBody(response);
}

/** Only prompt-bearing POSTs use this wrapper; reads do not create brief attempts. */
async function warpFetchWithBrief(
  principalDid: string, brief: WarpBrief, agentKey: string, path: string, init: WarpRequestInit,
): Promise<unknown> {
  try {
    return await warpFetch(agentKey, path, init);
  } catch (error) {
    try {
      const { recordWarpBriefDispatchFailed } = await import('./brief-ledger');
      await recordWarpBriefDispatchFailed(principalDid, brief, error);
    } catch {
      // Never log the original exception: network/driver errors may contain input.
      log.warn({ principalDid, hash: brief.hash, assetId: brief.assetId }, 'Brief dispatch-failure audit unavailable');
    }
    throw error;
  }
}

// ── Run parsing ───────────────────────────────────────────────────────────────

/**
 * Warp's `RunItem`, as far as we read it.
 *
 * `prompt` is present on the wire and deliberately absent here — see
 * {@link WarpAgentRun}.
 */
interface WarpRunBody {
  run_id?: unknown;
  id?: unknown;
  state?: unknown;
  session_link?: unknown;
  title?: unknown;
  agent_config?: Record<string, unknown> | null;
  config?: Record<string, unknown> | null;
  created_at?: unknown;
  updated_at?: unknown;
  started_at?: unknown;
  run_time?: unknown;
  status_message?: unknown;
  source?: unknown;
  execution_location?: unknown;
  session_id?: unknown;
  conversation_id?: unknown;
  parent_run_id?: unknown;
  trigger_url?: unknown;
  is_sandbox_running?: unknown;
  request_usage?: unknown;
  creator?: unknown;
  executor?: unknown;
  agent_skill?: unknown;
  schedule?: unknown;
  artifacts?: unknown;
}

function toStatusMessage(value: unknown): WarpRunStatusMessage | null {
  const body = objectOrNull(value);
  const message = body === null ? undefined : optionalString(body.message);
  if (message === undefined) return null;

  return {
    message,
    errorCode: optionalString(body?.error_code) ?? null,
    retryable: booleanOrNull(body?.retryable),
  };
}

function toUsage(value: unknown): WarpRunUsage | null {
  const body = objectOrNull(value);
  if (body === null) return null;
  // Missing/null components are legitimate (e.g. inference-only children).
  // Malformed non-null components make the whole statement unknown: coercing
  // them to null would let billing silently charge an incomplete total.
  const components = [body.inference_cost, body.compute_cost, body.platform_cost];
  if (components.some(cost => cost !== null && cost !== undefined
    && (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0))) return null;

  return {
    inferenceCost: numberOrNull(body.inference_cost),
    computeCost: numberOrNull(body.compute_cost),
    platformCost: numberOrNull(body.platform_cost),
  };
}

function toPrincipal(value: unknown): WarpRunPrincipal | null {
  const body = objectOrNull(value);
  if (body === null) return null;

  return {
    type: optionalString(body.type) ?? null,
    uid: optionalString(body.uid) ?? null,
    displayName: optionalString(body.display_name) ?? null,
  };
}

function toSkill(value: unknown): WarpRunSkill | null {
  const body = objectOrNull(value);
  if (body === null) return null;

  return {
    name: optionalString(body.name) ?? null,
    fullPath: optionalString(body.full_path) ?? null,
    bundledSkillId: optionalString(body.bundled_skill_id) ?? null,
  };
}

function toSchedule(value: unknown): WarpRunSchedule | null {
  const body = objectOrNull(value);
  if (body === null) return null;

  return {
    scheduleId: optionalString(body.schedule_id) ?? null,
    scheduleName: optionalString(body.schedule_name) ?? null,
    cronSchedule: optionalString(body.cron_schedule) ?? null,
  };
}

/** Artifacts, dropping any entry that is not an object rather than nulling the list. */
function toArtifacts(value: unknown): WarpRunArtifact[] {
  if (!Array.isArray(value)) return [];

  const artifacts: WarpRunArtifact[] = [];
  for (const entry of value) {
    const body = objectOrNull(entry);
    if (body === null) continue;
    artifacts.push({
      artifactType: optionalString(body.artifact_type) ?? null,
      createdAt: optionalString(body.created_at) ?? null,
      data: objectOrNull(body.data),
    });
  }
  return artifacts;
}

/**
 * Normalise a run payload from either endpoint.
 *
 * `POST /agent/run`, `GET /agent/runs/{id}`, and the items of `GET /agent/runs`
 * return overlapping but not identical bodies, and the resolved config has
 * appeared under both `agent_config` and `config`, so both are read rather than
 * pinning one. Every field is optional on the wire, so every one degrades to null
 * instead of failing the read: the only thing worth throwing over is a missing
 * run id, because that is the field that makes the rest addressable.
 */
function toAgentRun(payload: unknown, fallbackRunId?: string): WarpAgentRun {
  const body = (payload ?? {}) as WarpRunBody;
  const runId = optionalString(body.run_id) ?? optionalString(body.id) ?? fallbackRunId;
  if (!runId) {
    throw new WarpApiError('warp_api_error: response carried no run id', { status: 502 });
  }

  const config = body.agent_config ?? body.config ?? null;

  return {
    runId,
    state: optionalString(body.state) ?? null,
    sessionLink: optionalString(body.session_link) ?? null,
    title: optionalString(body.title) ?? null,
    configName: optionalString(config?.name) ?? null,

    createdAt: optionalString(body.created_at) ?? null,
    updatedAt: optionalString(body.updated_at) ?? null,
    startedAt: optionalString(body.started_at) ?? null,
    runTime: optionalString(body.run_time) ?? null,
    statusMessage: toStatusMessage(body.status_message),
    source: optionalString(body.source) ?? null,
    executionLocation: optionalString(body.execution_location) ?? null,
    sessionId: optionalString(body.session_id) ?? null,
    conversationId: optionalString(body.conversation_id) ?? null,
    parentRunId: optionalString(body.parent_run_id) ?? null,
    triggerUrl: optionalString(body.trigger_url) ?? null,
    isSandboxRunning: booleanOrNull(body.is_sandbox_running),
    requestUsage: toUsage(body.request_usage),
    creator: toPrincipal(body.creator),
    executor: toPrincipal(body.executor),
    modelId: optionalString(config?.model_id) ?? null,
    environmentId: optionalString(config?.environment_id) ?? null,
    host: optionalString(config?.worker_host) ?? null,
    skillSpec: optionalString(config?.skill_spec) ?? null,
    agentSkill: toSkill(body.agent_skill),
    schedule: toSchedule(body.schedule),
    artifacts: toArtifacts(body.artifacts),
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Build the Warp `config` object for a dispatch.
 *
 * Undefined fields are omitted entirely rather than sent as null, so Warp
 * applies its own defaults (team default model, no environment) instead of
 * receiving an explicit "nothing".
 *
 * `environmentId` arrives already resolved rather than being read here, so this
 * stays a pure projection of its inputs and the precedence rules live in exactly
 * one place ({@link resolveEnvironmentId}).
 */
function buildConfig(
  input: DispatchAgentRunInput,
  jinName: string,
  environmentId: string | undefined,
): WarpAgentConfig & { name: string } {
  const imajinMcp: Record<string, WarpMcpServerConfig> = input.attachImajinMcp
    ? { imajin: { url: getMcpResource() } }
    : {};
  const mcpServers = { ...imajinMcp, ...input.mcpServers };

  return {
    name: input.name ?? jinName,
    ...(input.modelId === undefined ? {} : { model_id: input.modelId }),
    ...(input.basePrompt === undefined ? {} : { base_prompt: input.basePrompt }),
    ...(environmentId === undefined ? {} : { environment_id: environmentId }),
    ...(input.host === undefined ? {} : { worker_host: input.host }),
    ...(input.skillSpec === undefined ? {} : { skill_spec: input.skillSpec }),
    ...(Object.keys(mcpServers).length === 0 ? {} : { mcp_servers: mcpServers }),
    ...(input.computerUseEnabled === undefined
      ? {}
      : { computer_use_enabled: input.computerUseEnabled }),
  };
}

/**
 * Resolve the prompt Warp actually receives (#2021's "one real consumer"
 * checklist item).
 *
 * When `corpusContext` is set, `did`'s own corpus is searched (never a
 * caller-named DID) and the retrieved, provenance-stamped block is prepended
 * ahead of `prompt`, unchanged. A lookup failure propagates as
 * {@link CorpusContextError} rather than falling back to `prompt` alone — see
 * that class's docs for why a silent fallback would make the run's
 * provenance dishonest.
 */
async function resolvePrompt(
  did: string,
  prompt: string,
  corpusContext: CorpusContextInput | undefined,
): Promise<{ prompt: string; corpusContextMetadata: CorpusContextMetadata | undefined }> {
  if (corpusContext === undefined) {
    return { prompt, corpusContextMetadata: undefined };
  }

  const context = await fetchCorpusContext(did, corpusContext);
  return {
    prompt: `${context.promptPrefix}${CORPUS_CONTEXT_SEPARATOR}${prompt}`,
    corpusContextMetadata: context.metadata,
  };
}

/** Do not witness an unrequested parent without checking the same actor boundary. */
async function authorizeConfirmedParent(
  principalDid: string, run: WarpAgentRun, parentRunId?: string, caller?: ConnectionCaller,
): Promise<void> {
  if (!run.parentRunId || run.parentRunId === parentRunId) return;
  // Work was already accepted: report audit failure, not a retryable dispatch denial.
  try {
    await assertRunAccess(principalDid, run.parentRunId, caller);
  } catch {
    throw new WarpBriefEventError(run.runId);
  }
}

/**
 * Dispatch a Warp cloud agent as `principalDid`.
 *
 * Fails closed before any network call when the caller lacks an active
 * `warp:dispatch` grant or has no sealed key — a revoked grant therefore kills
 * dispatch immediately, with no key rotation involved.
 *
 * When the caller names no `environmentId`, their stored default is used, then
 * the node's (#1632).
 *
 * When `input.corpusContext` is set, retrieval context from the principal's
 * own corpus is prepended to the prompt before it ever reaches Warp — see
 * {@link resolvePrompt}. A corpus lookup failure fails the whole dispatch
 * (#2021): no run is created without the context the caller asked for.
 *
 * Emits `warp.agent.dispatched` fire-and-forget for the audit trail. The event
 * carries the run's identity and configuration, and — when corpus context was
 * used — what was retrieved (source, ref, hit count, content hashes), but
 * never the prompt, the retrieved snippet text, or the key.
 */

export async function dispatchAgentRun(
  principalDid: string,
  input: DispatchAgentRunInput,
  caller?: ConnectionCaller,
): Promise<WarpAgentRun> {
  assertWarpBriefSize(input.prompt);
  const trimmedPrompt = input.prompt.trim();
  if (trimmedPrompt.length === 0) {
    throw new Error('warp_invalid_prompt: prompt must be a non-empty string');
  }
  const parentRunId = input.parentRunId === undefined ? undefined : requireRunId(input.parentRunId);
  if (input.conversationId && !parentRunId) throw new WarpRunAccessError();
  if (parentRunId) {
    await assertRunAccess(principalDid, parentRunId, caller);
  }

  // Authority gate + unwrap. Everything below holds credential material.
  //
  // The environment and jin-name lookups run after the gate deliberately: both
  // hit the DB, and an unauthorized caller should not be able to make us do that
  // work before being turned away.
  const agentKey = await (caller ? requireAgentKey(principalDid, caller) : requireAgentKey(principalDid));
  const attribution = await dispatchRunAttribution(principalDid, caller);
  if (input.host !== undefined) {
    const { authorizeWorkerHost } = await import('./hosts');
    await authorizeWorkerHost(principalDid, input.host);
  }
  if (input.conversationId && parentRunId) {
    const parent = await fetchAgentRun(agentKey, parentRunId);
    if (parent.conversationId !== input.conversationId) throw new WarpRunAccessError();
  }
  const [jinName, environmentId] = await Promise.all([
    resolveJinName(principalDid),
    resolveEnvironmentId(principalDid, input.environmentId),
  ]);
  const config = buildConfig(input, jinName, environmentId);

  const { prompt, corpusContextMetadata } = await resolvePrompt(
    principalDid,
    input.prompt,
    input.corpusContext,
  );

  assertWarpBriefSize(prompt);
  const { recordWarpBrief } = await import('./brief-ledger');
  const brief = await recordWarpBrief(principalDid, prompt, { title: input.title });
  const payload = await warpFetchWithBrief(principalDid, brief, agentKey, '/agent/run', {
    method: 'POST',
    body: {
      prompt,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.conversationId === undefined ? {} : { conversation_id: input.conversationId }),
      ...(parentRunId === undefined ? {} : { parent_run_id: parentRunId }),
      config,
    },
  });

  const run = toAgentRun(payload);
  run.host ??= input.host ?? null;
  await authorizeConfirmedParent(principalDid, run, parentRunId, caller);

  log.info(
    {
      principalDid,
      runId: run.runId,
      state: run.state,
      configName: config.name,
      skillSpec: config.skill_spec,
      environmentId: config.environment_id,
      corpusContextSource: corpusContextMetadata?.source ?? null,
    },
    'Warp cloud agent dispatched',
  );

  publish('warp.agent.dispatched', {
    issuer: principalDid,
    subject: principalDid,
    scope: 'warp',
    payload: {
      runId: run.runId,
      principalDid,
      actorDid: attribution.actorDid,
      configName: config.name,
      state: run.state,
      skillSpec: config.skill_spec ?? null,
      environmentId: config.environment_id ?? null,
      // Warp-confirmed, not request-echoed — see the field docs on
      // `warp.agent.dispatched` in packages/bus/src/types.ts (#1939).
      conversationId: run.conversationId,
      parentRunId: run.parentRunId,
      // Retrieval provenance only (#2021) — never the retrieved snippet text,
      // the same invariant the rest of this event follows for the prompt.
      corpusContext: corpusContextMetadata ?? null,
      context_id: run.runId,
      context_type: 'warp.agent',
    },
  }).catch((err: unknown) => {
    log.error(
      { err: String(err), runId: run.runId },
      'Bus publish error for warp.agent.dispatched',
    );
  });

  // Await the signed brief event before acknowledging the dispatch.
  await bridgeWarpRunToLoop(
    warpRunLoopTransition(
      'loop.started',
      run.runId,
      principalDid,
      run.parentRunId,
      warpStateToLoopState(run.state),
      `Warp run dispatched (${config.name})`,
      { at: new Date().toISOString(), refs: warpRunLoopRefs(run), prArtifacts: warpRunPrArtifacts(run), brief, host: run.host, ...attribution },
    ),
  );

  assertConfirmedHost(run, input.host);
  return run;
}

/** Receipt authorization always precedes unwrapping, including system reads. */
async function requireRunKey(principalDid: string, runId: string, caller?: ConnectionCaller): Promise<string> {
  await assertRunAccess(principalDid, runId, caller);
  const credentialCaller = runCredentialCaller(caller);
  return credentialCaller ? requireAgentKey(principalDid, credentialCaller) : requireAgentKey(principalDid);
}

/**
 * Read a run's full detail as `principalDid`.
 *
 * The signed receipt gate precedes credential unwrapping and any provider read.
 *
 * Parses everything the response carries except the prompt (#1639): lifecycle
 * timestamps, `run_time`, `status_message`, cost, provenance, and the run's
 * artifacts. That is zero extra network cost — the fields were always in this
 * body — and it is what makes a failed run diagnosable and a finished one
 * measurable.
 */

export async function getAgentRun(principalDid: string, runId: string, caller?: ConnectionCaller): Promise<WarpAgentRun> {
  const id = requireRunId(runId);
  const agentKey = await requireRunKey(principalDid, id, caller);
  return fetchAgentRun(agentKey, id);
}

/**
 * `GET /agent/runs/{runId}` with an already-unwrapped key.
 *
 * Factored out of {@link getAgentRun} so {@link sendFollowup} can read a run's
 * current state to gate a resume (#1939) without unwrapping the caller's
 * sealed key a second time.
 */
async function fetchAgentRun(agentKey: string, id: string): Promise<WarpAgentRun> {
  const payload = await warpFetch(agentKey, runPath(id), { method: 'GET' });
  return withRecordedHost(toAgentRun(payload, id));
}

/**
 * List the runs the caller's own key can see (#1639).
 *
 * `state` is repeated rather than comma-joined — Warp declares it as an exploded
 * form array, so `?state=QUEUED&state=INPROGRESS` is the only shape it reads.
 */
function buildRunsQuery(input: ListAgentRunsInput): string {
  const params = new URLSearchParams();

  const name = optionalString(input.name?.trim());
  if (name !== undefined) params.set('name', name);

  for (const state of input.states ?? []) {
    const value = optionalString(state.trim());
    if (value !== undefined) params.append('state', value);
  }

  const environmentId = optionalString(input.environmentId?.trim());
  if (environmentId !== undefined) params.set('environment_id', environmentId);

  const createdAfter = optionalString(input.createdAfter?.trim());
  if (createdAfter !== undefined) params.set('created_after', createdAfter);

  const cursor = optionalString(input.cursor?.trim());
  if (cursor !== undefined) params.set('cursor', cursor);

  const ancestorRunId = optionalString(input.ancestorRunId?.trim());
  if (ancestorRunId !== undefined) params.set('ancestor_run_id', ancestorRunId);

  // Clamped rather than rejected: an out-of-range page size is a caller
  // misunderstanding, not a reason to fail a read they are entitled to.
  if (input.limit !== undefined && Number.isFinite(input.limit)) {
    const limit = Math.min(500, Math.max(1, Math.trunc(input.limit)));
    params.set('limit', String(limit));
  }

  const query = params.toString();
  return query.length === 0 ? '' : `?${query}`;
}

/**
 * List runs as `principalDid`, newest-updated first.
 *
 * Every returned run is filtered through the same signed receipt gate. Vendor
 * filters and caller-editable names never authorize a run; ancestor filters
 * require ownership first and locally verified descendant lineage afterwards.
 *
 * A run item that carries no id is skipped rather than failing the page: one
 * malformed entry should not cost the caller the other nineteen.
 */
export async function listAgentRuns(
  principalDid: string,
  input: ListAgentRunsInput = {},
  caller?: ConnectionCaller,
): Promise<WarpAgentRunPage> {
  const ancestorRunId = optionalString(input.ancestorRunId?.trim());
  if (ancestorRunId) await assertRunAccess(principalDid, ancestorRunId, caller);
  const credentialCaller = runCredentialCaller(caller);
  const agentKey = await (credentialCaller ? requireAgentKey(principalDid, credentialCaller) : requireAgentKey(principalDid));
  const payload = await warpFetch(agentKey, `/agent/runs${buildRunsQuery(input)}`, {
    method: 'GET',
  });

  const body = objectOrNull(payload);
  if (body === null) {
    throw new WarpApiError('warp_api_error: run list response was not an object', { status: 502 });
  }

  const candidates: WarpAgentRun[] = [];
  for (const entry of Array.isArray(body.runs) ? body.runs : []) {
    try {
      candidates.push(toAgentRun(entry));
    } catch {
      continue;
    }
  }

  const visible = await mapWithConcurrency(candidates, 8, async run =>
    await canAccessRun(principalDid, run.runId, caller, ancestorRunId) ? withRecordedHost(run) : null);
  const runs = visible.filter((run): run is WarpAgentRun => run !== null);
  const pageInfo = objectOrNull(body.page_info);

  return {
    runs,
    hasNextPage: booleanOrNull(pageInfo?.has_next_page) ?? false,
    nextCursor: optionalString(pageInfo?.next_cursor) ?? null,
  };
}

/**
 * Cap on the transcript text handed back, in characters.
 *
 * A transcript is unbounded upstream and ends up inside a JSON response body, so
 * it is truncated with a flag rather than streamed: a caller diagnosing a failure
 * reads the head of it, and an un-capped read is a memory hazard on the kernel
 * for no benefit.
 */
export const TRANSCRIPT_MAX_CHARS = 2_000_000;

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Resolve the transcript body, following Warp's 302 by hand.
 *
 * The redirect is followed manually and the download is fetched with **no**
 * Authorization header. Warp's `Location` is a pre-signed, time-limited URL on
 * storage infrastructure that is not Warp's API host, and letting `fetch` follow
 * it automatically risks presenting the caller's sealed Agent key to whatever
 * host that is. The signature is the credential there; ours has no business
 * being sent.
 */
async function readTranscript(response: Response): Promise<{ text: string; contentType: string | null }> {
  if (isRedirect(response.status)) {
    const location = response.headers.get('location') ?? '';
    if (location.length === 0) {
      throw new WarpApiError('warp_api_error: transcript redirect carried no Location', {
        status: 502,
      });
    }

    const download = await fetch(location);
    if (!download.ok) {
      throw new WarpApiError(`warp_api_error: ${download.status} transcript download failed`, {
        status: download.status,
      });
    }

    return { text: await download.text(), contentType: download.headers.get('content-type') };
  }

  if (!response.ok) {
    throw await readProblem(response);
  }

  // Warp documents a 302, but a 200 with the transcript inline is answered the
  // same way rather than treated as a protocol error.
  return { text: await response.text(), contentType: response.headers.get('content-type') };
}

/**
 * Read a run's raw transcript as `principalDid` (#1639).
 *
 * This is the self-diagnosis path: when a dispatched run fails, the transcript is
 * the only place that says why, and it was previously unreachable because the
 * download is auth-gated.
 */
export async function getAgentRunTranscript(
  principalDid: string,
  runId: string,
  options: { maxChars?: number } = {},
  caller?: ConnectionCaller,
): Promise<WarpAgentRunTranscript> {
  const id = requireRunId(runId);
  const maxChars =
    options.maxChars !== undefined && Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.trunc(options.maxChars)
      : TRANSCRIPT_MAX_CHARS;

  const agentKey = await requireRunKey(principalDid, id, caller);
  const response = await warpRequest(agentKey, runPath(id, '/transcript'), {
    method: 'GET',
    redirect: 'manual',
  });

  const { text, contentType } = await readTranscript(response);
  const truncated = text.length > maxChars;

  return {
    runId: id,
    content: truncated ? text.slice(0, maxChars) : text,
    contentType,
    truncated,
  };
}

/**
 * Read a run's normalized conversation as `principalDid` (#1639).
 *
 * The step tree is passed through as Warp returns it. Warp owns that union and
 * extends it (new action categories, new event names), so re-modelling it here
 * would drift silently — the same call the dispatch route makes for
 * `mcp_servers`.
 */
export async function getAgentRunConversation(
  principalDid: string,
  runId: string,
  caller?: ConnectionCaller,
): Promise<WarpAgentRunConversation> {
  const id = requireRunId(runId);

  const agentKey = await requireRunKey(principalDid, id, caller);
  const payload = await warpFetch(agentKey, runPath(id, '/conversation'), { method: 'GET' });

  const body = objectOrNull(payload);
  if (body === null) {
    throw new WarpApiError('warp_api_error: conversation response was not an object', {
      status: 502,
    });
  }

  return {
    runId: id,
    conversationId: optionalString(body.conversation_id) ?? null,
    steps: Array.isArray(body.steps) ? (body.steps as WarpConversationStep[]) : [],
  };
}

/**
 * Cancel a queued or in-progress run as `principalDid` (#1639).
 *
 * Warp answers 200 with the cancelled run id, and rejects the cases it cannot
 * serve with specific statuses — 400 for an already-terminal run, 409 while it is
 * still PENDING (retryable), 422 for run types that cannot be cancelled at all.
 * Those are surfaced as-is through {@link WarpApiError} rather than being
 * flattened, because "retry in a moment" and "never going to work" are different
 * answers for the caller.
 */
export async function cancelAgentRun(
  principalDid: string,
  runId: string,
  caller?: ConnectionCaller,
): Promise<WarpAgentRunCancellation> {
  const id = requireRunId(runId);

  const agentKey = await requireRunKey(principalDid, id, caller);
  await warpFetch(agentKey, runPath(id, '/cancel'), { method: 'POST' });

  log.info({ principalDid, runId: id }, 'Warp cloud agent run cancelled');

  return { runId: id, cancelled: true };
}

const FOLLOWUP_MODES: readonly WarpFollowupMode[] = ['normal', 'plan', 'orchestrate'];

/**
 * Publish `warp.run.resumed` for the honest record that a terminal run was
 * woken back up (#1939). Never throws: a failed audit publish must not cost
 * the resume that already happened upstream, the same invariant every other
 * `warp.*` publish in this module follows.
 *
 * `previousSessionId` and `newSessionId` are what let the sweep's
 * segment-aware in-flight tracking (#2032) attach `resumedFrom` to the
 * completion this resumed segment eventually produces — see
 * `run-watch-sweep.ts`. Durably logging this event at all depends on
 * `warp.run.resumed` being entitled by the `warp:dispatch` grant scope
 * (packages/auth/src/grant-scopes.ts); without that, `deliverToSubscribers`
 * never writes the `kernel.event_subscription_log` row the sweep reads.
 */
async function publishRunResumed(
  principalDid: string,
  run: WarpAgentRun,
  newSessionId: string | null,
  mode: WarpFollowupMode,
  brief: WarpBrief,
): Promise<void> {
  const { runId, state: previousState, sessionId: previousSessionId, parentRunId } = run;
  const resumedAt = new Date().toISOString();
  try {
    await publish('warp.run.resumed', {
      issuer: principalDid,
      subject: principalDid,
      scope: 'warp',
      payload: {
        runId,
        principalDid,
        previousState,
        previousSessionId,
        newSessionId,
        mode,
        resumedAt,
        context_id: runId,
        context_type: 'warp.agent',
      },
    });
  } catch (err) {
    log.error(
      { err: String(err), principalDid, runId },
      'Bus publish error for warp.run.resumed',
    );
  }

  // #2296: a resume starts a new loop segment onto the same loopId
  // (mirroring warp.run.resumed's own semantics) — loop.started again for
  // loopId = runId, which the loop-projection reactor treats as advancing an
  // existing loop's state rather than resetting its started_at.
  await bridgeWarpRunToLoop(
    warpRunLoopTransition(
      'loop.started',
      runId,
      principalDid,
      parentRunId,
      'running',
      `Warp run resumed from ${previousState ?? 'unknown'}`,
      { at: resumedAt, brief },
    ),
  );
}

/**
 * Send a follow-up message to an existing run as `principalDid` (#1639, #1939).
 *
 * Mid-run course correction: Warp routes the message according to whatever the
 * run is currently doing, so a 200 means "accepted", not "applied" — the effect is
 * observed through {@link getAgentRun}.
 *
 * An unknown `mode` is rejected here rather than forwarded: the set is small and
 * closed, and a typo silently downgrading a `plan` follow-up to `normal` is worse
 * than a 400.
 *
 * ## Terminal-run resume (#1939)
 * Warp's `/followups` endpoint transparently resumes a terminal run via
 * cloud-to-cloud handoff rather than refusing it — the kernel is what draws
 * the refusal line, not Warp. So every follow-up first reads the run's
 * current state with the same key: a terminal run is refused unless the
 * caller explicitly opted in with `resume: true`, which is what keeps
 * "no accidental necromancy" true regardless of what Warp itself would do.
 * When a resumed run is confirmed terminal, the delivery is followed by a
 * `warp.run.resumed` bus event — the kernel run record's honest trace of
 * *that* it happened, distinct from the follow-up's own delivery. The
 * returned {@link WarpFollowupAck.resumed} is what lets the followups route
 * re-arm the in-request watch for this new segment (#2055) — see
 * `WatchRunOptions.resumeContext`.
 */
export async function sendFollowup(
  principalDid: string,
  runId: string,
  input: SendFollowupInput,
  caller?: ConnectionCaller,
): Promise<WarpFollowupAck> {
  assertWarpBriefSize(input.message);
  const id = requireRunId(runId);

  const message = input.message;
  if (message.trim().length === 0) {
    throw new Error('warp_invalid_message: message must be a non-empty string');
  }

  if (input.mode !== undefined && !FOLLOWUP_MODES.includes(input.mode)) {
    throw new Error(`warp_invalid_mode: mode must be one of ${FOLLOWUP_MODES.join(', ')}`);
  }

  const resume = input.resume === true;

  const agentKey = await requireRunKey(principalDid, id, caller);

  const current = await fetchAgentRun(agentKey, id);
  const wasTerminal = isTerminalRunState(current.state);

  if (wasTerminal && !resume) {
    throw new Error(
      `warp_run_terminal: run ${id} has already ended (${current.state}); pass resume: true ` +
        "to continue it via Warp's cloud-to-cloud handoff",
    );
  }

  const mode = input.mode ?? 'normal';
  const { recordWarpBrief } = await import('./brief-ledger');
  const brief = await recordWarpBrief(principalDid, message, { title: current.title ?? undefined, runId: id });
  const followupPayload = await warpFetchWithBrief(principalDid, brief, agentKey, runPath(id, '/followups'), {
    method: 'POST',
    body: {
      message,
      ...(input.mode === undefined ? {} : { mode: input.mode }),
    },
  });

  log.info(
    { principalDid, runId: id, mode: input.mode ?? null, resume: wasTerminal && resume },
    'Warp run follow-up accepted',
  );

  if (wasTerminal && resume) {
    // Best-effort only: Warp's `/followups` response for a resume has not been
    // observed to carry the new segment's session id today, but nothing in the
    // segment-aware in-flight tracking (#2032) depends on capturing it here —
    // see `warp.run.resumed`'s doc in packages/bus/src/types.ts.
    const newSessionId = optionalString(objectOrNull(followupPayload)?.session_id) ?? null;
    await publishRunResumed(
      principalDid,
      current,
      newSessionId,
      mode,
      brief,
    );
    // #2055: reported back so the route can re-arm the in-request watch for
    // this resumed segment — see `WarpFollowupAck.resumed`'s doc.
    return { runId: id, accepted: true, resumed: { previousSessionId: current.sessionId } };
  }

  await bridgeWarpRunToLoop(warpRunLoopTransition(
    'loop.progress', id, principalDid, current.parentRunId,
    warpStateToLoopState(current.state), 'Warp run follow-up accepted',
    { at: new Date().toISOString(), brief },
  ));
  return { runId: id, accepted: true };
}

// ── Completion watch (#1639) ──────────────────────────────────────────────────

/** A terminal state, i.e. one nothing further will happen from. */
export type WarpRunTerminalState = 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

/**
 * Terminal run states.
 *
 * `BLOCKED` is deliberately absent: a blocked run is waiting on a human, not
 * finished, and a watch that treated it as an ending would report a completion
 * for work that is still going to happen. It still gets its own signed event,
 * `warp.run.blocked` (#1838) — see {@link publishBlockedRunOutcome} — published
 * the moment it is observed rather than only at the watch timeout.
 */
const TERMINAL_STATES = new Set<string>(['SUCCEEDED', 'FAILED', 'CANCELLED']);

/** Whether `state` is one {@link pollUntilTerminal} ends the watch on (#1838). */
export function isTerminalRunState(state: string | null): state is WarpRunTerminalState {
  return state !== null && TERMINAL_STATES.has(state);
}

/** Warp's own name for the non-terminal, human-actionable state (#1838). */
const BLOCKED_STATE = 'BLOCKED';

/**
 * Gaps between polls, in ms, applied in order and then held at the last value.
 *
 * Increasing rather than fixed because run durations are bimodal: most finish in
 * the first minute, and the ones that do not run for many minutes. A flat 5s
 * would cost ~360 reads on a 30-minute run for no extra information.
 */
export const WATCH_POLL_INTERVALS_MS: readonly number[] = [5_000, 10_000, 30_000, 60_000];

/** How long a watch waits for a terminal state before giving up. */
export const WATCH_TIMEOUT_MS = 30 * 60 * 1_000;

/**
 * Consecutive failed reads after which a watch stops.
 *
 * A read can fail transiently (a 502, a dropped connection) and retrying is
 * right. It can also fail permanently in ways that are not classifiable up front,
 * and a watch that retried those for the full 30 minutes would just be noise.
 */
const WATCH_MAX_CONSECUTIVE_ERRORS = 5;

/** State reported when a watch never managed to read the run even once. */
const UNKNOWN_STATE = 'UNKNOWN';

/** Stand-in for an artifact Warp returned without an `artifact_type`. */
const UNKNOWN_ARTIFACT_TYPE = 'UNKNOWN';

export interface WatchRunOptions {
  caller?: ConnectionCaller;
  /** Override the poll schedule. Tests pass short gaps; production uses the default. */
  intervalsMs?: readonly number[];
  /** Override the total budget. Defaults to {@link WATCH_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Injectable delay, so a test does not have to wait real seconds. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Publish `warp.run.progress` while the run is still going (#1682). Defaults
   * to on.
   *
   * The off switch exists for the caller that only wants the outcome — turning
   * it off also stops the conversation read, which is the expensive half of a
   * poll cycle.
   */
  progress?: boolean;
  /**
   * Claim the right to publish this run's terminal outcome before doing so
   * (#2043) — see this module's "Duplicate-publish race guard" doc above.
   * Should resolve `true` when the caller now owns the publish for
   * `(runId, segment)` and `false` when another caller (the sweep, or an
   * overlapping watch) already claimed it. Injected rather than imported
   * directly, so this module keeps no DB dependency of its own; the
   * dispatch route wires in the real implementation
   * (`claimTerminalPublish`, `run-watch-sweep.ts`). Omitted in most tests,
   * and by any caller that has not opted into the guard, in which case the
   * watch publishes unconditionally as it always has.
   */
  claimTerminalPublish?: (runId: string, segment: number, claimedBy: string) => Promise<boolean>;
  /**
   * Re-arm this watch for a resumed segment rather than a run's first,
   * unresumed one (#2055). When set, the terminal branch claims
   * `resumeContext.segment` instead of the hardcoded `1`, and the terminal
   * event it publishes carries `resumedFrom`/`segment` — the same
   * generation marker the sweep already attaches when *it* is the one to
   * observe a resumed segment's completion ({@link ResumeSegmentContext},
   * `resumeContextFor` in `run-watch-sweep.ts`). Omitted by the dispatch
   * route's own call (a fresh run always starts at segment 1) and supplied
   * only by the followups route, immediately after an accepted resume.
   */
  resumeContext?: ResumeSegmentContext;
}

/**
 * Wait `ms`, without holding the process open.
 *
 * The timer is unref'd: a watch may have a 60-second sleep in flight when a
 * deploy restarts the kernel, and a pending completion event is not worth
 * delaying a shutdown for.
 */
function sleepFor(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms) as unknown as { unref?: () => void };
    timer.unref?.();
  });
}

/**
 * Whether retrying this error is pointless.
 *
 * A revoked grant, a purged key, or a run this credential cannot see will answer
 * the same way for the rest of the watch, so the budget is better abandoned than
 * spent. Everything else is treated as transient and retried.
 */
function isUnrecoverableWatchError(err: unknown): boolean {
  if (err instanceof WarpApiError) {
    return err.status === 401 || err.status === 403 || err.status === 404;
  }

  const message = err instanceof Error ? err.message : String(err);
  return message.startsWith('warp_no_grant') || message.startsWith('warp_no_secret');
}

/**
 * Flatten a run's artifacts to the fields a bus listener acts on.
 *
 * `data` is Warp's own per-type object; `url` and `branch` are lifted out of it
 * because for a `PULL_REQUEST` artifact they are the PR linkage this issue exists
 * to stop people searching GitHub for. The rest of `data` is dropped rather than
 * passed through: it is unbounded, and events are persisted.
 */
function toEventArtifacts(
  artifacts: WarpRunArtifact[],
): Array<{ type: string; url: string | null; branch: string | null }> {
  return artifacts.map((artifact) => ({
    type: artifact.artifactType ?? UNKNOWN_ARTIFACT_TYPE,
    url: optionalString(artifact.data?.url) ?? null,
    branch: optionalString(artifact.data?.branch) ?? null,
  }));
}

// ── Progress watch (#1682) ────────────────────────────────────────────────────

/**
 * States a run sits in before a worker has picked it up.
 *
 * The conversation read is skipped while a run is in one of these: there is
 * nothing in it yet, and `GET /conversation` is the expensive half of a poll
 * cycle where `GET /runs/{id}` is metadata only.
 */
const PRE_START_STATES = new Set<string>(['QUEUED', 'PENDING']);

/**
 * Map a Warp run's own state string onto the loop envelope's
 * publisher-defined state vocabulary (#2296) — 'queued' | 'running' |
 * 'blocked' | 'succeeded' | 'failed' | 'cancelled', matching the vocabulary
 * `LoopEventPayload.state` documents in packages/bus/src/types.ts.
 */
function warpStateToLoopState(state: string | null): string {
  if (state === null) return 'unknown';
  if (state === BLOCKED_STATE) return 'blocked';
  if (PRE_START_STATES.has(state)) return 'queued';
  if (isTerminalRunState(state)) return state.toLowerCase();
  return 'running';
}

/**
 * Most summarised messages one progress event carries.
 *
 * A burst longer than this keeps the *most recent* messages: `newMessageCount`
 * still reports the true size, and the tail is what an agent deciding whether to
 * intervene actually needs.
 */
const PROGRESS_MAX_NEW_MESSAGES = 20;

/** Cap on the text lifted out of a single conversation message. */
const PROGRESS_MESSAGE_TEXT_MAX_CHARS = 500;

/**
 * How deep the step tree is walked.
 *
 * Warp nests a step per delegation, so the tree is shallow in practice. The cap
 * is here because the shape is passed through from an upstream response rather
 * than modelled, and an unbounded recursion over one is a stack overflow waiting
 * for a pathological payload.
 */
const PROGRESS_MAX_STEP_DEPTH = 32;

/** Stand-in for a role or block type Warp returned without one. */
const PROGRESS_UNKNOWN = 'unknown';

/** What moved between two polls. */
type ProgressChange = 'state' | 'messages' | 'usage' | 'statusMessage' | 'artifacts';

/** One conversation message, reduced to what a watcher acts on. */
interface ProgressMessage {
  index: number;
  stepId: string | null;
  role: string;
  blockTypes: string[];
  actions: string[];
  text: string | null;
}

/** A message in the flattened stream, with the step it came from. */
interface FlatMessage {
  stepId: string | null;
  message: Record<string, unknown>;
}

/** What the previous poll saw, so this one can say what changed. */
interface ProgressTracker {
  previousState: string | null;
  messageCount: number;
  usage: WarpRunUsage | null;
  statusMessage: WarpRunStatusMessage | null;
  artifactCount: number;
  pollCount: number;
  /**
   * Whether `warp.run.blocked` has already been published this watch (#1838).
   *
   * Guards against re-publishing on every subsequent poll while the run stays
   * blocked — the nudge only needs to fire once per entry into the state.
   */
  blockedNotified: boolean;
}

function newProgressTracker(): ProgressTracker {
  return {
    previousState: null,
    messageCount: 0,
    usage: null,
    statusMessage: null,
    artifactCount: 0,
    pollCount: 0,
    blockedNotified: false,
  };
}

/**
 * Depth-first walk of the step tree into one ordered message stream.
 *
 * Depth-first is what makes the index stable: a step's own messages come before
 * its children's, and Warp only ever appends, so a message's position never
 * changes between polls. That is the whole basis of the "seen up to N" diff.
 *
 * Defensive at every level because `steps` is passed through from Warp rather
 * than parsed — a malformed node is skipped, not thrown over.
 */
function flattenConversation(steps: unknown, depth = 0): FlatMessage[] {
  if (!Array.isArray(steps) || depth >= PROGRESS_MAX_STEP_DEPTH) return [];

  const flat: FlatMessage[] = [];
  for (const rawStep of steps) {
    const step = objectOrNull(rawStep);
    if (step === null) continue;

    const stepId = optionalString(step.id) ?? null;
    if (Array.isArray(step.messages)) {
      for (const rawMessage of step.messages) {
        const message = objectOrNull(rawMessage);
        if (message !== null) flat.push({ stepId, message });
      }
    }

    flat.push(...flattenConversation(step.steps, depth + 1));
  }
  return flat;
}

function truncateText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

/**
 * Reduce one message to the fields a progress event carries.
 *
 * Blocks are summarised rather than passed through: Warp's block union is
 * unbounded and carries whole command outputs, and a bus event is persisted and
 * fanned out. `blockTypes` and `actions` are what a listener branches on; `text`
 * is truncated because it is for a human reading a notification, not a
 * transcript — {@link getAgentRunTranscript} is still the way to get that.
 */
function toProgressMessage(index: number, entry: FlatMessage): ProgressMessage {
  const role = optionalString(entry.message.role) ?? PROGRESS_UNKNOWN;
  const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];

  const blockTypes: string[] = [];
  const actions: string[] = [];
  const texts: string[] = [];

  for (const rawBlock of blocks) {
    const block = objectOrNull(rawBlock);
    if (block === null) continue;

    const type = optionalString(block.type) ?? PROGRESS_UNKNOWN;
    if (!blockTypes.includes(type)) blockTypes.push(type);

    const name = optionalString(block.name);
    if (name !== undefined && !actions.includes(name)) actions.push(name);

    const text = optionalString(block.text);
    if (text !== undefined) texts.push(text);
  }

  const text = texts.join('\n');
  return {
    index,
    stepId: entry.stepId,
    role,
    blockTypes,
    actions,
    // Prompts belong only to the principal-selected brief ledger, never the bus.
    text: role === 'user' || role === 'system' || text.length === 0
      ? null : truncateText(text, PROGRESS_MESSAGE_TEXT_MAX_CHARS),
  };
}

/**
 * The run's messages so far, or null when they could not be read.
 *
 * Null rather than a throw: a failed conversation read must not cost the caller
 * the state transition it was about to report, and it must not count against the
 * consecutive-error budget that governs the run read — that budget exists to
 * decide whether the *run* is still observable.
 */
async function readConversationMessages(
  principalDid: string,
  runId: string,
  caller?: ConnectionCaller,
): Promise<FlatMessage[] | null> {
  try {
    const conversation = await getAgentRunConversation(principalDid, runId, caller);
    return flattenConversation(conversation.steps);
  } catch (err) {
    log.warn(
      { err: String(err), principalDid, runId },
      'Warp run watch could not read the conversation; progress continues without it',
    );
    return null;
  }
}

function usageMoved(before: WarpRunUsage | null, after: WarpRunUsage | null): boolean {
  if (before === null || after === null) return before !== after;
  return (
    before.inferenceCost !== after.inferenceCost ||
    before.computeCost !== after.computeCost ||
    before.platformCost !== after.platformCost
  );
}

function statusMessageMoved(
  before: WarpRunStatusMessage | null,
  after: WarpRunStatusMessage | null,
): boolean {
  if (before === null || after === null) return before !== after;
  return (
    before.message !== after.message ||
    before.errorCode !== after.errorCode ||
    before.retryable !== after.retryable
  );
}

/**
 * One readable line for the notification body.
 *
 * The notify reactor substitutes flat scalar keys only, so a listener-facing
 * summary has to be computed here rather than assembled from `newMessages`
 * downstream.
 */
function progressSummary(
  changed: readonly ProgressChange[],
  previousState: string | null,
  state: string | null,
  newMessageCount: number,
  statusMessage: WarpRunStatusMessage | null,
): string {
  // A BLOCKED run's progress is telemetry, not a replacement human request.
  if (state === BLOCKED_STATE && statusMessage?.message.trim()) {
    return statusMessage.message.trim().split(/\r?\n/, 1)[0];
  }
  const parts: string[] = [];

  if (changed.includes('state')) {
    const now = state ?? UNKNOWN_STATE;
    parts.push(previousState === null ? now : `${previousState} → ${now}`);
  }
  if (changed.includes('messages')) {
    parts.push(`${newMessageCount} new message${newMessageCount === 1 ? '' : 's'}`);
  }
  if (changed.includes('artifacts')) {
    parts.push('new artifact');
  }
  if (changed.includes('statusMessage') && statusMessage !== null) {
    parts.push(statusMessage.errorCode ?? statusMessage.message);
  }
  if (changed.includes('usage')) {
    parts.push('cost updated');
  }

  // Only reachable when the sole change was a status message being cleared.
  return parts.length === 0 ? 'updated' : parts.join('; ');
}

async function publishRunProgress(
  principalDid: string,
  run: WarpAgentRun,
  fields: {
    changed: ProgressChange[];
    previousState: string | null;
    newMessages: ProgressMessage[];
    newMessageCount: number;
    totalMessageCount: number;
    pollCount: number;
  },
): Promise<void> {
  const summary = progressSummary(
    fields.changed,
    fields.previousState,
    run.state,
    fields.newMessageCount,
    run.statusMessage,
  );
  const observedAt = new Date().toISOString();

  await publish('warp.run.progress', {
    issuer: principalDid,
    subject: principalDid,
    scope: 'warp',
    payload: {
      runId: run.runId,
      principalDid,
      state: run.state,
      previousState: fields.previousState,
      changed: fields.changed,
      summary,
      newMessages: fields.newMessages,
      newMessageCount: fields.newMessageCount,
      totalMessageCount: fields.totalMessageCount,
      requestUsage: run.requestUsage,
      statusMessage: run.statusMessage,
      artifacts: toEventArtifacts(run.artifacts),
      pollCount: fields.pollCount,
      observedAt,
      // Same context as `warp.agent.dispatched` and `warp.run.completed`, so a
      // dispatch, everything it did, and its outcome are one thread.
      context_id: run.runId,
      context_type: 'warp.agent',
    },
  });

  // #2296: loop.progress alongside warp.run.progress — same timestamp and
  // summary, so a loop reader and a warp.run.* reader see the same story.
  // Without a blocker message, telemetry must leave the existing summary alone.
  if (run.state === BLOCKED_STATE && !run.statusMessage?.message.trim()) return;
  await bridgeWarpRunToLoop(
    warpRunLoopTransition(
      'loop.progress',
      run.runId,
      principalDid,
      run.parentRunId,
      warpStateToLoopState(run.state),
      summary,
      { at: observedAt, refs: warpRunLoopRefs(run), prArtifacts: warpRunPrArtifacts(run) },
    ),
  );
}

/**
 * Report what this poll saw, if anything moved.
 *
 * Silence is the point: a poll where nothing changed publishes nothing, so the
 * event rate tracks the run's activity rather than the poll schedule. That is
 * what makes it safe to put progress on the same notify chain as the terminal
 * events.
 *
 * Never throws — the caller is mid-watch, and a failed progress publish must not
 * cost the completion event that is the watch's actual job.
 */
async function reportProgress(
  principalDid: string,
  runId: string,
  run: WarpAgentRun,
  tracker: ProgressTracker,
  caller?: ConnectionCaller,
): Promise<void> {
  try {
    const changed: ProgressChange[] = [];
    const previousState = tracker.previousState;
    const state = run.state;

    if (state !== previousState) changed.push('state');
    tracker.previousState = state;

    let newMessages: ProgressMessage[] = [];
    let newMessageCount = 0;

    if (state !== null && !PRE_START_STATES.has(state)) {
      const flat = await readConversationMessages(principalDid, runId, caller);
      if (flat !== null && flat.length > tracker.messageCount) {
        const fresh = flat
          .slice(tracker.messageCount)
          .map((entry, offset) => toProgressMessage(tracker.messageCount + offset, entry));

        newMessageCount = fresh.length;
        newMessages = fresh.slice(-PROGRESS_MAX_NEW_MESSAGES);
        tracker.messageCount = flat.length;
        changed.push('messages');
      }
    }

    if (usageMoved(tracker.usage, run.requestUsage)) {
      tracker.usage = run.requestUsage;
      changed.push('usage');
    }

    if (statusMessageMoved(tracker.statusMessage, run.statusMessage)) {
      tracker.statusMessage = run.statusMessage;
      changed.push('statusMessage');
    }

    if (run.artifacts.length !== tracker.artifactCount) {
      tracker.artifactCount = run.artifacts.length;
      changed.push('artifacts');
    }

    if (changed.length === 0) return;

    await publishRunProgress(principalDid, run, {
      changed,
      previousState,
      newMessages,
      newMessageCount,
      totalMessageCount: tracker.messageCount,
      pollCount: tracker.pollCount,
    });
  } catch (err) {
    log.warn(
      { err: String(err), principalDid, runId },
      'Warp run watch could not publish progress; the watch continues',
    );
  }
}

/**
 * Publish `warp.run.blocked` the moment a run enters BLOCKED (#1838).
 *
 * BLOCKED sits outside `TERMINAL_STATES` deliberately — the watch keeps
 * polling because the run may still resume — but a human waiting on it must
 * not learn that only once the 30-minute watch times out, which was the gap
 * this issue fixes. Published once per watch: `tracker.blockedNotified`
 * guards against re-publishing on every subsequent poll while the run stays
 * blocked.
 *
 * Never throws, the same invariant as {@link reportProgress}: a failed notify
 * must not cost the rest of the watch. Not gated by the `progress` option
 * either — unlike `warp.run.progress`, this is not operational telemetry, so
 * turning progress reporting off must not silence it.
 */
async function notifyIfBlocked(
  principalDid: string,
  run: WarpAgentRun,
  tracker: ProgressTracker,
): Promise<void> {
  if (run.state !== BLOCKED_STATE || tracker.blockedNotified) return;
  tracker.blockedNotified = true;

  try {
    await publishBlockedRunOutcome(principalDid, run);
  } catch (err) {
    log.warn(
      { err: String(err), principalDid, runId: run.runId },
      'Warp run watch could not publish warp.run.blocked; the watch continues',
    );
  }
}

/** How a watch ended. */
type WatchOutcome =
  | { kind: 'terminal'; run: WarpAgentRun; state: WarpRunTerminalState }
  /**
   * The watch's own budget elapsed while Warp still reports a non-terminal
   * state (#2032) — NOT a Warp-side timeout, hence `elapsedMs` rather than
   * anything implying an ending. The caller ({@link watchRun}) turns this into
   * `warp.run.still_running`, never `warp.run.timeout`.
   */
  | { kind: 'timeout'; lastKnownState: string; elapsedMs: number }
  /** Reads kept failing, or failed in a way retrying cannot fix. */
  | { kind: 'abandoned'; lastKnownState: string };

/**
 * Poll `runId` until it is terminal, the budget runs out, or reads stop working.
 *
 * The final sleep is truncated to the remaining budget, so the deadline gets one
 * last read landing exactly on it rather than being overshot by up to a minute.
 *
 * Every non-terminal read is also handed to {@link reportProgress} (#1682). A
 * terminal read is not: `warp.run.completed` already carries that state, and
 * publishing both would make every run report its ending twice.
 */
async function pollUntilTerminal(
  principalDid: string,
  runId: string,
  options: WatchRunOptions,
): Promise<WatchOutcome> {
  const intervals =
    options.intervalsMs !== undefined && options.intervalsMs.length > 0
      ? options.intervalsMs
      : WATCH_POLL_INTERVALS_MS;
  const timeoutMs = options.timeoutMs ?? WATCH_TIMEOUT_MS;
  const sleep = options.sleep ?? sleepFor;
  const reportsProgress = options.progress !== false;

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const tracker = newProgressTracker();
  let lastKnownState = UNKNOWN_STATE;
  let consecutiveErrors = 0;

  // Sequential by nature: each poll waits out its interval, and what the previous read
  // returned (terminal, error streak, last state) decides whether there is a next one.
  const pollAttempt = async (attempt: number): Promise<WatchOutcome> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { kind: 'timeout', lastKnownState, elapsedMs: Date.now() - startedAt };

    await sleep(Math.min(intervals[Math.min(attempt, intervals.length - 1)], remaining));

    let run: WarpAgentRun;
    try {
      run = await getAgentRun(principalDid, runId, options.caller);
      consecutiveErrors = 0;
    } catch (err) {
      consecutiveErrors += 1;
      const fatal = isUnrecoverableWatchError(err);
      log.warn(
        { err: String(err), principalDid, runId, consecutiveErrors, fatal },
        'Warp run watch could not read the run',
      );
      if (fatal || consecutiveErrors >= WATCH_MAX_CONSECUTIVE_ERRORS) {
        return { kind: 'abandoned', lastKnownState };
      }
      return pollAttempt(attempt + 1);
    }

    lastKnownState = run.state ?? lastKnownState;
    tracker.pollCount += 1;
    if (isTerminalRunState(run.state)) {
      return { kind: 'terminal', run, state: run.state };
    }

    await notifyIfBlocked(principalDid, run, tracker);

    if (reportsProgress) {
      await reportProgress(principalDid, runId, run, tracker, options.caller);
    }
    return pollAttempt(attempt + 1);
  };

  return pollAttempt(0);
}

/**
 * Enrichment for a terminal event that ends a resumed segment (#2032):
 * `resumedFrom` is the prior segment's `sessionId` and `segment` is the
 * 1-based count of segments run so far. Supplied only by the sweep
 * (`run-watch-sweep.ts`), which is the only caller that ever observes a
 * resumed segment reach terminal — the in-request watch always watches
 * segment 1, since a resume can only target an already-terminal run.
 */
export interface ResumeSegmentContext {
  resumedFrom: string | null;
  segment: number;
}

async function publishRunCompleted(
  principalDid: string,
  run: WarpAgentRun,
  state: 'SUCCEEDED' | 'CANCELLED',
  resumeContext: ResumeSegmentContext | undefined,
): Promise<void> {
  const completedAt = new Date().toISOString();

  await publish('warp.run.completed', {
    issuer: principalDid,
    subject: principalDid,
    scope: 'warp',
    payload: {
      runId: run.runId,
      state,
      title: run.title,
      configName: run.configName,
      runTime: run.runTime,
      statusMessage: run.statusMessage,
      requestUsage: run.requestUsage,
      artifacts: toEventArtifacts(run.artifacts),
      sessionLink: run.sessionLink,
      principalDid,
      completedAt,
      createdAt: run.createdAt,
      modelId: run.modelId,
      parentRunId: run.parentRunId,
      ...(resumeContext === undefined
        ? {}
        : { resumedFrom: resumeContext.resumedFrom, segment: resumeContext.segment }),
      // Same context as `warp.agent.dispatched`, so dispatch and completion are
      // one thread rather than two unrelated rows.
      context_id: run.runId,
      context_type: 'warp.agent',
    },
  });

  // #2296: loop.finished alongside warp.run.completed — gated by the same
  // claimTerminalPublish (#2043) the caller already won before reaching
  // here, so a watch/sweep race can never double-emit this.
  await bridgeWarpRunToLoop(
    warpRunLoopTransition(
      'loop.finished',
      run.runId,
      principalDid,
      run.parentRunId,
      state.toLowerCase(),
      `Warp run ${state}`,
      { at: completedAt, refs: warpRunLoopRefs(run), prArtifacts: warpRunPrArtifacts(run) },
    ),
  );
}

/**
 * One-line reason a run stopped where it did, for the notify reactor's flat
 * `{{summary}}` substitution (#1838). Prefers Warp's own error code (it is the
 * machine-readable one) and falls back to the free-text message, then to
 * `state` itself when Warp populated neither.
 */
function runStatusSummary(statusMessage: WarpRunStatusMessage | null, state: string): string {
  return statusMessage?.errorCode ?? statusMessage?.message ?? state;
}

/**
 * Publish `warp.run.failed` (#1838).
 *
 * Split out from `warp.run.completed` so a listener that only cares about
 * failures does not have to inspect `state` on the shared event to tell a
 * genuine failure from a clean SUCCEEDED/CANCELLED ending.
 */
async function publishRunFailed(
  principalDid: string,
  run: WarpAgentRun,
  resumeContext: ResumeSegmentContext | undefined,
): Promise<void> {
  const summary = runStatusSummary(run.statusMessage, 'FAILED');
  const failedAt = new Date().toISOString();

  await publish('warp.run.failed', {
    issuer: principalDid,
    subject: principalDid,
    scope: 'warp',
    payload: {
      runId: run.runId,
      state: 'FAILED',
      title: run.title,
      configName: run.configName,
      runTime: run.runTime,
      statusMessage: run.statusMessage,
      summary,
      requestUsage: run.requestUsage,
      artifacts: toEventArtifacts(run.artifacts),
      sessionLink: run.sessionLink,
      principalDid,
      failedAt,
      createdAt: run.createdAt,
      modelId: run.modelId,
      parentRunId: run.parentRunId,
      ...(resumeContext === undefined
        ? {}
        : { resumedFrom: resumeContext.resumedFrom, segment: resumeContext.segment }),
      context_id: run.runId,
      context_type: 'warp.agent',
    },
  });

  // #2296: loop.finished alongside warp.run.failed — same claim-gated
  // idempotency as publishRunCompleted above.
  await bridgeWarpRunToLoop(
    warpRunLoopTransition('loop.finished', run.runId, principalDid, run.parentRunId, 'failed', summary,
      { at: failedAt, refs: warpRunLoopRefs(run), prArtifacts: warpRunPrArtifacts(run) }),
  );
}

/**
 * Publish `warp.run.blocked` (#1838).
 *
 * BLOCKED is the state this issue exists for: previously a blocked run was
 * silent until either a human polled {@link getAgentRun} by hand or the
 * watch's 30-minute budget expired and reported a generic timeout. This is
 * the first-class, immediate nudge instead.
 */
async function publishRunBlocked(principalDid: string, run: WarpAgentRun): Promise<void> {
  const summary = (run.statusMessage?.message.trim() || 'BLOCKED').split(/\r?\n/, 1)[0];
  const blockedAt = new Date().toISOString();

  await publish('warp.run.blocked', {
    issuer: principalDid,
    subject: principalDid,
    scope: 'warp',
    payload: {
      runId: run.runId,
      state: 'BLOCKED',
      title: run.title,
      configName: run.configName,
      statusMessage: run.statusMessage,
      summary,
      artifacts: toEventArtifacts(run.artifacts),
      sessionLink: run.sessionLink,
      principalDid,
      blockedAt,
      context_id: run.runId,
      context_type: 'warp.agent',
    },
  });

  // #2296: loop.blocked alongside warp.run.blocked, gated by the same
  // tracker.blockedNotified/hasPublishedBlockedNotice guard the caller
  // already applies — idempotent for free.
  await bridgeWarpRunToLoop(
    warpRunLoopTransition('loop.blocked', run.runId, principalDid, run.parentRunId, 'blocked', summary,
      { at: blockedAt, refs: warpRunLoopRefs(run), prArtifacts: warpRunPrArtifacts(run) }),
  );
}

/**
 * Publish the right terminal event for `state` (#1838).
 *
 * Single source of truth for "which event does this terminal state become",
 * shared by the in-request watch ({@link watchRun}) and the scheduled fallback
 * sweep (`apps/kernel/src/lib/warp/run-watch-sweep.ts`) that picks up a run
 * whose in-request watch never got to report it — see that module's docs for
 * why one is needed at all.
 *
 * `resumeContext` is omitted by every single-segment caller (including
 * {@link watchRun} always) and supplied by the sweep only when the run being
 * finalised has a resume in its history (#2032) — see
 * {@link ResumeSegmentContext}.
 */
export async function publishTerminalRunOutcome(
  principalDid: string,
  run: WarpAgentRun,
  state: WarpRunTerminalState,
  resumeContext?: ResumeSegmentContext,
): Promise<void> {
  if (state === 'FAILED') {
    await publishRunFailed(principalDid, run, resumeContext);
  } else {
    await publishRunCompleted(principalDid, run, state, resumeContext);
  }
  // Metering is fail-open and independently retried from durable terminal
  // records/known-root lifecycle observations, not the publish-claim gate.
  try {
    const { recordWarpRunUsage } = await import('../usage/warp-incurred');
    await recordWarpRunUsage(principalDid, run);
  } catch {
    log.warn({ principalDid, runId: run.runId }, 'Warp incurred meter unavailable; completion preserved');
  }
}

/**
 * Publish `warp.run.blocked` for a run found blocked outside the in-request
 * watch, e.g. from the scheduled sweep (#1838).
 */
export async function publishBlockedRunOutcome(principalDid: string, run: WarpAgentRun): Promise<void> {
  await publishRunBlocked(principalDid, run);
}

/**
 * Publish `warp.run.timeout` (#1639, Stage 3; narrowed by #2032).
 *
 * Reserved for the genuinely unresolved case now: the scheduled sweep's own
 * `SWEEP_LOOKBACK_MS` has elapsed since the run's latest activity with still
 * no terminal state observed. The in-request watch's own budget elapsing is
 * NOT this any more — see {@link publishRunStillRunning} — so this is exported
 * for `run-watch-sweep.ts` to call and is no longer called from within this
 * module's own {@link watchRun}.
 */
export async function publishTimeoutRunOutcome(
  principalDid: string,
  runId: string,
  lastKnownState: string,
): Promise<void> {
  const timedOutAt = new Date().toISOString();

  await publish('warp.run.timeout', {
    issuer: principalDid,
    subject: principalDid,
    scope: 'warp',
    payload: {
      runId,
      lastKnownState,
      principalDid,
      timedOutAt,
      context_id: runId,
      context_type: 'warp.agent',
    },
  });

  // #2296: loop.finished alongside warp.run.timeout — the sweep's own
  // SWEEP_LOOKBACK_MS + mayPublishTerminalOutcome claim guard (#2043)
  // already dedupe this the same way as the other terminal outcomes.
  // parentRunId is unavailable here (this call site only has runId/state,
  // not the full WarpAgentRun) — harmless: the loop-projection upsert
  // COALESCEs a null parentLoopId onto the loop's existing lineage from its
  // original loop.started row rather than clearing it.
  await bridgeWarpRunToLoop(
    warpRunLoopTransition(
      'loop.finished',
      runId,
      principalDid,
      null,
      'timeout',
      `Warp run timed out (last known state: ${lastKnownState})`,
      { at: timedOutAt },
    ),
  );
}

/**
 * Publish `warp.run.still_running` (#2032).
 *
 * What the in-request watch now reports instead of `warp.run.timeout` when
 * its own 30-minute budget elapses but Warp still reports a non-terminal
 * state: this is not an ending, so it stays non-terminal and the run stays
 * in the scheduled sweep's in-flight set (no terminal row is written here).
 */
async function publishRunStillRunning(
  principalDid: string,
  runId: string,
  lastKnownState: string,
  elapsedMs: number,
  watchBudgetMs: number,
): Promise<void> {
  await publish('warp.run.still_running', {
    issuer: principalDid,
    subject: principalDid,
    scope: 'warp',
    payload: {
      runId,
      principalDid,
      state: lastKnownState,
      elapsedMs,
      watchBudgetMs,
      observedAt: new Date().toISOString(),
      context_id: runId,
      context_type: 'warp.agent',
    },
  });
}

/**
 * Watch a dispatched run to its end and put the outcome on the bus (#1639).
 *
 * Publishes `warp.run.completed` (or `warp.run.failed`) on a terminal state.
 * When this watch's own 30-minute budget elapses first, it publishes
 * `warp.run.still_running` — NOT `warp.run.timeout` (#2032) — because Warp
 * may well still finish the run; the scheduled sweep keeps watching
 * afterwards and is what eventually reports the true outcome, whether that
 * is a late completion or (only after its own much longer lookback with
 * still no terminal state) a genuine `warp.run.timeout`.
 *
 * Along the way it publishes `warp.run.progress` whenever a poll sees the run
 * move (#1682) — a state transition, new conversation messages, cost, an
 * artifact, or an early error. Polls where nothing changed publish nothing, so a
 * quiet run stays quiet. Pass `progress: false` to watch for the outcome only.
 *
 * Reads with the caller's own sealed key, through {@link getAgentRun} and
 * {@link getAgentRunConversation}, so a watch has exactly the authority the
 * dispatch had and dies with the grant.
 *
 * **Never rejects and never throws.** This is started fire-and-forget from the
 * dispatch route, where an unhandled rejection would be a process-level event for
 * something as inconsequential as a failed status read. Every failure is logged
 * and swallowed instead.
 *
 * Returns a promise that resolves when the watch is done, so callers that *do*
 * care (tests, a future synchronous "dispatch and wait") can await it.
 */
async function watchRunWork(
  principalDid: string,
  runId: string,
  options: WatchRunOptions = {},
): Promise<void> {
  try {
    const id = requireRunId(runId);
    const outcome = await pollUntilTerminal(principalDid, id, options);

    if (outcome.kind === 'terminal') {
      // #2055: a watch re-armed by the followups route after a resume claims
      // and publishes as that resumed segment; every other caller (the
      // dispatch route's own call, and every test that omits the option)
      // keeps claiming segment 1, exactly as before this fix.
      const segment = options.resumeContext?.segment ?? 1;

      log.info(
        {
          principalDid,
          runId: id,
          state: outcome.state,
          runTime: outcome.run.runTime,
          errorCode: outcome.run.statusMessage?.errorCode ?? null,
          segment,
        },
        'Warp cloud agent run reached a terminal state',
      );

      // #2043: claim this segment's right to publish before doing so. A
      // caller that did not pass `claimTerminalPublish` (most tests, and any
      // caller that has not opted into the guard) publishes unconditionally,
      // exactly as before this fix.
      if (options.claimTerminalPublish !== undefined) {
        const claimed = await options.claimTerminalPublish(id, segment, 'in-request-watch');
        if (!claimed) {
          log.info(
            { principalDid, runId: id, state: outcome.state, segment },
            'Warp run watch: terminal outcome for this segment already claimed by another publisher; skipping duplicate publish',
          );
          return;
        }
      }

      await publishTerminalRunOutcome(principalDid, outcome.run, outcome.state, options.resumeContext);
      return;
    }

    if (outcome.kind === 'timeout') {
      const watchBudgetMs = options.timeoutMs ?? WATCH_TIMEOUT_MS;
      log.info(
        {
          principalDid,
          runId: id,
          lastKnownState: outcome.lastKnownState,
          elapsedMs: outcome.elapsedMs,
          watchBudgetMs,
        },
        'Warp run watch budget elapsed while the run is still going; the sweep will keep watching',
      );
      await publishRunStillRunning(principalDid, id, outcome.lastKnownState, outcome.elapsedMs, watchBudgetMs);
      return;
    }

    // Abandoned: the run may still be running, but nothing is going to report on
    // it. No event, because we know nothing about the outcome — only that we can
    // no longer see it, which the warn above already records.
    log.warn(
      { principalDid, runId: id, lastKnownState: outcome.lastKnownState },
      'Warp run watch abandoned; the run is no longer readable',
    );
  } catch (err) {
    log.error({ err: String(err), principalDid, runId }, 'Warp run watch failed');
  }
}

export const watchRun = inDatabaseLane('warp-watch', watchRunWork);
