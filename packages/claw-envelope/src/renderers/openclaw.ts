/**
 * OpenClaw renderer (imajin-ai#2186, RFC-31 Phase 1).
 *
 * Maps a harness-agnostic `ContextEnvelope` onto OpenClaw's own workspace and
 * plugin-config shape. Verified against a local checkout of the
 * `openclaw-imajin-plugin` package (openclaw.plugin.json + README at
 * 4b81716, breaking change #155). The plugin requires an `agents` map with
 * sealed keypair SecretRefs; `gatewayAgent` selects its Gateway identity.
 * Top-level identity fields are inert to the plugin and retained only for
 * the separately installed passthrough updater. No key material is rendered.
 *
 * Unlike NanoClaw, OpenClaw's real on-disk workspace shape genuinely IS
 * RFC-31's own vocabulary (`docs/canon/rfcs/RFC-31-agent-execution-sandbox.md`'s
 * "Workspace: The Agent IS Its Files" section: `AGENTS.md`, `SOUL.md`,
 * `MEMORY.md`, `USER.md`, `memory/README.md`, `memory/context/*.md`) — so
 * this renderer does not need NanoClaw's persona-squash step
 * (`instructions.prepend.md`) or a channel-adapter copy/barrel-import step:
 * the Imajin tool/channel surface for OpenClaw ships as a normal OpenClaw
 * plugin (`openclaw-imajin-plugin`, a sibling repo), wired entirely through
 * `openclaw.json` config — no source-tree fork, no copy step.
 *
 * A staff workspace supplies USER's human section and all policy files
 * through the envelope. Otherwise USER is derived from identity and live
 * grant references. Workspace application preserves staff-owned continuity.
 */
import { createHash } from 'node:crypto';
import type { ContextEnvelope, RenderedFile, RenderedTree } from '../types';
import { controlGateway, controlFiles, type OpenClawControlOptions } from './openclaw-control';
import { assertNoTemplateTokens, principalAndGrants } from '../staff-workspace';
import { memorySearchConfig, validateMemoryEmbeddings } from '../memory-embeddings';
import { OPENCLAW_MAIN_SESSION, OPENCLAW_PEER_SESSION_PREFIX, OPENCLAW_NOTIFICATION_SCOPES, openClawWakeReference, openClawWakePurpose, openClawWakeTokenTemplate } from '../openclaw-notifications';
import { wakeGatewayLauncher } from './openclaw-wake-launcher';

const HARNESS = 'openclaw';

/** Matches this plugin's own README default (`nodeUrl: "https://jin.imajin.ai"`). */
const DEFAULT_KERNEL_BASE_URL = 'https://jin.imajin.ai';

export interface RenderOpenClawOptions {
  /** Tool-output compaction for this agent's bundle; omit to enable, false to opt out. */
  tokenjuice?: boolean;
  /** Explicit owner-box HTTPS ingress; credentials are read only at runtime. */
  controlUi?: OpenClawControlOptions;
  /**
   * Real kernel base URL for the imajin plugin's `openclaw.json` `nodeUrl`
   * (not a secret — safe to bake in literally, same treatment NanoClaw's
   * `.env.example` already gives `NANOCLAW_AGENT_DID`). Defaults to this
   * plugin's own documented example, `https://jin.imajin.ai`.
   */
  kernelBaseUrl?: string;
  /** Canonical protected resource, independent of the kernel/login origin. */
  mcpResourceUrl?: string;
  /**
   * Optional operator-supplied extra context files (RFC-31's
   * `memory/context/*.md` position). Keys are bare file names (e.g.
   * `'project-notes.md'`) written under `openclaw/memory/context/`; values
   * are the file content verbatim. Never derived from the envelope itself —
   * purely an operator-provided bundle, the same way the CLI's `--purpose`
   * flag is operator-provided prose. Omit for the position-stub-only
   * default (an empty `memory/context/` with just a README explaining what
   * goes there).
   */
  contextBundle?: Readonly<Record<string, string>>;
}

