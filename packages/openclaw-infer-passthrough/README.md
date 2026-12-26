# @imajin/openclaw-infer-passthrough
**Default: per-calling-agent authentication.** Every call must supply
the agent's own `app+jwt` and its configured `x-acting-as` selector. Missing,
invalid or shared-marker credentials return 401; there is no gateway-principal
mint, re-mint, catalog cache or direct-key fallback for agent calls.
The kernel alone verifies authority and resolves connector policy.
See the canonical [headers, JWT and error contract](../../deploy/infer-passthrough/README.md#calling-agent-contract).

That opening selector contract describes inference; GitHub obtains its agent
credential privately from the plugin, using the distinct contract below.

## Purpose and protocol

This local proxy forwards OpenAI-compatible completions/embeddings/model discovery,
Anthropic Messages/count-tokens, MCP JSON-RPC and kernel-authorized GitHub smart HTTP, REST and GraphQL to the kernel. The
[inference spec](https://jin.imajin.ai/infer/api/spec),
[MCP runbook](../../docs/ops/openclaw-mcp.md) and
[deployment contract](../../deploy/infer-passthrough/README.md) own the full
wire and operational details. This README is not a route inventory or proof of
a live gateway rollout.

A provider path prefix selects a protocol destination, not a principal or grant.
The calling agent remains the signer; selectors never authorize another identity's
key. Use the caller's usable catalog, not a copied provider/model list. The kernel
owns connector resolution, scope, assignment, revocation and billing decisions.

## Agent mode

`INFER_PROXY_AUTH_MODE` defaults to `agent`. The runtime integration supplies
and refreshes each calling agent's own credential. The proxy performs shape and
expiry checks; the kernel verifies cryptography, audience, scopes and authority.

Authorization Bearer takes precedence. Anthropic/MCP-compatible x-api-key input
is accepted only where the handler permits it and Authorization is absent.
A present malformed Authorization header cannot fall back to x-api-key.
`x-acting-as`, when present, must be a DID and is forwarded as a selector; it is
not inferred from a route principal or shared gateway config.

A kernel 401 is returned as `invalid_agent_credential`, telling the runtime to
refresh that agent's own JWT. There is no proxy-side remint/retry under a host
identity. Other upstream responses retain the kernel's status/body. No agent
request can switch to a direct provider key on timeout, 5xx, denial or revocation.
MCP session/protocol headers and Anthropic protocol headers follow their own
forwarding contract. OpenAI-shaped parameter normalization does not confer auth.

Keep each credential server-side and short-lived. A shared `unused-placeholder`
or static OpenClaw bearer is not a valid agent credential. A harness that can
only configure static headers needs a compatible per-agent credential adapter;
pointing its base URL at this proxy alone is insufficient.

### Memory embeddings

Agent mode accepts OpenAI-compatible `POST /v1/embeddings` (also under a
provider prefix such as `/openai/v1/embeddings`) and forwards it to the kernel's
`/infer/v1/embeddings`. It preserves the caller JWT, verified-kernel selectors,
correlation headers, vectors and usage. No host-static embeddings lane or direct
provider fallback is available. The model is explicit and must resolve through
the caller's existing connector; a chat-default substitution returns 404.
The kernel applies that connector's existing spend cap and records input tokens
through the same `inference-passthrough` model ledger as chat.

For semantic memory, supply the explicit existing connector and embedding model
in `memoryEmbeddings` when creating an OpenClaw provision; see the
[auth API specification](https://jin.imajin.ai/auth/api/spec). The bundle and
provision runner retain that choice and render top-level `memory.search` with
provider `imajin-memory`, plus the same per-agent choice in the enabled Imajin
plugin. No vendor or model is inferred for records without a memory choice.

Install the plugin with its embedding-provider and OpenClaw tool-result middleware
capabilities approved. The rendered `apiKey: "imajin-local-proxy"` is only the
public host-compatibility marker. It never authenticates a proxy request: the
plugin's embedding adapter constructs fresh per-agent JWT headers at runtime.
No provider key, bearer, Authorization header or JWT SecretRef belongs in the
bundle or environment.

The plugin's `memory_search` middleware handles unavailable embeddings, including
404 and unreachable routes, with `mode: "keyword-only"` and a clear warning.
Fallback reads only the calling agent's workspace memory files; it does not use
another identity or vendor, transcripts, wiki, extra paths or symlinks.
Successful semantic results are unchanged. Tool/policy errors and disabled search
are not bypassed. `fallback: "none"` forbids vendor substitution; the middleware,
not OpenClaw's remote-provider fallback, provides this degraded keyword recall.

### GitHub access

The passthrough is a **messenger, never a principal**. For every GitHub API or
smart-HTTP request it obtains the configured agent's current token from the
plugin's existing `AgentGithubAuth` cache, then attaches it only to the
kernel-bound Authorization header. Incoming credentials are ignored. No wrapper,
exec parameter, environment injection, persistent token or proxy-side mint/cache
is involved; any legacy `hosts.yml` `oauth_token: default` is an inert gh startup
sentinel, never authority.

The private plugin channel, direct 8787 GitHub ingress and `127.0.0.2:443` TLS
bridge use Linux kernel socket-UID evidence. Other local users are refused.
The messenger verifies the plugin UID before sending a request and before
accepting any response, including unsolicited replies. Missing/unreadable peer
evidence or a missing, expired or refused plugin token fails closed with a
value-free error: no unauthenticated forwarding, alternate credential or retry.
The dedicated passthrough/TLS service UID is trusted transport, not a principal.

Use the [GitHub runbook](../../docs/agents/github-git-read-proxy.md) for the
non-secret plugin selection, root-owned channel configuration, OS-user boundary,
stock gh 2.107.0 `api_host` and git `insteadOf` routing. gh/git receive no JWT.
The plugin's explicit grant-bound token cannot silently select an org fallback.
Do not copy inference's `x-acting-as` into this lane; owner/grant selectors only
narrow kernel-verified authority.

Trusted box setup writes the non-secret channel file from actual agent/service
UIDs and installs `/usr/share/imajin/docs/github-git-read-proxy.md`, readable
without GitHub access. Identical reruns preserve it; changes require explicit
`--replace`. Setup creates no authority and does not configure/restart the plugin
or inference. Follow its remaining grant, self-consent and plugin steps.

Only the kernel holds the actual GitHub credential and enforces live consent
and grants. It is the system of record: signed requested and HTTP-outcome pairs
name the agent, delegator, grant, repo, operation and request ID for API/git reads
and writes. Local logs contain request ID/outcome only. HTTP success is not proof
of full transfer consumption or per-ref success; audit failure never retries a
write. Host-static mode does not serve this transport and there is no direct
GitHub fallback. Live host proof belongs to the operator after merge.

## Personal and organization authority

A personal agent uses its human principal's authorized keys only when live
delegation makes that human an eligible speaker; its own key is a separate lane,
never an unrelated registrant's key. An org bot is an
agent assigned to the org DID, signing as itself with `sub = azp = agentDid`;
its configured org goes in `x-acting-as`, not the JWT subject. The kernel rechecks
assignment and allowed services on each call and records the bot as actor while
billing the credential owner. Verified recent speaker references permit the
kernel's strict speaker personal → agent own → speaker org grant → authorized org
order; speakerless turns use agent own → authorized org. Invalid references
continue without a speaker, and recorded attribution never itself grants key access.

An assigned org bot does not need a human per-member grant. Human members do.
Membership alone grants no access to an org-held provider key. Removing or
disabling that connection refuses the next call with `connection_not_loaded`;
it must never fall back to a personal, registrant, app or direct credential.
Per-session conversation switching does not create principal authority.

Org-held keys are write-only and stay in the kernel. No provider key, inference
grant id or service credential belongs in OpenClaw config, a prompt, smoke output
or a committed file. The GitHub plugin channel's explicit non-secret grant
selection is not a credential or authority. Use the kernel's existing connector
controls, preserving the selected acting identity and actual agent signer separately.

## Configuration

Common non-secret controls:

- `KERNEL_BASE_URL`: required kernel origin, using its protected public front door
  from another host rather than bypassing TLS/routing through a raw listener port.
- `INFER_PROXY_HOST`: defaults to `127.0.0.1`; keep the host listener private.
- `INFER_PROXY_PORT`: defaults to 8787.
- `KERNEL_TIMEOUT_MS`: defaults to 20000 for the upstream deadline.
- `MCP_PUBLIC_URL`: defaults to `https://mcp.imajin.ai`; resource audience must
  agree with the kernel's own MCP issuer configuration.
- `INFER_PROXY_ROUTES_CONFIG`: optional non-secret route configuration. It never
  grants agent authority. Do not carry grant/attestation ids as routing config.
- `INFER_PROXY_GITHUB_CHANNEL_CONFIG`: optional non-secret channel file override;
  the default is `/etc/imajin/github-box/channel.json`. Never put a token in it.

For a Local-placement OpenClaw provision bundle, use the
[first-boot installer and timer updater](../../docs/agents/openclaw-first-boot.md).
It installs a standalone bundled artifact selected from successful production
deployment evidence; the agent host needs Node 22+ and systemd, not git, pnpm or
a monorepo build. Stage the installer, updater, metadata and all ancestors in a
verified root-owned, non-symlink path with no non-root write access, even for
dry-run; do not bypass source refusals. The updater uses the existing 0600
keypair file in place and keeps JWTs in memory; OpenClaw's plugin separately
uses a sealed map-mode identity and cannot replace that updater file.
Minting uses the agent DID as both app and principal. Release authorization
matches its exact live self-authorization's delegator to the non-revoked
provision's personal/org serving owner, with no owner/header fallback.
Failures expose allowlisted reason codes, not arbitrary response bodies,
exceptions or journal text. The runtime holds no key or persistent credential;
the GitHub messenger carries only the plugin's request-local token. Candidate and
live agent-mode health checks gate promotion, with rollback on failure. This is
separate from the operator-box runner updater below; never install both timers
on one host. Bundles declare the canonical MCP resource disabled and credential-free;
runtime trusted caller binding remains blocked. Keep it disabled until verified,
or use a separately verified isolated one-agent OAuth profile as described by the
[MCP runbook](../../docs/ops/openclaw-mcp.md). An org toggle, inference token or
successful status probe is not actual tool authentication; never borrow shared
JWT headers or host-static mode.

For the source-checkout operator runner, run through `node --import tsx packages/openclaw-infer-passthrough/src/server.ts`
under the existing process supervisor. Do not run the tsx CLI as a signal-relaying
wrapper. Use the deployment-owned systemd unit/updater rather than copying a
second unit definition from a README. Never print a secret-bearing EnvironmentFile.

The launch shape uses in-process tsx because the tsx CLI relays process-group signals twice under contention.
For an existing pm2 definition, the relevant non-secret fields are
`script: 'packages/openclaw-infer-passthrough/src/server.ts'`,
`interpreter: 'node'` and `node_args: '--import tsx'`. The tracked systemd unit uses
`ExecStart=/usr/bin/env node --import tsx packages/openclaw-infer-passthrough/src/server.ts`.
Keep its protected EnvironmentFile separate from the unit and gateway config.

## Explicit host-static mode: non-agent instances only

`INFER_PROXY_AUTH_MODE=host-static` is a separate compatibility deployment for
non-agent host traffic. Never point agent traffic at it or use it to bypass a
failed agent credential integration.

This mode requires `OPENCLAW_APP_DID`, protected `OPENCLAW_APP_PRIVATE_KEY` and
`INFER_PROXY_PRINCIPAL_DID`, unless the optional route config supplies principals.
It mints principal-based app tokens against live consent, caches short-lived
tokens/catalogs and can retry once after a 401. The signed challenge binds
`appDid`, `principalDid`, nonce and timestamp, never a stored grant id. MCP uses
its resource audience and actual permitted tool scopes, not inference authority.

Optional `modelPrefixes`, `directBaseUrl` and `directApiKeyEnvVar` entries permit
route overrides and explicit break-glass. The JSON contains only env-variable
names, never keys. Direct fallback is restricted to kernel 5xx/timeouts, never
4xx; it bypasses kernel metering and is not an authorized agent lane. MCP and
model discovery have no direct-provider fallback. `DIRECT_TIMEOUT_MS` defaults
to 20000. Re-granting uses fresh live consent rather than a config-file grant id.

Health meaning is mode-specific: agent mode does not mint a gateway-principal
token; host-static health checks its configured mint path. Liveness/health alone
proves neither a model completion nor an org billing relationship. Inspect the
mode and contract in the deployment guide before promoting a candidate.

## Host-static routing, errors and metering

These details apply only to an explicitly isolated non-agent host-static instance.
No routes file is needed for normal operation of that host-static instance.
For an authorized one-time conversion from grant-pinned host-static config:
Remove **every** `INFER_PROXY_ROUTES_CONFIG` assignment from the effective unit,
drop-ins and environment source, not just the shell. Set **`INFER_PROXY_PRINCIPAL_DID`**
to the intended principal, retaining the protected app identity and kernel origin.
Optional override/direct-fallback config remains a deliberate separate choice;
never point agent traffic here. These are operator instructions, not changes applied by this PR.
In the normal deployment window, run `systemctl daemon-reload` and restart the
owned unit to load its new code/config, then verify health, catalog and a small
metered call. That rollout restart is **not** needed for any subsequent re-grant
or added connector. Do not treat this host-static procedure as an agent migration.

Its default generic OpenAI-compatible, Anthropic and MCP entries use the configured
principal, without a routes file or direct fallback. Catalog routing caches by
principal for sixty seconds and refreshes once on a model miss, even inside that
TTL. `picked: false` does not exclude a servable row. Provider/model ids, including
slashes, remain intact. A failed refresh returns an auth/upstream error, never a
stale catalog or a misleading unknown-model answer.

Explicit route prefixes use their own principal. Prefix overrides may select a
route, but no catalog row borrows another principal's direct key. An optional
inference `actingAs` selector keeps the member as principal; live org authority
and the member grant are checked before unsealing. Such org-selected calls never
fall back to personal/app/direct credentials, even on an outage. Org-held cards
supply keys rather than a picked model; send the requested model on each call.
Legacy `attestationId` config entries are ignored with one value-free startup
warning, not used to grant authority.

A mint refusal is 401; a revoked/no-live grant is 403 with the Grants repair path.
A missing model is 422; a model absent after catalog refresh is 404 naming the
connector control. Kernel 4xx, including 402 spend-cap refusal, is forwarded, not
retried through direct keys. Unavailable/timed-out kernel calls without an allowed
fallback produce 502; genuinely unexpected errors remain 500. Host-static MCP
checks the configured app-DID hint, requests the granted MCP scope set and rejects
an empty surface intersection with 403. Per-tool checks remain in the kernel.

OpenAI-shaped normalization maps `max_tokens` to `max_completion_tokens` only
when the latter is absent, and drops `reasoning_effort` with tools for matching
OpenAI model ids. Other provider bodies are not rewritten by that translation.
Anthropic version/beta headers and MCP session/protocol headers are forwarded
under their respective protocol contract. Model discovery and MCP never have a
direct-provider fallback.

Health reports `kernelOk`, `fallbackCount`, `fallbackRate`, `lastFallbackAt`,
`passthroughOk`, `passthroughErrorCount` and `lastPassthroughError`. A returned 5xx
marks passthrough unhealthy; a subsequent success clears it. A 4xx neither trips
nor clears it. A host-static mint failure is unhealthy even if a direct key works.
Direct fallback traffic is not kernel-metered, so a healthy host alone cannot
prove the inference or accounting path. Agent mode keeps its no-mint contract.

Kernel inference metering records principal, agent, provider/model and token
counts. `X-Imajin-Session`/`X-Imajin-Turn` correlation headers, with supported
legacy aliases, identify the session/turn; `X-Imajin-Run` carries a run id into
usage metadata. Upstream request ids provide external correlation. Anthropic
cache-read/cache-creation tokens remain metadata; count-tokens requests are not
metered as billed model completions. Verify through the authorized connector
spend or usage-audit contract, not by logging prompts, responses or keys.
The Anthropic org-bot smoke's agent token uses `sub = azp = agentDid`, audience
`imajin:apps`, scope `infer:completions`; its independent audit token reads evidence
only. A mismatched org-subject token is refused, never repaired by a self-grant.

## Operator verification

`node scripts/artifact-org-bot-smoke.mjs --dry-run` needs no credentials, network
or billing and proves no live integration. The live Anthropic smoke takes a
protected JSON input stream from the operator's credential loader: agent/org
DIDs, selected model, agent JWT and an independently authorized read-only usage
audit token. Never put that input on a command line or in source/logs.

The smoke checks the usable kind-A route, makes one completion through the local
proxy and requires correlated usage with the expected billed org. Its output is
limited to status, billedOrg and usageIds, not prompts, responses or credentials.
It has no Warp implementation or placeholder; do not present an Anthropic result as proof
of another provider or a compatible external plugin deployment.

For a promotion, verify the exact release SHA has successful production deployment
evidence and the candidate passes the deployment-owned mode-aware health checks.
Then prove a small metered call and a connection-off refusal with no fallback.
The updater can roll back a failed promotion; source tests do not prove a host
installation. NanoClaw's checked-in example still needs credential integration:
see [its readiness guide](../../docs/agents/nanoclaw-first-boot.md).
