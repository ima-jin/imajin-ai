# deploy/openclaw

Direct gateway LLM usage is emitted by the sibling `ima-jin/openclaw-imajin-plugin` through `/usage/api/incurred`, not the inference passthrough; see its [`docs/gateway-usage.md`](https://github.com/ima-jin/openclaw-imajin-plugin/blob/main/docs/gateway-usage.md) for registration and retry setup.

Support for `harness: 'openclaw'`, `placement: 'hosted'` (imajin-ai#2186,
RFC-31 Phase 1). Unlike `deploy/nanoclaw/` (imajin-ai#1932), this directory
does **not** ship a `Dockerfile`/`docker-compose.yml` yet — see "Why no
compose stack here yet" below. `placement: 'local'` is the fully-supported
path today; see `packages/claw-envelope/src/renderers/openclaw.ts`'s
`SETUP.md` output (part of every rendered bundle) for the operator-run
install steps.

## What IS shipped for `openclaw` in this PR

- `packages/claw-envelope`'s `renderOpenClaw()` — the envelope renderer:
  maps a `ContextEnvelope` onto OpenClaw's real workspace shape
  (`AGENTS.md`/`SOUL.md`/`MEMORY.md`/`USER.md`/`memory/`) plus `openclaw.json`
  with the Imajin channel plugin (`openclaw-imajin-plugin`, a sibling repo)
  configured against the minted agent DID + kernel URL — no static keys, the
  same Ed25519 challenge-response auth model as NanoClaw.
- `packages/claw-provisioner`'s runner — supports `harness: 'openclaw'` for
  both placements: `local` renders and writes the bundle (no compose
  involved, ever); `hosted` reuses the exact same `docker compose build && up
  -d` + boot-status-callback code path NanoClaw's hosted placement already
  uses, parameterized by harness (`deploy/openclaw/rendered/<handle>/`,
  `deploy/openclaw/` as the compose dir) — see that package's `runner.ts`.
- The Agent View wizard (`/auth/agents`) — `openclaw` is selectable as a
  harness, and `placement: 'local'` gets the same "Download bundle" action
  NanoClaw's local placements already have.

## Why no compose stack here yet

`deploy/nanoclaw/`'s `Dockerfile` was written against a cloned, inspected
copy of NanoClaw's own upstream repo (`qwibitai/nanoclaw`) — its install
path, build command, and container-spawn mechanism were all verified
directly, not assumed. No equivalent OpenClaw core-source checkout was
available in this task's environment: only `openclaw-imajin-plugin` (the
Imajin plugin FOR OpenClaw) was inspectable, not OpenClaw itself. RFC-31's
own harness-comparison table
(`docs/canon/rfcs/RFC-31-agent-execution-sandbox.md`) already flags this
directly: OpenClaw's headless/gateway mode is listed as "no headless mode
yet (near)" — i.e. not yet a settled, scriptable target as of that RFC's
last update.

Writing a `Dockerfile` that clones/builds/starts OpenClaw without having
verified any of that against a real checkout would repeat exactly the
mistake this repo's own `nanoclaw-first-boot.md` was written to avoid
("verified against a clone... NOT assumed"). Rather than guess at OpenClaw's
install mechanism, packaging format, or headless entrypoint, this PR leaves
the **hosted** compose stack as follow-up work and ships the fully-verified
half instead: the envelope renderer, the runner's generic hosted/local code
paths (already exercised by NanoClaw and now parameterized by harness), and
the wizard. See the PR's DECISION card list for this open call.

## Using `placement: 'hosted'` before this directory has a compose stack

`packages/claw-provisioner`'s runner will still attempt
`docker compose build && up -d` in whatever `--compose-dir` you pass it (or
this directory, by default) — it has no harness-specific branching beyond
selecting the right envelope renderer. Until a real `deploy/openclaw/`
compose stack exists, point `--compose-dir` at your own OpenClaw deployment
scripts, or use `placement: 'local'` and follow the rendered `SETUP.md`
against your own already-running OpenClaw install.

## First-boot doc

See [`docs/agents/openclaw-first-boot.md`](../../docs/agents/openclaw-first-boot.md)
for the full research trail, architecture, and what could/couldn't be
verified end-to-end in this sandbox.

## Staff workspace: pinned Artifact-owned templates

The staff policy remains in the private `artifactadsinc/artifact-jin` repository,
under `templates/staff-jin/`. It is never copied into this repository. When
creating a provision with `POST /auth/api/agents/provision`, add a `workspace`
configuration alongside `name`, `servingDid`, `harness: "openclaw"`, `placement`,
`scopes`, and `model`:

```json
{
  "workspace": {
    "source": {
      "repo": "artifactadsinc/artifact-jin",
      "path": "templates/staff-jin",
      "commit": "<reviewed full lowercase 40-character commit SHA>",
      "connectorRef": "github:work"
    },
    "role": "The staff member's provisioned role",
    "timezone": "America/Toronto"
  }
}
```

The configuration is stored in the provision's existing `model` JSON, not a new
database column. `name` comes from the provision's display name. The owner DID is
`servingDid`, never the authenticating human when they are acting as an org.
The kernel fetches `WORKSPACE-MANIFEST.json` from the template root at that exact
commit, then fetches its listed files serially using the same owner connector
and pin. Mutable branches/tags and unsafe paths are refused. Supported
tokens are `NAME`, `ROLE`, `TIMEZONE`, `OWNER_DID`, and `AGENT_DID`, in double
braces; any surviving double-brace token fails the entire render. Templates with
the retired Telegram token fail too; its removal is owned by Artifact.

The selected owner's existing GitHub OAuth connection must have live
`github:read`, allow the repository in its disclosure allowlist, and have private
repository access in GitHub. Resolution reuses the existing connector's
owner/slot/vault gate; there is no node token, PAT, personal-identity fallback,
or GitHub credential in the bundle. A missing/revoked connection or a GitHub
401/403/404 fails the render. The sandbox cannot establish the live Artifact
connection's access; Jin must confirm it after merge.

`GET /auth/api/agents/provision/<id>/bundle` renders configured staff provisions
for their owner (including configured hosted provisions). Pass `x-acting-as`
for an owning org. `openclaw/WORKSPACE-RECEIPT.json` records the source repo,
path, full commit, owner DID and agent DID. The runner checks that receipt
against the provision before writing. The receipt is a local provenance record,
not an authorization credential. USER's generated section lists fresh live
grant IDs/capabilities for this exact owner and agent; expired/revoked grants
and revoked capabilities are excluded. It never manufactures IDs from scopes.

Artifact's canon section remains as written in its template. This path does not
fetch a canon digest or add Imajin canon.

### Template manifest and ownership

The template root may declare an explicit file list (paths are relative to that
root, not the repository root). For example:

```json
{
  "version": 1,
  "files": [
    { "path": "AGENTS.md", "ownership": "template" },
    { "path": "SOUL.md", "ownership": "template" },
    { "path": "BOX.md", "ownership": "template" },
    { "path": "skills/imajin/SKILL.md", "ownership": "template" },
    { "path": "skills/imajin/support/example.json", "ownership": "template" },
    { "path": "USER.md", "ownership": "staff" },
    { "path": "MEMORY.md", "ownership": "staff" }
  ]
}
```

List every file to ship; there is no glob expansion or recursive discovery.
All listed files, including nested skills and support files, receive the same
token substitution and validation. `USER.md`, if listed, must contain only the
human section; the kernel appends the principal/live-grant snapshot at render time.
The bundle carries the validated manifest at `openclaw/WORKSPACE-MANIFEST.json`.

`template` means re-render and overwrite on every apply. `staff` means seed only
when absent, then preserve the entire file byte-for-byte (including USER's initial
grant snapshot). Everything not listed is staff-owned; staff-authored skills and
files removed from a newer manifest are never overwritten or removed. Ownership
is explicit, not inferred from the filename: mark USER, MEMORY and continuity
seeds `staff`, and the distributed skill pack `template`.
Existing `memory/` is not populated with missing staff-owned seed files.
The manifest and provenance receipt are generated metadata, refreshed on apply.
Runtime config, keys and Control UI files are never workspace-apply targets.

Limits: manifest UTF-8 JSON ≤64 KiB, 1–256 entries, each path ≤256 characters;
file UTF-8 text ≤256 KiB and ≤4 MiB total before rendering. Paths use only
ASCII letters, digits, underscores, dots, hyphens and `/` separators. Absolute,
drive/UNC, backslash, empty, `.`/`..`, hidden segments, duplicate (case-insensitive)
and file/directory-conflicting paths are rejected. Runtime filenames
(`openclaw.json`, `SETUP.md`, `control-proxy.json`, `Caddyfile`) and generated
manifest/receipt/first-run metadata names are reserved. The kernel checks pinned
Git tree modes for every path component before reading contents, refusing
symlinks and submodules even when GitHub's Contents API would follow them.
Symlinked local apply paths are also refused. Never put keys or secrets in any
template, manifest or rendered file.

Only a missing manifest (GitHub 404) selects legacy mode: fetch the original
eight root files (AGENTS, BOOTSTRAP, HEARTBEAT, IDENTITY, MEMORY, README, SOUL,
USER, all `.md`) and retain their previous apply behavior below. An invalid
manifest, invalid UTF-8, oversized file, or access failure never selects fallback.

### Re-render / apply to an existing workspace

Use the same configured provision again; do not mint a replacement identity to
refresh its files. Stop its agent runtime and back up the workspace before
applying to avoid concurrent agent edits. Run as the workspace's unprivileged
owner with `OPERATOR_TOKEN` already in the environment (never put it in argv):

```bash
pnpm --filter @imajin/claw-provisioner run run \
  --kernel-url "$KERNEL_BASE_URL" --provision-id "$PROVISION_ID" \
  --acting-as "$OWNER_DID" --out-dir "$BUNDLE_DIR" \
  --workspace-dir "$OPENCLAW_WORKSPACE" --dry-run
```

Omit `--acting-as` for personal ownership. Remove `--dry-run` to apply. The
explicit workspace mode never starts compose, sends a boot callback, or replaces
the installed `openclaw.json`, key material, Control UI or passthrough config.
It refuses a provision without a pinned staff source rather than overwriting
staff policy with the legacy generic instructions.
Do not combine a pinned staff bundle with the Control UI generation flags;
configure that independently. Review the resulting files before restarting.

For manifest templates, the explicit ownership rules above apply. For legacy
templates without a manifest, AGENTS, SOUL, IDENTITY, HEARTBEAT, README and the receipt
are refreshed. USER's exact human prefix is retained; only the section beginning
with the `imajin:principal-and-grants` HTML marker is regenerated. An older USER
without that marker is treated entirely as human-owned and retained before the
new generated section. MEMORY is create-only; an existing `memory/` directory
is left entirely untouched, including missing seed files. Unknown staff files
are never removed. No continuity file is re-templated. The same preservation
applies to a reused staging directory.

After first-run answers are saved, either the agent removes BOOTSTRAP itself or
the operator repeats the apply command with `--first-run-answered`. This removes
template-owned BOOTSTRAP and writes `.imajin-first-run-complete`; subsequent applies do not
restore it. An existing IDENTITY with no BOOTSTRAP also records completion.
A dry run does neither. The runtime must remain stopped throughout the apply;
symlinked workspace paths are refused. `applyWorkspace()` from
`@imajin/claw-provisioner` provides the same behavior for an already-rendered
kernel tree without downloading or executing anything.

## Owner-box Control UI behind Imajin login

The owner needs only a desktop HTTPS browser, not a Tailscale client, Telegram,
or a shared gateway password. The trust chain is public HTTPS → Caddy on the
box → the loopback Imajin auth proxy on 18790 → OpenClaw on loopback 18789.
Never publish either loopback port, point public ingress at 18789, or use
OpenClaw's managed Funnel mode (which requires password auth). External Funnel
may target the local TLS/auth ingress, not the gateway.

The install path consumes `renderOpenClaw(envelope, { controlUi })`, also exposed
by `claw-provisioner run` through all three flags:
`--control-origin https://box.example`, `--control-app-id app_box`, and
`--control-keypair-path /home/imajin/.agent-box.json`. These are non-secret
identifiers and a file reference, never key material. The generated bundle adds
`openclaw/control-proxy.json` and `openclaw/Caddyfile`, and configures the gateway
for `trusted-proxy`, exact `127.0.0.1` trust, the public origin, and device
auto-approval disabled. Merge the **gateway block as well as the plugin block**
into the installed config; do not preserve a prior public bind or password/token.

Before enabling ingress:

1. The canonical OpenClaw provision must record this agent DID and its real
   personal/business owner, be `envelope_rendered` or `booted`, and remain
   unrevoked. Instance lifecycle provisioning must preserve this ownership
   binding; missing or ambiguous records fail closed.
2. In the agent's existing registry app, set the callback to exactly
   `https://box.example/_imajin/callback`, permit the `identity:read` requested
   scope, and keep its public key and owner aligned with the agent/provision.
   Do not create a second identity or grant the proxy an internal kernel key.
   The agent app must permit sign-in by intended operators: consent does not
   itself grant Control UI access.
3. Install the built `@imajin/claw-provisioner` executable on the box and run
   `claw-control-proxy /etc/imajin/control-proxy.json` under a dedicated
   unprivileged service account. Copy the generated proxy config to that path.
   Its `keypairPath` refers to the existing agent key file, mode 0600, owned by
   this account. Runtime signing uses it in memory; no key is rendered.
   Supervise the process with the box's existing service manager.
4. Validate and install the generated Caddyfile with the box's Caddy service,
   DNS and HTTPS certificate. Its immediate peer must be the public browser;
   do not add a CDN/another proxy without explicitly revisiting client-IP
   attribution. Caddy overwrites `X-Forwarded-For`; the auth proxy strips
   browser credentials, identity, forwarding and hop-by-hop headers and rebuilds
   gateway identity exclusively from the kernel's authorization result.
5. Allow public 443 only (plus the operator's existing management ingress);
   keep 18789 and 18790 unreachable on every non-loopback interface. No Docker
   published ports for the gateway. Verify with an off-box TCP connection.
6. Run `openclaw config validate`, restart the gateway and proxy, and open the
   public URL. The app owns state before redirecting to existing Imajin login/
   consent; its signed code exchange is bound to the app, state and callback.
   First use still requires the normal operator approval of the browser's
   device pairing request. Never enable `dangerouslyDisableDeviceAuth`,
   `allowInsecureAuth`, or trusted-proxy `deviceAutoApprove` to skip that step.

On a fresh trusted-proxy-only gateway, an unauthenticated `openclaw devices`
CLI connection is also refused. The box operator can bootstrap the **one
recognized browser request** through OpenClaw's exported local
`openclaw/plugin-sdk/device-bootstrap` API:
`approveDevicePairing(requestId, { callerScopes: ['operator.admin'], approvedVia: 'owner' }, stateDir)`.
Use the exact request ID displayed in that browser and the running gateway's
state directory, then reload the browser. This is an explicit owner decision on
the trusted host, not automatic device approval; never print the API result
object, which may contain device credentials. The owner's computer still needs
only a browser.

Personal owner context uses `/_imajin/login`. To explicitly operate as the
business owner, start at `/_imajin/login?actingAs=<URL-encoded-org-DID>`; that
selection is bound to browser state and revalidated by the kernel on every
request. It never falls back to personal authority when denied. Browser-supplied
`x-acting-as`/identity headers cannot select gateway identity.

Grant another DID `runtime:operate` through the existing owner-issued delegation
grant rail, with audience `{type:"dids",values:["<agent-DID>"]}`. The live
`auth.delegation_grants` and `auth.delegation_grant_capabilities` checks include
the exact owner, capability, audience, expiry and revocation. Revoke the grant
or capability through the same signed lifecycle rail; history is retained.
The next HTTP request is denied and existing WebSockets close within 15 seconds
plus the 10-second authorization timeout. A session lasts at most ten minutes;
then the visitor signs in again. Restarting the proxy also clears all sessions.
Unauthenticated background images, config and API fetches return 401 without
redirecting or setting login cookies. Only document navigation starts the
sign-in redirect, so background retries after a restart cannot overwrite an
in-flight browser sign-in's state.

Loopback trust includes **all local processes**, not only the proxy's PID.
Run no untrusted workloads on the gateway host or shared host network. This is
an explicit OpenClaw `allowLoopback` limitation, not protection from a hostile
local process. Pairing remains a separate security layer.