function userMd(envelope: ContextEnvelope): string {
  const busRouteList =
    envelope.busRoutes.map((r) => `- \`${r.eventType}\` — ${r.description}`).join('\n') || '- (none)';
  return `# USER.md — ${envelope.handle}

This agent serves \`${envelope.ownerDid}\` as its principal. Every delegated
action this agent takes is scoped by the grants below — nothing implicit,
nothing beyond what the principal has actually delegated (imajin-ai#1922
use-not-see).

## How the principal reaches this agent
${busRouteList}

${principalAndGrants(envelope.ownerDid, envelope.agentDid, envelope.delegationGrants)}
`;
}

function memoryReadmeMd(envelope: ContextEnvelope): string {
  return `# memory/ — ${envelope.handle}

Daily logs and context files this agent accumulates once it starts
operating. Nothing under this directory is seeded with real content by the
provisioner beyond the \`context/\` position stub below — this workspace's
curated long-term continuity is \`../MEMORY.md\`, the provisioner's own
rendered output.

- \`YYYY-MM-DD.md\` — daily logs, written by the running agent, not this provisioner.
- \`context/\` — supplementary context files; see \`context/README.md\`.
`;
}

function memoryContextReadmeMd(envelope: ContextEnvelope, hasBundleFiles: boolean): string {
  if (hasBundleFiles) {
    return `# memory/context/ — ${envelope.handle}

Supplementary context files supplied by the operator at provisioning time,
alongside this position stub. Additional files the agent itself writes
during operation land here too — nothing here is templated or placeholder
content once populated.
`;
  }
  return `# memory/context/ — position stub

Empty at first boot. This is where supplementary context files (operator-
supplied background, project notes, etc.) live once added — either by the
operator before first boot, or by the agent itself during operation.
imajin-ai#2186 renders this directory's position only; content is added
deliberately, never templated.
`;
}

/** DID-derived, handle-independent store name; always matches ^[A-Z][A-Z0-9_]*$. */
function keypairStoreName(envelope: ContextEnvelope): string {
  const identityHash = createHash('sha256').update(envelope.agentDid).digest('hex').toUpperCase();
  return `IMAJIN_AGENT_${identityHash}_KEYPAIR`;
}

/** Plugin map mode plus the non-secret legacy passthrough bootstrap fields. */
function openclawJson(envelope: ContextEnvelope, kernelBaseUrl: string, mcpResourceUrl: string, tokenjuice: boolean, publicOrigin?: string): string {
  const embeddings = envelope.config.memoryEmbeddings
    ? validateMemoryEmbeddings(envelope.config.memoryEmbeddings) : undefined;
  const wsNotifications = {
    injectScopes: [...OPENCLAW_NOTIFICATION_SCOPES],
    targetSession: OPENCLAW_MAIN_SESSION,
    sessionPerWake: false,
    hookToken: openClawWakeReference(envelope.agentDid),
  };
  const config = {
    ...(embeddings ? { memory: { search: memorySearchConfig(embeddings) } } : {}),
    // Declaration only: never enable a host transport without caller isolation.
    mcp: {
      servers: {
        imajin: {
          enabled: false,
          transport: 'streamable-http',
          url: mcpResourceUrl,
        },
      },
    },
    gateway: publicOrigin ? controlGateway(publicOrigin) : { bind: 'loopback' },
    hooks: {
      enabled: true,
      token: openClawWakeTokenTemplate(envelope.agentDid),
      allowedAgentIds: ['main'],
      allowRequestSessionKey: true,
      defaultSessionKey: OPENCLAW_MAIN_SESSION,
      allowedSessionKeyPrefixes: [OPENCLAW_MAIN_SESSION, OPENCLAW_PEER_SESSION_PREFIX],
    },
    plugins: {
      entries: {
        tokenjuice: { enabled: tokenjuice },
        imajin: {
          enabled: true,
          hooks: { allowConversationAccess: true },
          config: {
            ...(embeddings ? { memoryEmbeddings: { main: embeddings } } : {}),
            nodeUrl: kernelBaseUrl,
            gatewayAgent: 'main',
            wsNotifications,
            agents: {
              main: {
                wsNotifications,
                did: envelope.agentDid,
                actAs: envelope.ownerDid,
                keypair: { source: 'store', provider: 'default', id: keypairStoreName(envelope) },
              },
            },
            // deploy/agent-passthrough/install.mjs still consumes these fields.
            did: envelope.agentDid,
            actAs: envelope.ownerDid,
            keypairPath: `/path/to/.agent-${envelope.handle}.json`,
          },
        },
      },
    },
  };
  return JSON.stringify(config, null, 2) + '\n';
}

