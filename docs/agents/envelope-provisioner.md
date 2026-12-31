# Envelope provisioner — design and operator guide

Refs [#1933](https://github.com/ima-jin/imajin-ai/issues/1933) (sub-issue of the
Agent View epic [#1758](https://github.com/ima-jin/imajin-ai/issues/1758), RFC-31 v2).
Supersedes [`nanoclaw-first-boot.md`](./nanoclaw-first-boot.md) §5's harvested
checklist for the items this provisioner now automates.

## 1. What this is

The hand-built NanoClaw first boot ([#1932](https://github.com/ima-jin/imajin-ai/issues/1932) ->
PR #1960, merged `543e0253`) walked, step by step, from "nothing" to a bootable
agent instance. This provisioner turns that walk into a repeatable flow: an
owner picks their own DID, describes an agent (name, harness, scopes,
model/route, placement), and the kernel mints identity + minimal grants +
assembles the RFC-31 envelope in one call — then either hands back a
downloadable bundle (`placement: 'local'`) or moves to `awaiting-boot` for an
operator-run runner to materialize and start (`placement: 'hosted'`).

The provisioned agent uses the existing `jin.imajin.ai` DM surface, not a
per-agent chat UI. Boot alone is not proof of delivery: connection admission,
runtime configuration and the plugin consumer must also be verified. The Agent
View lives inside the existing DID editor (`/auth/agents`).

## 2. Flow

This provision-record flow is distinct from business-owned instances and
owner-box claims. The [instance binding guide](agent-service-binding.md) covers
signed desired lifecycle history; the [owner-box runbook](../../deploy/owner-box/README.md)
covers the one-time console-code approval, encrypted exchange, local SecretRef
custody, pinned-template install and live readiness card on `/jin`.
That lane never downloads an agent private key or hands a key file to a template.
The Local bundle/download instructions below do not apply to it.

An exclusively self-owned agent/presence first uses **Claim a self-owned agent
or presence** on `/auth/agents`: the current human and agent both sign the same
five-minute, one-use kernel challenge for the verified personal/org owner.
Org claims require a live auth-enabled human owner, not an admin or grantee.
The signed membership transfer retains both proofs and the removed self-owner
row; prior provision, instance or ownership history refuses. No DID/key,
runtime or grants are created, and claim alone does not enable a bot channel.

An existing agent or presence DID can then use the owner-signed
[binding control](../../apps/kernel/README.md#identity-and-app-integration)
on `/auth/agents`, without minting another identity, keypair, bundle or runtime.
It requires the target's single live owner membership, the verified effective
personal/org owner and the current human's signing key; org admin or runtime
authority alone is insufficient. Any provision or prior instance history blocks
binding. Signed revocation retains history and permanently blocks rebinding of
that DID without destroying the agent or withdrawing unrelated grants.

### Choose the handle

Create and Provision use the acting owner's stored handle: `@<owner>-jin`
with an optional `-<suffix>`. In the UI, leave the suffix blank for the base
handle or enter only the suffix; the prefix is fixed. API callers send the
full handle. An omitted or empty provisioning handle selects the base when
the owner has a handle; an owner without one must provide a full handle.

Validation uses the stored serving principal, including organization act-as,
not a caller-provided owner prefix. Handles are 3–64 lowercase letters, digits,
underscores or hyphens. Doubled prefixes and a trailing empty suffix are
rejected. A taken base or suffixed handle returns 409; choose a suffix rather
than expecting an automatic random rename. Existing identities are not renamed.
Owner-authorized revocation is the exception: it releases the public handle by
renaming the retained DID to reserved `~revoked-<full SHA-256 of DID>`. Signed
history and the key remain. Permanent deletion requires the separate owner-only
zero-history check; an unbooted agent with registration/consent history is not
eligible. See the kernel guide for retention and refusal behavior.
See the [auth spec](https://jin.imajin.ai/auth/api/spec) for service schemas and the
[kernel guide](../../apps/kernel/README.md#identity-and-app-integration)
for the identity boundary.

### Organization employee and controller authority

An org provision defaults `employeeDid` to the authenticated active human member
while `servingDid` remains the verified acting org. A human owner/admin may assign
another active human member, but that versioned binding stays pending with a
suspended identity and no grants, bundle or wake preparation until acceptance.
On `/jin` or `/auth/agents`, **My agents** lists the session human's assignments
across orgs, independently of the selected acting context. Only the bound employee
can accept/decline the current version or revoke their accepted binding.
Decisions and activation/grants commit with a node-signed witness record, not
an employee-device signature. Signing failure rolls back the decision.
Decline revokes the provision; self-revoke, member removal or suspension retain
the suspended agent, handle and history. Admin rebind always requires fresh
acceptance; restoring membership does not resume it. Idempotent replay cannot
change the binding; personal and legacy null bindings stay nullable.
Reads expose stored `employeeDid`, not a cached authority decision.

The live controller resolver separately admits the personal owner, bound active
human employee, auth-enabled org owners/admins and audience-bound runtime
operators. The org DID itself and ordinary unbound members are not controllers.
The same policy supplies box SSH public keys, including admins/employees and
excluding the org's own keys. See the [kernel identity guide](../../apps/kernel/README.md#identity-and-app-integration)
and [auth spec](https://jin.imajin.ai/auth/api/spec); acting-as metadata alone
cannot authorize commands.

```mermaid
flowchart LR
  Owner["Owner"] -->|"POST /auth/api/agents/provision\n{servingDid, name, harness,\nplacement, scopes, model}"| Route["Kernel provisioner route"]
  Route -->|"mintAgentIdentity()\n(existing, extracted)"| Identity["auth.identities +\nauth.identity_members"]
  Route -->|"issueGrant()\n(existing, #1882)"| Grants["auth.delegation_grants"]
  Route -->|"generateEnvelope() + renderNanoClaw()\n(@imajin/claw-envelope)"| Envelope["Envelope manifest\n(file names + manual steps)"]
  Route -->|"publish('agent.provisioned')"| Bus["@imajin/bus"]
  Route --> Record["auth.agent_provisions row\n(status + step log)"]
  Record -->|"placement: local"| Bundle["GET .../bundle\n(full file contents)"]
  Record -->|"placement: hosted"| Runner["packages/claw-provisioner\n(operator-executed)"]
  Runner -->|"docker compose build && up -d"| Stack["deploy/nanoclaw stack"]
  Runner -->|"POST .../callback"| Route
```

Every step of the pipeline (identity mint -> grant issuance -> envelope
render) persists `status` and appends to a `steps` log before moving to the
next stage, so a crash or a thrown error mid-pipeline leaves a legible,
inspectable row — never a silent partial state. A request replayed with the
same `idempotencyKey` returns the existing row unchanged rather than
re-minting an identity or re-issuing grants.

Creation returns `{provision, keypair?}`. Only a newly minted Local identity
returns its keypair, once, even if a subsequent grant or render step fails.
Save the `.agent-<handle>.json` download immediately; it contains `did`, `handle`,
`privateKey` and `publicKey`. Protect the file with mode 0600. For OpenClaw,
seal it via stdin into the generated `agents.main.keypair` store reference;
top-level `keypairPath` is only for the separate passthrough updater, which
still needs the existing file. Follow [OpenClaw first boot](openclaw-first-boot.md)
for map mode, root-owned staging and failure diagnostics. The response is no-store; rows, steps,
events and bundles contain no private key. Lists, detail reads and idempotent
replays cannot recover the download. Personal and acting-org Local flows pause in
a blocking key-handoff dialog: click **Download Keypair JSON**, acknowledge that
the file is saved, then choose **Finish provisioning**. Escape, backdrop and
background actions cannot dismiss it. Completion clears the in-memory key,
closes the wizard and refreshes the provision list; the keyless bundle downloads
separately from its provision card. Reloading still loses the key, and a download
click/acknowledgment is not a durable receipt proving safe storage. Hosted
minting/custody and the direct personal Create download are unchanged.

### OpenClaw tool-output compaction

OpenClaw renders enable `plugins.entries.tokenjuice.enabled` by default.
The programmatic renderer accepts `{ tokenjuice: false }` to emit off for one
agent; no persisted provision preference is added. Install `@openclaw/tokenjuice`
if missing and merge the generated entry on deliberate bundle apply.
Existing runtime config is unchanged by rendering; see
[first boot](openclaw-first-boot.md).

## 3. Data model

`auth.agent_provisions` (`migrations/0123_agent_provisions.sql`), one row per
provisioning attempt. Key columns:

- `serving_did` / `delegator_did` — the owner DID the agent belongs to. The
  route requires these to match the caller's verified effective identity,
  including authorized human organization act-as, not the raw personal session
  DID. Agent `X-Acting-For` delegation cannot provision.
- `agent_did` — nullable until the identity-mint step succeeds.
- `employee_did` — nullable indexed human binding for org provisions; legacy
  rows stay null and current membership is checked independently. Assignment
  status/version and provisioning actor are stored separately; pending or
  suspended bindings cannot boot, mint grants or prepare wake custody.
- `harness` — `'nanoclaw'` or `'openclaw'` (both implemented — see §8).
- `placement` — `'hosted'` or `'local'`.
- `status` — `pending -> identity_minted -> grants_issued -> envelope_rendered
  -> (awaiting_boot, hosted only) -> booted | failed | revoked`.
- `steps` — the append-only legibility log: `{step, status, at, error?}`.
- `envelope_manifest` — file **names** and manual-step text only, never file
  contents (those can carry the owner's stated purpose but nothing secret;
  full content is recomputed on demand by the bundle route / the runner, not
  stored in the DB).
- `grant_id` — the single grant issued for the requested scopes (one grant,
  one `issueGrant()` call with every scope as a capability — not one grant
  per scope). Revoking a provision revokes this grant via the existing
  `revokeGrant()`.
- `idempotency_key` — retry dedupe key, unique per `(delegator_did, idempotency_key)`.

## 4. Provision lifecycle contract

Use the [auth spec](https://jin.imajin.ai/auth/api/spec) for create/list/detail,
revocation, bundle preparation/download and hosted callback requests. Revocation
retains the provision and history. Bundle reads return the keyless rendered
tree; owner-only bundle preparation can seal an existing OpenClaw provision's
wake grant without minting another identity.

Hosted boot callbacks still use `PROVISIONER_RUNNER_TOKEN` in the protected
runner header, not a general agent/session credential. That operator-only
transport is separate from agent-authenticated notification custody.

Orchestration logic lives in `apps/kernel/src/lib/auth/agent-provisioner.ts`,
composing (not re-implementing) three existing primitives:
`mintAgentIdentity()` (extracted from the pre-existing `POST /auth/api/agents`
so both routes share one identity-minting code path),
`issueGrant()`/`revokeGrant()` (#1882, unchanged), and
`generateEnvelope()`/`renderNanoClaw()` (`@imajin/claw-envelope`, unchanged).

## 5. Agent View pane

`/auth/agents` (the existing DID/identity editor) gained, in place:

- Provision badges (harness, placement, status) on each agent card, joined
  client-side from `GET /auth/api/agents/provision` on the agent's DID.
- A "Provision agent" flow, distinct from the pre-existing bare "Create
  Agent" form: name and optional handle suffix -> harness -> placement -> scopes (checkboxes sourced
  from `@imajin/auth/grant-scopes`'s closed registry) -> model/route -> review.
- Per-agent expandable detail: envelope manifest (file names + manual steps),
  the provision's own grant (reusing the existing `GrantCard`), a "Revoke
  provision" action, and an "Open in chat" link to the existing
  `GET /chat/start?did=<did>` route — unmodified, no new chat UI.
- `placement: 'local'` gets a "Download bundle" button hitting `GET .../bundle`.
  A fresh Local creation blocks completion on the separate one-time key download
  and saved-file acknowledgment, including a partial failure that minted a key.
  **Provision agent** means identity + selected grants +
  bundle; **Create Agent** means bare identity + key, personal context only.

## 6. What is automated vs. still a consent gate

Restates `nanoclaw-first-boot.md` §5's own classification — this provisioner
does not relitigate which steps are automatable, it implements the ones that
already were and leaves the owner-consent gates exactly where that checklist
put them:

| Checklist step | Classification | This provisioner |
| --- | --- | --- |
| 1. Clone NanoClaw at a pinned commit | automatable | out of scope (deploy-time, `deploy/nanoclaw/Dockerfile`) |
| 2. Register the agent DID | automatable | **automated** — `mintAgentIdentity()` |
| 3. Issue the minimal delegation grant | automatable | **automated** — `issueGrant()` |
| 4. Store the keypair securely | automatable | unchanged — same 0600, never-logged discipline as the existing `POST /auth/api/agents` response |
| 5. Render the envelope | automatable | **automated** — `generateEnvelope()` + `renderNanoClaw()` |
| 6. Copy channel adapter + barrel import | automatable (scripted) | still a `deploy/nanoclaw/Dockerfile` build step, not this provisioner's scope |
| 7. Mint the MCP `app.authorized` attestation | needs-owner-consent | **not automated** — the kernel's connectors/apps consent UI, by design |
| 8. Mint the `infer:completions` attestation | needs-owner-consent | **not automated** — same consent UI, a second distinct attestation |
| 9. Configure the shim's routes file | needs-operator | **not automated** — a local, non-secret JSON config file |
| 10. Register the usage emitter | needs-owner-consent | **not automated** — `PUT /usage/api/emitters` stays owner-only |
| 11. Build and start containers | automatable | **automated for hosted placements** by `packages/claw-provisioner`'s runner (operator-executed, non-dry-run only) |
| 12. Verify `usage.incurred` rows | automatable once scripted | still manual verification (this PR does not touch live infra) |

## 7. Runner (operator-executed, v0)

`packages/claw-provisioner` consumes a provision record, re-renders its
envelope locally (same pure `@imajin/claw-envelope` functions the kernel
used, deterministic from the provision's own non-secret fields), materializes
it under `deploy/nanoclaw/rendered/<handle>/`, and — for
`placement: 'hosted'`, non-dry-run only — runs
`docker compose build && up -d` in `deploy/nanoclaw/`, then reports boot
status back via the callback route.

```bash
pnpm --filter @imajin/claw-provisioner run -- \
  --provision-id <id> --kernel-url "$KERNEL_BASE_URL" \
  --operator-token "$OWNER_SESSION_TOKEN" --runner-token "$PROVISIONER_RUNNER_TOKEN"
```

This is a v0 boundary, not a placeholder for something more automated
already built elsewhere: the runner never runs in CI, and this repo's own
tests for it (`packages/claw-provisioner/tests/runner.test.ts`) never shell
out to `docker` or write real files — `--dry-run` (or `dryRun: true`)
short-circuits every side effect and only reports the plan. This is
explicitly the seam for a later "agent that births agents" iteration: an
already-provisioned orchestrator-tier agent could call the same kernel routes
this runner calls, once the recursive-provisioning question in #1758 is
settled — nothing here builds that seam prematurely.

## 8. `harness: 'openclaw'` — implemented (imajin-ai#2186)

`harness: 'openclaw'` is a fully implemented alternative to `nanoclaw`, not a
stub: identity minting, grant issuance, and envelope rendering all run
through the exact same pipeline, branching only at the render step to pick
`renderOpenClaw()` (`@imajin/claw-envelope`) instead of `renderNanoClaw()`.
See [`openclaw-first-boot.md`](./openclaw-first-boot.md) for the full design,
research trail, and what could/couldn't be verified end-to-end (no OpenClaw
core-source checkout or live install was available in that task's
environment — the hosted-placement compose stack under `deploy/openclaw/` is
tracked as follow-up work for that reason, while `placement: 'local'` is
fully supported today via the same bundle-download flow `nanoclaw` already
has).

OpenClaw's grant surface reuses `@imajin/auth`'s existing
`GRANT_SCOPE_REGISTRY` unchanged — the wizard's scope checkboxes were already
harness-agnostic (sourced from that same registry for `nanoclaw`), so no new
scopes were needed.

The generated canonical Streamable HTTP `mcp.servers.imajin` declaration is
disabled and credential-free, not a runtime authentication repair. Inference
self-tokens and the org's native MCP toggle do not replace agent OAuth consent
or the agent DID's channel grants. Host trusted caller binding remains blocked;
keep the entry disabled until verified, or use a separately verified isolated
one-agent OAuth profile through the [MCP runbook](../ops/openclaw-mcp.md).
Status probes and a tool catalogue alone do not prove actual authorized calls.

## Staff workspaces and semantic memory

OpenClaw staff provisions record `workspace.source` (repository, path, full
commit SHA and connector reference), role and timezone in existing provision
configuration. The kernel resolves the verified personal/org owner's live
GitHub OAuth read authority and disclosure allowlist at that pin; it never
borrows node credentials or the human controller's personal connector.
Template policy remains template-owned. Rendered files carry both DIDs and
fresh active grant IDs/capabilities, not guessed IDs from requested scopes.

`WORKSPACE-MANIFEST.json` lists explicit files, including nested skills/support
text, with `template` or `staff` ownership. Template files refresh on apply;
staff files seed once and remain byte-identical. Unlisted files remain untouched.
Only a missing manifest selects the legacy eight-file rendering behavior,
which refreshes USER's generated section while preserving its human section
and MEMORY/memory. Invalid paths, tokens, symlinks or size bounds fail closed.
The [staff workspace contract](../../deploy/openclaw/README.md#staff-workspace-pinned-artifact-owned-templates)
owns the schema, receipt checks, dry-run/apply and first-run completion rules.
Workspace-only apply does not mint a new identity, start compose, send callbacks
or replace runtime config/keys.

An API provision may explicitly choose `memoryEmbeddings: {connector, model}`
using an existing compatible connector and embedding model; absent choices do
not infer a vendor/model for legacy provisions. OpenClaw bundles configure
`memory.search` with `provider: "imajin-memory"`, that model, `fallback: "none"`
and the loopback passthrough. Its sole `apiKey` value, `imajin-local-proxy`,
is a public compatibility marker, not a credential. The plugin constructs
fresh agent JWTs; no provider key, bearer, secret header or JWT reference is
rendered into config or added to box environment.

Enable the compatible Imajin plugin and approve its embedding-provider and
tool-result middleware capabilities. Embedding calls use existing inference
authority, connector spend cap and signed model-usage budget with the agent
as signer and the verified serving principal, not a new budget line. On missing,
unreachable or denied embeddings, plugin middleware supplies `keyword-only`
workspace results with a narrower-corpus warning, not a tool error, another
identity/vendor, transcripts or wiki fallback. See the
[embeddings transport guide](../../packages/openclaw-infer-passthrough/README.md#memory-embeddings).
Source support does not prove a plugin is installed or semantic search works
on a particular box.

OpenClaw runtime bundles also require matching `wsNotifications` blocks at
plugin top level and `agents.main`, the main-session target, connection-request
and chat-message inject scopes, and shared sealed hook references. Rendering
requires `hooks.defaultSessionKey: "agent:main:main"` to match both notification
targets; allowed prefixes are exactly `agent:main:main` and
`agent:main:imajin-peer:` for controller-routed peer DM sessions. The verifier
rejects missing, narrowed, duplicate, wrong-agent or over-broad lists, including
stale main-only pinned bundles before apply. Prefix admission grants no
controller authority. Without the default, core generates a
hook session that the narrow startup policy refuses. Configuration validation
does not replace sustained supervised startup and a real DM-wake check. Rendering
and the runner refuse missing or malformed configuration before materializing
files. The kernel alone generates/seals the effective owner's wake credential
and grants it to the agent DID; no credential value enters the bundle.
Existing-provision preparation reuses live custody and refuses revoked,
unavailable or unsupported custody instead of silently rotating it.
Follow [notification wakes](openclaw-first-boot.md#notification-wakes) to install
the runtime configuration and seal through the agent-authenticated helper.
Workspace-only apply does neither; retaining continuity is not runtime rollout.

## 9. Model on your own LAN? That's local placement, not a connector URL.

The hosted kernel cannot and will not reach private-range hosts behind a
user's NAT — the egress guard denying RFC1918 destinations by default
([#1966](https://github.com/ima-jin/imajin-ai/issues/1966)) is by design,
not a gap to route around, and a user-side relay minted under the user's own
DID would just be a LAN tunnel wearing a DID, which is excluded for the same
reason ([#1968](https://github.com/ima-jin/imajin-ai/issues/1968), closed as
documented-by-design; see also
[#1957](https://github.com/ima-jin/imajin-ai/issues/1957)). The answer is
`placement: 'local'`: the harness runs on the user's own node with
`brain.via: 'direct'` against their own Ollama/vLLM instance, so zero sealed
provider keys ever leave the user's machine — only identity/grants/attribution
calls touch the hosted kernel.

- Pick **Local (download bundle)** in the provisioning wizard (§5 above).
- Point `model.via` at `'direct'` with your own endpoint, then follow §7's
  runner flow to materialize and boot the bundle on your own node.

## 10. Open questions / deferred (see the PR body for the authoritative list)

- The callback route's shared-secret auth is a v0 simplification (§4) —
  replacing it with app-token/attestation auth is future work.
- Steps 7, 8, and 10 above remain manual, by design, and are not something
  this or any future provisioner iteration should automate away — they are
  the human-approval gates #1922's design treats as deliberately
  non-automatable.
