/**
 * MCP Warp Cloud Agent tools (#1428).
 *
 * Adds `warp_*` tools to the MCP registry. All tools act on behalf of `ctx.did`
 * (the resource-owner DID from the OAuth access token); no tool can reach a
 * different DID's vault or grant. Run access additionally requires the shared
 * signed-receipt gate, even when several actors share an org credential.
 *
 * This is the agent-to-agent wire: a `{username}-jin` speaking MCP dispatches a
 * Warp cloud agent under its own sealed credential, so the spawned run is
 * attributed to that jin's service account rather than to a human.
 *
 * `warp_seal_key`: takes the Warp Agent key and seals it immediately as a v2
 * delegation-grant vault field. The key is NEVER logged, NEVER echoed back,
 * NEVER returned.
 *
 * ## Run surface (#1639)
 * Dispatch alone made a jin able to *start* work it could not then observe: the
 * only readable field was the lifecycle state, so a failed run was a dead end and
 * a running one could not be corrected. These tools close that loop over the
 * client functions the same issue added — list, read, transcript, conversation,
 * follow-up, cancel. Every operation uses dispatch.ts's receipt boundary;
 * key custody and the `warp:dispatch` scope alone never authorize a run ID.
 *
 * Template: modelled on tools/discord.ts.
 * RFC-32 federated-growth contract: only this file + tools/index.ts change.
 */
import type { McpTool } from '../types';
import { str, num, json } from './utils';
import { callerArguments } from '@/src/lib/kernel/connection-principal-policy';
import { WarpHostError, WarpHostMismatchError, WarpRunAccessError } from '@/src/lib/warp/errors';
import { parseWorkerHost } from '@/src/lib/warp/host-policy';
import { assertWarpBriefSize, WARP_BRIEF_MAX_BYTES } from '@/src/lib/warp/brief-limit';
import { sealWarpAgentKey, WARP_DISPATCH_SCOPE } from '@/src/lib/warp/connector';
import { CORPUS_CONTEXT_MAX_LIMIT, type CorpusContextInput } from '@/src/lib/warp/corpus-context';
import {
  cancelAgentRun,
  dispatchAgentRun,
  getAgentRun,
  getAgentRunConversation,
  getAgentRunTranscript,
  listAgentRuns,
  sendFollowup,
  type ListAgentRunsInput,
  type WarpFollowupMode,
  type WarpMcpServerConfig,
} from '@/src/lib/warp/dispatch';

/**
 * The `run_id` argument, or a throw naming the field that was missing.
 *
 * Every per-run tool validates through here so a blank id fails before the
 * credential is unwrapped, and every one of them fails with the same message.
 */
function requireRunIdArg(args: Record<string, unknown>): string {
  const runId = str(args, 'run_id');
  if (runId === undefined) throw new Error('run_id is required');
  return runId;
}

// ── Key ingestion ─────────────────────────────────────────────────────────────