function setupMd(envelope: ContextEnvelope): string {
  return `# SETUP — Imajin plugin into an OpenClaw install

Generated for agent DID \`${envelope.agentDid}\` (handle \`${envelope.handle}\`).
Unlike NanoClaw, this is config-only — OpenClaw consumes \`AGENTS.md\`/\`SOUL.md\`/
\`MEMORY.md\`/\`USER.md\` and \`memory/\` natively, and the Imajin tool/channel
surface ships as a normal OpenClaw plugin, not a source-tree fork.

## 1. Install OpenClaw and the Imajin plugin

Install OpenClaw itself (see OpenClaw's own docs — not something this
renderer can script blind) and place the \`openclaw-imajin-plugin\` package
(a sibling repo, not published to npm — \`private: true\` in its own
\`package.json\`) where OpenClaw's own plugin loader discovers it. That
package declares \`"openclaw": {"extensions": ["./index.ts"]}\` in its
\`package.json\` — consult OpenClaw's own extension/plugin-loading docs for
exactly how that's resolved (workspace-local path vs. an installed
dependency) on the OpenClaw version you're running; this renderer only
emits the config half.

## 2. Place the rendered workspace files

\`\`\`
openclaw/AGENTS.md
openclaw/SOUL.md
openclaw/MEMORY.md
openclaw/USER.md
openclaw/memory/README.md
openclaw/memory/context/README.md
\`\`\`

into the OpenClaw workspace directory for this agent (per OpenClaw's own
workspace-location convention).

## 3. Merge the plugin config and seal the keypair

Copy \`openclaw/openclaw.json\`'s \`plugins.entries.imajin\` block into this
agent's own \`openclaw.json\` (merge, don't overwrite, if that file already
has other plugins configured). The plugin requires map mode:
\`gatewayAgent: "main"\` selects \`agents.main\`, whose \`did\` is
\`${envelope.agentDid}\` and whose \`actAs\` is the effective owner
\`${envelope.ownerDid}\` (personal or organization DID).

Before starting the gateway, seal the existing keypair JSON file minted for
this agent (containing did, publicKey and privateKey) into OpenClaw's default
sealed store. Run as the same OS user, with the same OpenClaw profile, as the
gateway. Keep the source file mode 0600; substitute its real path below:

\`\`\`bash
openclaw secrets store set ${keypairStoreName(envelope)} < /absolute/path/to/agent-keypair.json
\`\`\`

The value goes on stdin, never argv: do not paste key material into the
command, a shell variable, shell history, logs, or any rendered file.
\`agents.main.keypair\` is only a SecretRef
(\`source: "store"\`, \`provider: "default"\`); its store name must match
\`^[A-Z][A-Z0-9_]*$\`. If you change that name, update both the sealing command
and the SecretRef id.

### Notification wake token

Merge the generated top-level \`hooks\` block as well as the plugin block.
Core \`hooks.token\` is the env template string
\`${openClawWakeTokenTemplate(envelope.agentDid)}\`, not a SecretRef object:
OpenClaw 2026.12.1 rejects SecretRefs at that runtime-managed field.
The plugin's \`wsNotifications.hookToken\` remains a \`store\` / \`default\`
SecretRef naming \`${openClawWakeReference(envelope.agentDid).id}\`.
The generated launcher resolves that exact entry through OpenClaw's SDK and
supplies it only to the child gateway environment, so both consumers use the
same sealed value. No token is written to config, argv, logs or bundle files.
The target is the canonical main session \`agent:main:main\`; fixed-session
routing is deliberate. \`hooks.defaultSessionKey\` matches that target and the
allowed prefix; without it, core defaults to \`hook:<uuid>\`, which this narrow
prefix list does not allow and OpenClaw 2026.12.x refuses to start.
Connection requests and chat messages are allowlisted;
chat handling requires the corresponding plugin consumer.

Provisioning mints and seals the bearer inside the kernel vault, owned by
\`${envelope.ownerDid}\` and granted only to \`${envelope.agentDid}\`, with purpose
\`${openClawWakePurpose(envelope.agentDid)}\`. Never generate a replacement in
a shell or paste a value into config. For an existing provision, first POST
\`/auth/api/agents/provision/{id}/bundle\` as its effective owner (send
\`x-acting-as\` for an organization); this prepares the grant without replacing
the agent identity. GET the bundle again afterwards.

Before config validation or gateway launch, as the gateway OS user/profile run:

\`\`\`bash
openclaw imajin seal-wake --agent main
\`\`\`

Use the plugin version containing PR ima-jin/openclaw-imajin-plugin#216.
Its matching-env-template support must also be present; tracked by
[plugin #215](https://github.com/ima-jin/openclaw-imajin-plugin/issues/215).
The initial PR #216 version requires an invalid core SecretRef and cannot
seal this supported bundle. Do not work around that by changing token forms.
It authenticates using the selected agent's sealed keypair and existing
challenge-response session, seals only its purpose-bound grant through stdin,
then acknowledges used. No external bearer or shell-generated credential is
needed. The old external-bearer sealing helper is no longer emitted.
See the plugin's \`docs/wake-setup.md\` for grant refresh/retry instructions.
Do not enable shell tracing or HTTP debug logging.

### Passthrough compatibility fields (not plugin authentication)

Top-level \`did\`, \`actAs\` and \`keypairPath\` remain solely because
\`passthrough/install.mjs\` reads them and persists non-secret updater config
at \`/etc/imajin/agent-passthrough.json\`. \`passthrough/update.mjs\` still
signs with that existing private file; it cannot resolve the OpenClaw sealed
store. The plugin ignores these top-level identity fields and authenticates
only through \`agents.main.keypair\`.

If installing the passthrough, replace the top-level \`keypairPath\`
placeholder (\`/path/to/.agent-${envelope.handle}.json\`) with the real absolute
path to that same 0600 keypair file, and retain the file for updater signing.
Keep the top-level \`did\`/\`actAs\` equal to \`agents.main.did\`/\`actAs\`.
Do not remove the source file while the updater depends on it, and never
commit it. If not using the passthrough, the top-level compatibility fields
can be omitted; they do not replace sealing.

### MCP registration and caller authentication

Merge the generated top-level \`mcp.servers.imajin\` declaration too. It is
intentionally \`enabled: false\`: a declaration is not authenticated tool
readiness. It targets this bundle's kernel \`/mcp\` resource directly, not the
inference endpoint. No credential or static header is rendered.

The inference-only self-app grant cannot authenticate MCP. MCP requires
Imajin agent consent binding subject \`${envelope.agentDid}\` to its assigned
principal \`${envelope.ownerDid}\`, with only explicitly approved MCP scopes.
An \`x-acting-as\` header is not a replacement for that consent.

The org's Imajin MCP connector toggle is not an agent-authentication switch.
Agent OAuth consent projects native MCP grants under the agent DID; native
tool handlers check those grants as well as token scopes. The org's toggle
does not substitute for either gate. A human owner/admin approves the agent's
assigned identity and scopes through Imajin, not by loading an MCP secret.
Org-mode native connector management has a separate context gap tracked in
ima-jin/imajin-ai#3605; do not use a personal toggle as an org repair.

Plugin status probes and the host's actual tool transport are separate.
The current plugin cannot bind the host MCP transport to a trusted calling
agent; the remaining work is tracked in ima-jin/openclaw-imajin-plugin#221.
Keep the declaration disabled until that caller binding is supported and
verified, or a separately verified isolated one-agent OAuth profile is used.
Follow \`docs/ops/openclaw-mcp.md\` for Imajin consent and per-agent credential
custody. Never paste a bearer into config, borrow an org/human identity, widen
the automatic self grant, or use host-static mode. A successful
\`imajin_status\` probe alone is not proof that actual MCP tools work.

## 4. Model provider (left to the operator)

This renderer does not configure a model provider — OpenClaw's own
\`agents.defaults\`/model-provider config is the operator's choice, entirely
separate from the Imajin plugin's \`nodeUrl\`/\`agents.main\` identity map. See
\`openclaw-imajin-plugin\`'s README "Kernel brains as OpenClaw models" section
if you want to route OpenClaw's own model calls through the kernel's
inference passthrough — that is an independent, optional step.

### Tool-output compaction (Tokenjuice)

Also merge the generated \`plugins.entries.tokenjuice\` entry. Tokenjuice is
enabled by default for newly rendered bundles; a caller can opt out for an
agent with \`renderOpenClaw(envelope, { tokenjuice: false })\`, which emits
\`plugins.entries.tokenjuice.enabled: false\`. Install \`@openclaw/tokenjuice\`
through OpenClaw's plugin installer if it is not already available.
It shortens noisy \`exec\`/\`bash\` results, not commands or exact file reads.
Rendering does not apply configuration or restart an existing agent; existing
agents change only on their next deliberate bundle apply.
See [OpenClaw Tokenjuice](https://docs.openclaw.ai/tools/tokenjuice).

${envelope.config.memoryEmbeddings ? `### Semantic memory through the agent's inference channel

Also merge the generated top-level \`memory.search\` block and the plugin's
\`memoryEmbeddings.main\` choice. The explicit embedding model is
\`${envelope.config.memoryEmbeddings.model}\` on the existing
\`${envelope.config.memoryEmbeddings.connector}\` connector; no chat model or
alternate vendor is selected. The local endpoint is
\`http://127.0.0.1:8787/openai/v1/embeddings\`.

Install the Imajin plugin with its declared \`imajin-memory\` embedding-provider
and OpenClaw tool-result middleware capabilities approved, and keep it enabled.
The \`apiKey: "imajin-local-proxy"\` value is a public host-compatibility marker,
not a credential. The adapter replaces the transport headers with this agent's
fresh \`infer:completions\` app JWT; never add a provider key or bearer to config
or the box environment. A missing/unreachable embeddings route produces
\`mode: "keyword-only"\` with a clear workspace-only warning, not a tool error.
The degraded corpus excludes transcripts, wiki and extra paths.

` : ''}## 5. Start and validate

