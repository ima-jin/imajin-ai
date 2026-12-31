# OpenClaw first boot

## Workspace and identity

This guide covers Local provisioning with a separate key download. Business
owner boxes use the [claim and pinned-template installer](../../deploy/owner-box/README.md)
instead: their key is delivered only to the bound box and templates receive an
opaque SecretRef. Do not export that instance key to satisfy this guide's
file-based updater or the separate Control UI proxy.

Provision in `/auth/agents` with harness **OpenClaw** and placement
**Local (download bundle)**, then extract the downloaded file tree.
The blocking key dialog requires **Download Keypair JSON**, then the saved-file
acknowledgment, before **Finish provisioning** closes the wizard. Escape and
outside clicks cannot dismiss it. Save the separate `.agent-<handle>.json` file
in mode-0600 storage; download the keyless bundle from the provision card afterward.
Reloading still loses the response-only key; provision reads and idempotent
retries cannot recover it. An acknowledgment does not prove safe file storage.
The owner and defaults use the verified personal or organization acting identity.
Install OpenClaw and the Imajin plugin using their supported installation paths.
Merge the generated `plugins.entries.tokenjuice` entry as well: new bundles
enable Tokenjuice tool-output compaction by default. Install
`@openclaw/tokenjuice` through OpenClaw's plugin installer if absent. Renderer
callers can explicitly emit off with `renderOpenClaw(envelope, { tokenjuice: false })`;
there is no persisted provisioning toggle. Rendering alone neither applies
config nor restarts an existing agent; use the deliberate bundle-apply procedure.
For pinned staff provisions, use the [workspace manifest and apply contract](../../deploy/openclaw/README.md#staff-workspace-pinned-artifact-owned-templates)
to install the complete listed instruction/skill tree and verify its source
receipt. Re-apply refreshes template-owned files, preserves staff-owned
continuity and never replaces runtime config/keys; only a missing manifest
uses legacy eight-file behavior. For generic bundles, place the supplied
workspace files in this agent's workspace. Merge its plugin block into the
actual gateway config instead of replacing unrelated plugin settings.
The generated `SETUP.md` covers the workspace and identity steps.

An explicit provision `memoryEmbeddings` choice enables semantic memory with
the compatible plugin's approved embedding-provider and tool-result middleware
capabilities. It uses the local passthrough and the existing connector budget;
the rendered `imajin-local-proxy` marker is public, not a provider credential.
Unavailable embeddings produce workspace-only `keyword-only` results and a
narrower-corpus warning through plugin middleware. No choice is inferred for
older provisions. Follow the [provisioner guide](envelope-provisioner.md#staff-workspaces-and-semantic-memory)
and generated SETUP, rather than adding a key or switching provider to bypass
a refused request.

The plugin requires map mode: `gatewayAgent: "main"` selects `agents.main`.
That entry contains the agent `did`, the verified personal or organization owner
in `actAs`, and a keypair SecretRef with `source: "store"`, `provider: "default"`
and a deterministic DID-derived store id. Use the exact id from the generated
config/SETUP; it is independent of the handle. As the gateway's OS user and
OpenClaw profile, seal the existing keypair JSON through stdin with
`openclaw secrets store set NAME < /absolute/path/to/agent-keypair.json`,
replacing NAME with that id. Never put key material in argv, rendered files or
logs. Legacy top-level identity fields alone cannot authenticate the plugin.

## Notification wakes

Keep both rendered `plugins.entries.imajin.config.wsNotifications` and
`agents.main.wsNotifications`: map mode does not inherit the top-level block.
They select `connection:request-received` and `chat:message`, target
`agent:main:main`, and set `sessionPerWake: false`. Merge the rendered top-level
Gateway `hooks` block too; it permits only main-agent hooks. Keep
`hooks.defaultSessionKey: "agent:main:main"` equal to both notification targets.
`allowedSessionKeyPrefixes` must contain exactly `agent:main:main` and
`agent:main:imajin-peer:` so controller-routed peer DMs can use isolated sessions.
Missing, narrowed, duplicate, wrong-agent or broader lists fail verification;
stale main-only pinned bundles are refused before apply. Omitting the default makes core
choose `hook:<uuid>`, which the narrow policy rejects at gateway startup; do not
widen the prefix policy to bypass this. Plugin hook tokens remain `store` / `default` SecretRefs.
Core `hooks.token` is instead the whole `${NAME}` string, with NAME equal to
that exact DID-derived store ID: OpenClaw 2026.12.1 rejects SecretRef objects
at this field. The generated `gateway-with-wake.mjs` resolves the same entry
through OpenClaw's SDK into only its child process environment. Do not generate
a bearer in a shell, export one manually or put one in config.

For an existing provision, use the owner-only bundle-preparation operation in
the [auth spec](https://jin.imajin.ai/auth/api/spec), in its verified personal
or acting-org context, before downloading a fresh bundle. It seals/reuses the
owner's agent-only vault grant, not a new identity or private-key download.
Revoked/unavailable grants, orphan fields and unsupported Tier 1 custody refuse;
they require explicit custody repair, not automatic replacement.

As the gateway OS user and OpenClaw profile, first run
`openclaw imajin seal-wake --agent main`. This plugin command uses the selected
agent's sealed keypair and challenge-response session, fetches its purpose-bound
grant over HTTPS, seals through stdin and acknowledges used. No external bearer,
owner token, acting selector or shell-generated credential is needed.
The obsolete external-bearer helper is no longer emitted. See the plugin's
[`docs/wake-setup.md`](https://github.com/ima-jin/openclaw-imajin-plugin/blob/main/docs/wake-setup.md).
The plugin must include PR #216 **and** matching-env-template support tracked in
[plugin #215](https://github.com/ima-jin/openclaw-imajin-plugin/issues/215);
the original PR #216 rejects this schema-valid bundle, so first boot is blocked
until that correction lands. Never replace the template with a literal or object.

After sealing, from the bundle's `openclaw/` directory run
`node gateway-with-wake.mjs /absolute/path/to/openclaw.mjs validate`.
Then configure the gateway supervisor's foreground command as
`node /absolute/path/to/gateway-with-wake.mjs /absolute/path/to/openclaw.mjs run`
and restart through that supervisor. Use the installed package's actual absolute
CLI entrypoint, not a shell shim, and an absolute Node executable in a service.
Retain the gateway profile/state-directory environment; set `OPENCLAW_CONFIG_PATH`
to the merged config's absolute path if needed. A plain `openclaw gateway restart`
cannot transfer the wrapper's environment to an already installed service.
Never run a second gateway on the same profile. Missing/empty sealed values
fail before launch; ambient token values are not a fallback. Core withholds this
whole-template variable from its host exec children, not all plugin subprocesses.
Confirm that the supervised gateway actually starts and stays running through
the launcher: config validation can pass a block that core refuses at startup.
Then verify a default notification wake in `agent:main:main` and, with a compatible
plugin, a controller-routed peer DM in `agent:main:imajin-peer:<peer>`, subject to
the compatible chat consumer below. The prefix list is admission configuration,
not controller authority or proof of routing. Verify a real eligible connection-request notification
reaches the agent socket, durable injection and admitted Gateway turn.
Provision verification establishes configuration, not live delivery.
The chat-message scope is forward-compatible configuration; its consumer
remains separate [plugin work](https://github.com/ima-jin/openclaw-imajin-plugin/issues/212).
Workspace-only apply does not change runtime config or install these hooks.

## Local passthrough and updater

A Local-placement OpenClaw provision bundle contains `passthrough/install.mjs`,
`update.mjs` and `release.json`. The release pin is the exact SHA and SHA-256
digest selected from the existing successful GitHub **production deployment**
record. An artifact's presence alone never approves it. Production builds the
standalone compressed JavaScript artifact off-box with its dependencies bundled
and `@imajin/auth` built; the agent VM needs Node 22+ and systemd, not git, pnpm,
Turbo, a GitHub runner/token, vault import or kernel environment secrets.

Keep the plugin map and top-level compatibility `did`/`actAs` aligned.
Set top-level `keypairPath` to this agent's existing absolute 0600 keypair path.
These top-level fields are read only by the passthrough installer/updater,
which cannot resolve the OpenClaw sealed store. Retain the file while the
updater depends on it; sealing the plugin identity does not replace that file.
Never copy a keypair or
`/etc/imajin/infer-passthrough.env` from another box.

Before running either dry-run or install, have an operator verify and stage
`passthrough/`, its `install.mjs`, `update.mjs`, `release.json` and **all parent
directories** in a trusted root-owned location, with no symlinks or non-root
write access. An agent-writable home or temporary directory is not trusted.
The installer refuses before reading release metadata or mutating the host;
do not bypass the check or silently repair an unverified source.

From that trusted bundle directory:

```bash
node passthrough/install.mjs --dry-run /absolute/path/to/openclaw.json
sudo node passthrough/install.mjs /absolute/path/to/openclaw.json
curl --fail http://127.0.0.1:8787/healthz
curl --fail http://127.0.0.1:8787/health
```

The installer creates an unprivileged `imajin-infer` runtime user, a root-owned
non-secret updater config and a 15-minute systemd timer. Managed directories are
root:root 0755 and installed updater/config/systemd files root:root 0644.
It uses the agent's existing keypair **in place** to mint with
`appDid = principalDid = agentDid`, signing `agentDid:agentDid:nonce:timestamp`.
Release authorization checks the exact live self-issued `app.authorized` source
and matches its recorded delegator to the provision's serving owner, whether
personal or org. It never substitutes the human controller or an owner header.
Only the updater reads that file. Inference credentials are supplied by the
calling agent; GitHub separately obtains a request-local plugin token through
the private channel below. The passthrough never mints or persists that token.
Revoked provisions cannot read the release or artifact, even with an unexpired
JWT. Existing grant revocation still controls model calls.

Both `/healthz` and `/health` must report `ok: true`, `authMode: "agent"` and
`credentialRequired: true`. Restart the OpenClaw gateway and verify the imajin
provider discovers models using its own refreshed credential. An unauthenticated
model request must return 401; liveness alone does not prove model authorization.

The bundle declares `mcp.servers.imajin` with the canonical Streamable HTTP
resource, `enabled: false` and no credentials. Keep it disabled until trusted
calling-agent transport and Imajin agent OAuth consent are verified, or use a
separately verified isolated one-agent OAuth profile. The plugin host caller-binding
seam is still [blocked](https://github.com/ima-jin/openclaw-imajin-plugin/issues/221);
an inference token, successful status probe or org MCP toggle cannot replace it.
Native channel grants belong to the consented agent DID. Never paste shared JWT
headers or switch to `host-static` to bypass the boundary. Follow the
[MCP runbook](../ops/openclaw-mcp.md); Google send/write stays blocked by default.

For stock gh/git, follow the [GitHub messenger setup](github-git-read-proxy.md#producers-and-the-private-local-channel).
The plugin's opt-in `githubLocalChannel` binds one agent, scope and exact
grant/owner/audience; root-owned `/etc/imajin/github-box/channel.json` binds its
port and trusted numeric UIDs outside updater replacement paths. All participants
share a Linux host network namespace and require readable kernel socket evidence.
The passthrough ignores incoming credentials, obtains the plugin's current token
per request and attaches it only to the kernel hop. Missing/failed peer proof or
plugin availability refuses without an alternate mint or credential retry.
No exec wrapper or JWT environment injection is needed; gh/git use non-secret
routing only, with any legacy `oauth_token: default` treated as inert preflight
compatibility. Separate OS users/service instances isolate untrusted agents.
Both reviewed plugin and passthrough changes need deployment and real ordinary-turn
verification; this setup guide does not establish a live rollout.

### Release checks, promotion and rollback

The agent-authenticated endpoints are
`GET /auth/api/agents/passthrough/release` and
`GET /auth/api/agents/passthrough/release/<sha>/artifact`.
Missing credentials return 401; non-agent/service/revoked-provision callers are
refused. A release changing between metadata and download returns 409.
An unavailable production record or inconsistent artifact returns 503.

Installer/updater failures report fixed allowlisted reasons for source trust,
token/release/artifact refusals, digest, health, promotion and rollback. For
example, `token_refused:403/no_live_grant` identifies a mint refusal without
exposing its response body. Repair the agent's actual authorization rather than
changing principal or using shared credentials. The installer propagates only
a validated diagnostic from that update invocation's journal, falling back to
`initial_update_failed`; arbitrary server errors, exceptions and journal text
are not printed. A failed initial update leaves the timer disabled.

The updater only accepts HTTPS, never redirects, limits download and expanded
sizes, and verifies SHA-256 **before decompression or writing executable code**.
The payload is one compressed module, not a tar archive with paths or symlinks.
The initial install must match the bundle's production SHA; if it changed,
download a fresh bundle. Subsequent timer runs follow production approval.
The root-owned current link switches atomically only after an unprivileged,
isolated candidate on `127.0.0.1:8788` passes agent-mode health. Candidate startup
uses a sibling `candidate/server.mjs` symlink matching the promoted
`current/server.mjs` shape; the server resolves the entrypoint without
autostarting when imported. It then restarts
the live `127.0.0.1:8787` service and checks health again. The same SHA is a
health-checked no-op. A lock serializes updates.

Installing this timer also takes over an existing hand-installed agent-mode
`infer-passthrough.service` (including v0.8.38). No old environment file is
executed, copied or imported. The updater retains the old unit and drop-ins in
root-only `takeover-*` directories under `/var/lib/imajin/agent-passthrough`.
Failed candidate checks leave live service untouched. Failed promotion restores
the previous current link, unit, drop-ins and running state, then checks rollback
health. A failed rollback reports operator attention instead of claiming success.
Normal systemd stop/timeout signals request rollback at the next transaction
boundary. A power loss or uncatchable kill can require recovery from the
retained files; inspect the journal and service state before retrying.

```bash
systemctl status infer-passthrough.service imajin-agent-passthrough-update.timer
journalctl -u imajin-agent-passthrough-update.service
systemctl start imajin-agent-passthrough-update.service
```

The separate `deploy/infer-passthrough` operator-box runner updater remains
supported and unchanged; do not install both updater timers on the same box.

For workspace rendering and hosted-runner background, see
`packages/claw-envelope`, `packages/claw-provisioner` and
[NanoClaw first boot](./nanoclaw-first-boot.md).
Hosted placement remains a separate operator-managed path.