const sealKeyTool: McpTool = {
  name: 'warp_seal_key',
  requiredScope: WARP_DISPATCH_SCOPE,
  description:
    'Seal your Warp Agent key in the Imajin vault so warp_dispatch_agent can spawn ' +
    'Warp cloud agents under your own credential. The key is encrypted immediately on ' +
    'receipt as a revocable delegation grant, and is never logged, echoed, or returned. ' +
    'Run this once; re-run to rotate. Revoking the grant kills dispatch without ' +
    'rotating the key. Requires an active warp:dispatch grant in your scope-manifest.',
  inputSchema: {
    type: 'object',
    properties: {
      key: {
        type: 'string',
        description: 'Your Warp Agent API key (Warp Settings → Platform)',
      },
    },
    required: ['key'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const key = str(args, 'key');
    if (key === undefined) throw new Error('key is required');

    await sealWarpAgentKey(ctx.did, key);

    // Do NOT echo the key or any derivative. Return only a safe confirmation.
    return json({ sealed: true, did: ctx.did });
  },
};

// ── Dispatch ──────────────────────────────────────────────────────────────────

/** Read the optional `mcp_servers` map, ignoring a non-object argument. */
function mcpServersArg(args: Record<string, unknown>): Record<string, WarpMcpServerConfig> | undefined {
  const value = args.mcp_servers;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, WarpMcpServerConfig>;
}

/**
 * Read the optional `corpus_context` object, ignoring a non-object argument.
 *
 * No DID field is read here (or accepted at all): `dispatchAgentRun` always
 * searches `ctx.did`'s own corpus (#2021), so a caller has no way to name a
 * different one through this tool.
 */
function corpusContextArg(args: Record<string, unknown>): CorpusContextInput | undefined {
  const value = args.corpus_context;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;

  const body = value as Record<string, unknown>;
  const source = str(body, 'source');
  const query = str(body, 'query');
  if (source === undefined || query === undefined) return undefined;

  const ref = str(body, 'ref');
  const rawLimit = num(body, 'limit');
  const limit = rawLimit === undefined ? undefined : Math.min(CORPUS_CONTEXT_MAX_LIMIT, Math.max(1, Math.trunc(rawLimit)));
  const maxChars = num(body, 'max_chars');

  return {
    source,
    query,
    ...(ref === undefined ? {} : { ref }),
    ...(limit === undefined ? {} : { limit }),
    ...(maxChars === undefined ? {} : { maxChars }),
  };
}

const dispatchTool: McpTool = {
  name: 'warp_dispatch_agent',
  requiredScope: WARP_DISPATCH_SCOPE,
  description:
    'Dispatch a Warp cloud agent using your sealed Warp Agent key. The run is stamped ' +
    '{your-handle}-jin for traceability and is attributed to your key\'s Warp service ' +
    'account, not to a human. Returns the run id, state, and session link. ' +
    'Requires an active warp:dispatch grant and a key sealed via warp_seal_key.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: `The task for the cloud agent to carry out; final prompt including corpus context must be at most ${WARP_BRIEF_MAX_BYTES} UTF-8 bytes`,
      },
      title: {
        type: 'string',
        description: 'Optional human-readable run title',
      },
      skill_spec: {
        type: 'string',
        description:
          'Optional skill to use as the base prompt, as "owner/repo:skill-name" or ' +
          '"owner/repo:path/to/SKILL.md" (e.g. "ima-jin/imajin-ai:catalyst")',
      },
      environment_id: {
        type: 'string',
        description: 'Optional Warp cloud environment UID to run in',
      },
      host: {
        type: 'string',
        description: 'Exact self-hosted worker ID registered for the acting principal; refused rather than falling back to hosted compute',
      },
      conversation_id: {
        type: 'string',
        description:
          'Optional conversation id to continue — Warp resumes from where a prior ' +
          'run left off. Requires parent_run_id naming an owned run in that conversation.',
      },
      parent_run_id: {
        type: 'string',
        description:
          'Optional parent run id for an orchestration hierarchy. The parent run ' +
          'must have a signed receipt authorizing your actor.',
      },
      model_id: {
        type: 'string',
        description: 'Optional model override (defaults to the team default)',
      },
      base_prompt: {
        type: 'string',
        description: 'Optional base prompt shaping the agent behaviour',
      },
      attach_imajin_mcp: {
        type: 'boolean',
        description:
          'Attach mcp.imajin.ai to the dispatched agent so it acts through Imajin ' +
          'primitives. Supply the agent\'s own bearer token via mcp_servers if needed.',
      },
      mcp_servers: {
        type: 'object',
        description:
          'Optional map of MCP server name to config, e.g. ' +
          '{ "imajin": { "url": "https://mcp.imajin.ai/mcp", "headers": { … } } }',
      },
      corpus_context: {
        type: 'object',
        description:
          'Retrieve evidence from your own corpus and prepend it to the prompt before dispatch ' +
          'Always searches your own corpus — there is no way to name a different DID here. ' +
          'A search failure (corpus unreachable, unknown ref, access-claim rejection) fails the ' +
          'whole dispatch rather than silently proceeding without the requested context.',
        properties: {
          source: { type: 'string', description: 'Required, e.g. "github:ima-jin/imajin-ai".' },
          query: { type: 'string', description: 'Required search query text.' },
          ref: {
            type: 'string',
            description: 'Optional: pin to a previously-ingested git sha for source.',
          },
          limit: { type: 'number', description: 'Optional, 1–20. Defaults to 8.' },
          max_chars: { type: 'number', description: 'Optional cap on the retrieved block. Defaults to 6000.' },
        },
        required: ['source', 'query'],
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const prompt = args.prompt;
    if (typeof prompt !== 'string' || prompt.trim().length === 0) throw new Error('prompt is required');
    assertWarpBriefSize(prompt);

    const title = str(args, 'title');
    const skillSpec = str(args, 'skill_spec');
    const environmentId = str(args, 'environment_id');
    const host = parseWorkerHost(args.host);
    const conversationId = str(args, 'conversation_id');
    const parentRunId = str(args, 'parent_run_id');
    const modelId = str(args, 'model_id');
    const basePrompt = str(args, 'base_prompt');
    const mcpServers = mcpServersArg(args);
    const corpusContext = corpusContextArg(args);

    const run = await dispatchAgentRun(ctx.credentialDid ?? ctx.did, {
      prompt,
      ...(title === undefined ? {} : { title }),
      ...(skillSpec === undefined ? {} : { skillSpec }),
      ...(environmentId === undefined ? {} : { environmentId }),
      ...(host === undefined ? {} : { host }),
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(parentRunId === undefined ? {} : { parentRunId }),
      ...(modelId === undefined ? {} : { modelId }),
      ...(basePrompt === undefined ? {} : { basePrompt }),
      ...(mcpServers === undefined ? {} : { mcpServers }),
      ...(corpusContext === undefined ? {} : { corpusContext }),
      ...(typeof args.attach_imajin_mcp === 'boolean'
        ? { attachImajinMcp: args.attach_imajin_mcp }
        : {}),
    }, ...callerArguments(ctx.connectionCaller));

    return json(run);
  },
};