\`\`\`bash
node gateway-with-wake.mjs /absolute/path/to/openclaw.mjs validate
node gateway-with-wake.mjs /absolute/path/to/openclaw.mjs run
\`\`\`

Use the installed OpenClaw package's absolute CLI entrypoint, not a shell shim.
Run from the staged \`openclaw/\` directory under the gateway OS user and same
profile/state-directory environment used when sealing. Set \`OPENCLAW_CONFIG_PATH\`
to the merged config's absolute path if it is not this profile's default.
For a managed service, set its foreground ExecStart to the second command,
with absolute paths to Node and this launcher; restart that service through
its supervisor. A plain \`openclaw gateway restart\` does not transfer the
launcher's environment to an already installed service. Stop the old service
before a foreground run; never run two gateways against the same profile.
After sealing, confirm the gateway actually starts and remains running through
this launcher before trusting notification wake. \`config validate\` alone is
not sufficient: it can pass a hooks block that core refuses at startup.
Once startup succeeds, send a DM to this agent and confirm it wakes in
\`agent:main:main\`; validation alone is not proof of a working wake.
The launcher refuses missing/empty store values and never falls back to an
ambient token. Keep its environment away from unrelated plugin subprocesses;
core withholds the whole-template name from its own host exec children.
See [OpenClaw hooks](https://docs.openclaw.ai/gateway/config-hooks) and
[secret resolution SDK](https://docs.openclaw.ai/gateway/secrets).
See
\`docs/agents/openclaw-first-boot.md\` for the full checklist and what could
and could not be verified in this sandbox.
`;
}

