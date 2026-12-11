# deploy/openclaw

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