// ── Run status ────────────────────────────────────────────────────────────────

const getRunTool: McpTool = {
  name: 'warp_get_run',
  requiredScope: WARP_DISPATCH_SCOPE,
  description:
    'Read the full detail of a Warp cloud agent run you dispatched: lifecycle state ' +
    'and status message (with Warp\'s error code when it failed), session link, ' +
    'created/started/updated timestamps and run_time, cost (inference, compute, ' +
    'platform), creator and executor, resolved model/environment/skill, and the ' +
    'artifacts it produced — including the url and branch of any pull request. ' +
    'Read with your own sealed key, so only your own runs are visible. ' +
    'Requires an active warp:dispatch grant and a key sealed via warp_seal_key.',
  inputSchema: {
    type: 'object',
    properties: {
      run_id: {
        type: 'string',
        description: 'The run id returned by warp_dispatch_agent',
      },
    },
    required: ['run_id'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    return json(await getAgentRun(ctx.credentialDid ?? ctx.did, requireRunIdArg(args), ...callerArguments(ctx.connectionCaller)));
  },
};

// ── Run history ───────────────────────────────────────────────────────────────

/**
 * Read the `state` filter, which is one state or several.
 *
 * Warp matches any of the given states, so both shapes map onto the client's
 * `states` array. Non-string entries are dropped rather than failing the list: a
 * malformed filter should narrow the read, never deny it.
 */
function statesArg(args: Record<string, unknown>): string[] | undefined {
  const value = args.state;
  let candidates: unknown[];
  if (typeof value === 'string') {
    candidates = [value];
  } else if (Array.isArray(value)) {
    candidates = value;
  } else {
    candidates = [];
  }

  const states: string[] = [];
  for (const entry of candidates) {
    if (typeof entry !== 'string') continue;
    const state = entry.trim();
    if (state.length > 0) states.push(state);
  }

  return states.length === 0 ? undefined : states;
}

/** Filters for {@link listAgentRuns}, read off the snake_case MCP arguments. */
function listFilters(args: Record<string, unknown>): ListAgentRunsInput {
  const name = str(args, 'name');
  const states = statesArg(args);
  const environmentId = str(args, 'environment_id');
  const createdAfter = str(args, 'created_after');
  const cursor = str(args, 'cursor');
  const ancestorRunId = str(args, 'ancestor_run_id');
  const limit = num(args, 'limit');

  return {
    ...(name === undefined ? {} : { name }),
    ...(states === undefined ? {} : { states }),
    ...(environmentId === undefined ? {} : { environmentId }),
    ...(createdAfter === undefined ? {} : { createdAfter }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(ancestorRunId === undefined ? {} : { ancestorRunId }),
    ...(limit === undefined ? {} : { limit }),
  };
}

const listRunsTool: McpTool = {
  name: 'warp_list_runs',
  requiredScope: WARP_DISPATCH_SCOPE,
  description:
    'List the Warp cloud agent runs your sealed key can see, newest-updated first. ' +
    'Filter by the {your-handle}-jin name a dispatch was stamped with, by state, by ' +
    'environment, or by creation time — this is how you read your own run history ' +
    'and what it cost. Returns { runs, hasNextPage, nextCursor }; pass nextCursor ' +
    'back as cursor for the next page. Only your own runs are visible. ' +
    'Requires an active warp:dispatch grant and a key sealed via warp_seal_key.',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description:
          'Optional Warp config name to match, i.e. the {your-handle}-jin tag a ' +
          'dispatch was stamped with (e.g. "veteze-jin")',
      },
      state: {
        description:
          'Optional run state, or a list of states to match any of: QUEUED, ' +
          'INPROGRESS, SUCCEEDED, FAILED, CANCELLED, BLOCKED',
        anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
      },
      environment_id: {
        type: 'string',
        description: 'Optional Warp cloud environment UID the runs landed in',
      },
      created_after: {
        type: 'string',
        description: 'Optional RFC-3339 lower bound on creation time, e.g. "2026-08-01T00:00:00Z"',
      },
      limit: {
        type: 'number',
        description: 'Optional page size, 1–500 (Warp defaults to 20). Out-of-range values are clamped.',
      },
      cursor: {
        type: 'string',
        description: 'Optional nextCursor from a previous warp_list_runs page',
      },
      ancestor_run_id: {
        type: 'string',
        description:
          'Optional run id — lists every run spawned, directly or transitively, ' +
          "from this ancestor's parentRunId lineage",
      },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    return json(await listAgentRuns(ctx.credentialDid ?? ctx.did, listFilters(args), ...callerArguments(ctx.connectionCaller)));
  },
};