/** Render a `ContextEnvelope` onto OpenClaw's real workspace + plugin-config shape. */
export function renderOpenClaw(envelope: ContextEnvelope, opts: RenderOpenClawOptions = {}): RenderedTree {
  const kernelBaseUrl = opts.kernelBaseUrl ?? DEFAULT_KERNEL_BASE_URL;
  const contextBundle = opts.contextBundle ?? {};
  const hasBundleFiles = Object.keys(contextBundle).length > 0;
  const workspace: Record<string, string> = {
    'USER.md': userMd(envelope),
    'memory/README.md': memoryReadmeMd(envelope),
    'memory/context/README.md': memoryContextReadmeMd(envelope, hasBundleFiles),
    ...envelope.workspace,
  };
  const workspaceNames = new Set([
    'AGENTS.md', 'SOUL.md', 'MEMORY.md', 'USER.md', 'memory/README.md', 'memory/context/README.md',
    ...Object.keys(workspace),
  ]);

  const files: RenderedFile[] = [
    ...Object.entries(envelope.workspace)
      .filter(([name]) => ['SOUL.md', 'AGENTS.md', 'MEMORY.md'].includes(name))
      .map(([name, content]) => ({ relativePath: `envelope/${name}`, content })),
    ...Array.from(workspaceNames).filter(name => workspace[name] !== undefined)
      .map(name => ({ relativePath: `openclaw/${name}`, content: workspace[name] })),
    { relativePath: 'openclaw/openclaw.json', content: openclawJson(envelope, kernelBaseUrl, opts.mcpResourceUrl ?? 'https://mcp.imajin.ai/mcp', opts.tokenjuice ?? true, opts.controlUi?.publicOrigin) },
    { relativePath: 'openclaw/gateway-with-wake.mjs', content: wakeGatewayLauncher(openClawWakeReference(envelope.agentDid)) },
    { relativePath: 'openclaw/SETUP.md', content: setupMd(envelope) + (opts.controlUi ? `
## Owner-box HTTPS Control UI

This bundle also includes \`control-proxy.json\` and \`Caddyfile\`. Merge the
\`gateway\` block from \`openclaw.json\`, not only its plugin config. Keep
18789 and 18790 loopback-only; public TLS ingress must target the auth proxy
on 18790, never the gateway. Install the built \`claw-control-proxy\`
executable and supervise it with the rendered proxy config under the same
unprivileged account that owns the existing 0600 agent keypair file.

Register this agent app's exact \`/_imajin/callback\` on the configured HTTPS
origin and allow \`identity:read\`. Consent is not Control UI permission:
the kernel checks the recorded owner and live \`runtime:operate\` grants.
Normal browser device pairing still requires a deliberate operator approval.
See \`deploy/openclaw/README.md\` for registration, personal/org login, grant
revocation, TLS, firewall and first-pairing checks before enabling ingress.
` : '') },
  ];
  if (opts.controlUi) files.push(...controlFiles(envelope, kernelBaseUrl, opts.controlUi));

  for (const [name, content] of Object.entries(contextBundle)) {
    files.push({ relativePath: `openclaw/memory/context/${name}`, content });
  }

  const manualSteps = [
    ...(opts.controlUi ? ['Install the owner-box Imajin auth proxy and Caddy ingress; merge the rendered gateway block and complete app registration, firewall and device-pairing checks (openclaw/SETUP.md Owner-box HTTPS Control UI; deploy/openclaw/README.md).'] : []),
    'Install OpenClaw and place the openclaw-imajin-plugin package where its plugin loader discovers it (openclaw/SETUP.md step 1) — a sibling, unpublished (private) package, not something this renderer can install blind.',
    `Seal the keypair JSON for ${envelope.agentDid} via stdin with openclaw secrets store set ${keypairStoreName(envelope)} (openclaw/SETUP.md step 3); never put key material in argv or rendered files.`,
    'Run openclaw imajin seal-wake --agent main as the gateway OS user/profile, then validate and supervise the gateway through gateway-with-wake.mjs so hooks.token and the plugin resolve the same sealed entry; confirm the gateway actually starts and a DM wakes the agent, not only config validate (openclaw/SETUP.md steps 3 and 5).',
    "For the passthrough installer/updater only, replace the top-level keypairPath placeholder with the existing 0600 keypair file's real absolute path and retain that file for updater signing (openclaw/SETUP.md step 3).",
    "Merge mcp.servers.imajin but keep enabled=false until caller-bound MCP authentication and Imajin agent consent are verified; plugin host-transport follow-up: ima-jin/openclaw-imajin-plugin#221 (openclaw/SETUP.md MCP registration and caller authentication).",
    "Model provider is left to the operator — this renderer does not configure OpenClaw's own model/provider settings (openclaw/SETUP.md step 4).",
    envelope.config.model.via === 'direct'
      ? `Brain deviation: ${envelope.config.model.deviation ?? "brain.via: 'direct'"} — set the corresponding provider key on OpenClaw's own model config, not this plugin.`
      : "OpenClaw's own model provider is independent of this envelope's brain.via/model fields (unlike NanoClaw's ANTHROPIC_BASE_URL passthrough) — see openclaw/SETUP.md step 4.",
  ];

  for (const file of files) assertNoTemplateTokens(file.content);
  return { harness: HARNESS, files, manualSteps };
}