// ── Run output ────────────────────────────────────────────────────────────────

const getTranscriptTool: McpTool = {
  name: 'warp_get_transcript',
  requiredScope: WARP_DISPATCH_SCOPE,
  description:
    'Read the raw transcript of a Warp cloud agent run you dispatched. This is the ' +
    'self-diagnosis path: when a run fails, the transcript is the only place that ' +
    'says why. Returns { runId, content, contentType, truncated }; content is capped ' +
    'and truncated is true when it was cut. Read with your own sealed key, so only ' +
    'your own runs are visible. Requires an active warp:dispatch grant and a key ' +
    'sealed via warp_seal_key.',
  inputSchema: {
    type: 'object',
    properties: {
      run_id: {
        type: 'string',
        description: 'The run id returned by warp_dispatch_agent',
      },
      max_chars: {
        type: 'number',
        description:
          'Optional cap on the transcript text returned, in characters. Lower it when ' +
          'you only need the head of a long transcript.',
      },
    },
    required: ['run_id'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const runId = requireRunIdArg(args);
    const maxChars = num(args, 'max_chars');

    return json(
      await getAgentRunTranscript(
        ctx.credentialDid ?? ctx.did,
        runId,
        maxChars === undefined ? {} : { maxChars },
        ...callerArguments(ctx.connectionCaller),
      ),
    );
  },
};

const getConversationTool: McpTool = {
  name: 'warp_get_conversation',
  requiredScope: WARP_DISPATCH_SCOPE,
  description:
    'Read the normalized conversation of a Warp cloud agent run you dispatched: the ' +
    'step tree with each message\'s role and content blocks (text, actions, action ' +
    'results, events). Prefer this over warp_get_transcript when you want to reason ' +
    'about what the agent did rather than read raw text. Returns ' +
    '{ runId, conversationId, steps }. Read with your own sealed key, so only your ' +
    'own runs are visible. Requires an active warp:dispatch grant and a key sealed ' +
    'via warp_seal_key.',
  inputSchema: {
    type: 'object',
    properties: {
      run_id: {
        type: 'string',
        description: 'The run id returned by warp_dispatch_agent',
      },
    },
    required: ['run_id'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    return json(await getAgentRunConversation(ctx.credentialDid ?? ctx.did, requireRunIdArg(args), ...callerArguments(ctx.connectionCaller)));
  },
};

// ── Run control ───────────────────────────────────────────────────────────────

const sendFollowupTool: McpTool = {
  name: 'warp_send_followup',
  requiredScope: WARP_DISPATCH_SCOPE,
  description:
    'Send a message to a Warp cloud agent run that is already going — mid-run course ' +
    'correction instead of cancel-and-redispatch. Returns { runId, accepted: true }: ' +
    'acceptance is not application, so observe the effect with warp_get_run. ' +
    'Delivered with your own sealed key, so you can only talk to your own runs. ' +
    'A run that has already ended is refused unless resume is set — pass ' +
    'resume: true to continue it via Warp\'s cloud-to-cloud handoff. ' +
    'Requires an active warp:dispatch grant and a key sealed via warp_seal_key.',
  inputSchema: {
    type: 'object',
    properties: {
      run_id: {
        type: 'string',
        description: 'The run id returned by warp_dispatch_agent',
      },
      message: {
        type: 'string',
        description: `The message to deliver to the running agent, at most ${WARP_BRIEF_MAX_BYTES} UTF-8 bytes`,
      },
      mode: {
        type: 'string',
        enum: ['normal', 'plan', 'orchestrate'],
        description:
          'Optional query mode for the message (defaults to normal). Warp does not ' +
          'infer this from the message text, so state it when you want plan or ' +
          'orchestrate behaviour.',
      },
      resume: {
        type: 'boolean',
        description:
          'Continue a run that has already ended, via cloud-to-cloud handoff. ' +
          'Defaults to false — a terminal run is refused unless this is explicitly true.',
      },
    },
    required: ['run_id', 'message'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const runId = requireRunIdArg(args);

    const message = args.message;
    if (typeof message !== 'string' || message.trim().length === 0) throw new Error('message is required');
    assertWarpBriefSize(message);

    // Cast rather than validated here: the closed set lives in the client, so the
    // HTTP and MCP callers reject an unknown mode with the same error.
    const mode = str(args, 'mode') as WarpFollowupMode | undefined;
    const resume = typeof args.resume === 'boolean' ? args.resume : undefined;

    return json(
      await sendFollowup(ctx.credentialDid ?? ctx.did, runId, {
        message,
        ...(mode === undefined ? {} : { mode }),
        ...(resume === undefined ? {} : { resume }),
      }, ...callerArguments(ctx.connectionCaller)),
    );
  },
};

const cancelRunTool: McpTool = {
  name: 'warp_cancel_run',
  requiredScope: WARP_DISPATCH_SCOPE,
  description:
    'Cancel a queued or in-progress Warp cloud agent run you dispatched, so a run ' +
    'that is going the wrong way stops costing money. Returns ' +
    '{ runId, cancelled: true }. A run that is already finished, still pending, or ' +
    'of a type Warp cannot cancel is reported as an error rather than silently ' +
    'succeeding. Cancelled with your own sealed key, so you can only cancel your own ' +
    'runs. Requires an active warp:dispatch grant and a key sealed via warp_seal_key.',
  inputSchema: {
    type: 'object',
    properties: {
      run_id: {
        type: 'string',
        description: 'The run id returned by warp_dispatch_agent',
      },
    },
    required: ['run_id'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    return json(await cancelAgentRun(ctx.credentialDid ?? ctx.did, requireRunIdArg(args), ...callerArguments(ctx.connectionCaller)));
  },
};

const tools: McpTool[] = [
  sealKeyTool,
  dispatchTool,
  getRunTool,
  listRunsTool,
  getTranscriptTool,
  getConversationTool,
  sendFollowupTool,
  cancelRunTool,
];

/** No alternate custody implementation: use the same caller-aware HTTP twin. */
export const warpTools: McpTool[] = tools.map(tool => ({
  ...tool,
  async handler(args, ctx) {
    if (!ctx.actingFor) return tool.handler(args, ctx);
    const { AgentOAuthError, mcpCredentialContext } = await import('../agent-binding');
    if (tool.name === 'warp_seal_key') {
      throw new AgentOAuthError('agent_key_management_forbidden',
        'Manage the assigned identity’s Warp connection on /auth/connectors; gateway consent never accepts service keys.');
    }
    const principal = await mcpCredentialContext(ctx, 'warp');
    try {
      return await tool.handler(args, { ...ctx, credentialDid: principal.ownerDid, connectionCaller: principal.caller });
    } catch (error) {
      if (error instanceof WarpRunAccessError || error instanceof WarpHostError || error instanceof WarpHostMismatchError) throw error;
      throw new AgentOAuthError('agent_connection_unavailable',
        'Restore the assigned identity’s active Warp connection and custody on /auth/connectors.');
    }
  },
}));
