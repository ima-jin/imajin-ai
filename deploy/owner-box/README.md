# Owner-box claim and template install
The first-boot runner claims its identity, then installs the instance's pinned
template. The template owns gateway/plugin/model setup; delegation capabilities
must already be granted. Tailnet enrollment and local SSH readiness are observed
by the runner. Profile SSH public keys are pulled with the authenticated install
selection; tailnet admission, interactive SSH access and SSH certificates remain separate contracts.
The business instance must already exist with target `owner-box`. Discover its
ID under the verified business context at `/auth/api/agents/instances`.

Generate cloud-init from a reviewed checkout (arguments contain public selectors
only), then supply the resulting file as Ubuntu 24.04 VM user-data:

```bash
node deploy/owner-box/cloud-init.mjs https://jin.imajin.ai inst_INSTANCE > /tmp/imajin-cloud-init.yaml
```

Cloud-init bootstraps Node 24.16.0 and OpenClaw 2026.12.1 in the root-owned
`/opt/imajin-node` and `/opt/imajin-openclaw` package trees before starting the non-login `imajin-runner`
system account's service. This core installation is a custody prerequisite;
the template still owns gateway/plugin/model setup. The installer refuses
unavailable or mismatched tooling before requesting or consuming a claim.
The serialized oneshot service prints the
12-character code to the VM console and systemd journal. On `/jin`, select the
business identity, find the agent's identity card, enter that code and press
**Sign & approve box** within ten minutes. The current human owner signs; admin
or ordinary membership is not key-export authority.

The independent exchange credential and ephemeral box private key remain in
`/var/lib/imajin-runner/claim.json` (0600). They never appear in console output,
cloud-init user-data, command arguments or the owner's browser. Only the box can
decrypt the one exchange's ciphertext. The installer decrypts the seed in memory,
validates its Ed25519 public key and self-certifying DID, and pipes JSON
`{did,publicKey,privateKey}` to
`openclaw secrets store set <NAME> --value-file - --kind secret`. No plaintext
keypair file is created, and the value never enters argv, environment or logs.
Explicit `--kind secret` is mandatory: the deterministic `_KEYPAIR` name is
not automatically classified as secret by OpenClaw.

Before any template code runs, the installer resolves the store entry using
the public `openclaw/plugin-sdk/secret-ref-runtime` API used by the plugin and
checks the private/public/DID relationship again. It publishes only public
identity metadata and a SecretRef in `identity.json` (0600), then discards
the consumed claim's bootstrap credentials before any install poll. Later polls resolve that reference;
they never reclaim/export the key or rewrite the entry on a no-op install.
A failed store write or verification stops execution and records a signed
`fetch:failed` event while the claim signer is still in memory.
If the store write committed but verification or metadata publication was
interrupted, a restart resolves the deterministic reference using the existing
claim's public DID, validates it, and finishes public metadata publication
without another exchange or store write. Poll failures after custody commit
cannot lose the delivered identity.

OpenClaw's local `secret` kind is a protected, write-only store API, not a
promise of cryptographic encryption at rest: 2026.12.1 stores values inside
its private SQLite state database. Protect the runner's entire state directory
and disk/backups accordingly. No runner seed is persisted outside that store.

## Tailnet enrollment and owner-confirmed access
On the agent card in `/jin`, select the owning business identity, expand
**Tailnet access**, and seal a **tagged, pre-approved** Tailscale enrollment key
before pressing **Sign & approve box**. Enter the exact Tailscale tailnet name
and the tag carried by that key (for example `tag:jin`). The two confirmations
are owner declarations: an opaque auth key cannot be inspected offline for its
provider-side settings. The box subsequently verifies the actual tailnet and
applied tag, and refuses an unapproved, untagged or wrong-tailnet join. API tokens,
OAuth client secrets and policy-write credentials are not accepted or requested.
The UI clears its password input after every submission and never stores the
key in browser storage. Nothing in Imajin writes a tailnet policy.

The current human owner is rechecked against live membership under the verified
acting business DID, not the personal session DID. Sealing stores a unique
immutable `box-tailnet-key` vault field and a node-signed metadata attestation.
Generic fetch, grant, rotation, export and plaintext APIs refuse that namespace.
Approval binds the selected version into signed claim history; a credential
cannot be changed after approval. The one-time exchange reseals the auth key
to the same ephemeral X25519 box public key as the runner seed. A foreign,
expired or consumed claim gets no credential. No shared or hardcoded tailnet
is used. Existing instances without sealed tailnet configuration keep their
existing install behavior; configure enrollment before the first claim approval.

Cloud-init installs checksum-pinned Tailscale **1.106.5** for amd64/arm64 and
starts its root-owned daemon. The non-root runner gets only Tailscale's **local
daemon operator** role, not sudo or tailnet administration. `up.go` in the
[pinned source](https://github.com/tailscale/tailscale/blob/v1.106.5/cmd/tailscale/cli/up.go)
implements `--auth-key=file:`; the runner checks the actual CLI version.
The auth key exists only in kernel-vault custody and box process memory, plus
a runner-owned **0600 tmpfs file** while `tailscale up` reads it. The runner
checks filesystem type/ownership/mode, uses exclusive no-follow creation in a
private randomized directory under `/run/imajin-runner`, and removes the file
in `finally` immediately after the join command, including refusal/timeouts.
Systemd removes the private runtime directory on service termination, including
abnormal exits. The key is never in command arguments, environment, captured
diagnostics, rendered template context or lifecycle events. CLI stdout/stderr
are bounded in memory and never forwarded. No auth key is persisted for retry.

An already joined machine is inspected, not reauthenticated: the requested
tailnet and tag must match. Stopped, previously enrolled/expired, foreign and
approval-pending states refuse rather than consume another key. No `--reset`
or `--force-reauth` path exists. A lost one-time exchange response, crash before
join, rejected join, or loss of the in-memory credential before enrollment
fails closed; there is no hidden plaintext cache or second claim export.
Preserve its history and use an explicitly provisioned new instance/box rather
than recovering a key by hand. An already completed join survives process
restart through tailscaled's normal machine state and does not need the auth key.
The agent signer is durably sealed before tailnet handling so a failure can
be reported without losing the runtime identity.

Every install poll, including an unchanged-template no-op, submits a fresh
Ed25519-signed observation to
`POST /auth/api/agents/instances/<id>/tailnet/report`. The signed fields are:
`{instanceId,configId,status,joined,tagApplied,tailnet,ips,dnsName,sshdListening,at,nonce,signature}`.
The exact fixed-order tuple is `tailnetMessage` in `tailnet-contract.mjs`.
`status` is `ok` or `failed`; failures contain only closed boolean/null/empty
fields, never exception text. The kernel verifies the claimed agent, current
configuration, freshness and nonce, then retains the original proof inside a
node-signed `instance.tailnet.observed` attestation. Exact retries acknowledge
the same receipt, never refresh it. With no agent signer yet, or an unreachable
kernel, no signed/acknowledged failure can be fabricated; no success is recorded.

The box can determine joined/tagged state and its tailnet IP/MagicDNS name.
`sshdListening` means a local TCP connection to port 22 on one of those tailnet
addresses received an SSH banner; it does **not** prove owner-to-box network
permission or a successful user login. Fresh local readiness expires after
150 seconds. The card polls the metadata-only GET
`/auth/api/agents/instances/<id>/tailnet` every ten seconds while expanded.
Its `check` has `id: owner-tailnet-ssh`, `verification: owner-confirmed`,
`locallyReady`, `status: pending|passed`, `observationId`, timestamps and
`fix: {who: owner, href, snippet}` for the provisioning card to consume.
The same projection is included as `tailnetReadiness` on the existing
owner-authorized instance detail GET when enrollment is configured. Its
`declaration` uses the shared, validated `label/check/fix/who` step shape:

```json
{
  "name": "owner-tailnet-ssh",
  "label": "Owner can connect over tailnet SSH",
  "check": { "kind": "owner-tailnet-ssh", "maxAgeSeconds": 150 },
  "who": "owner",
  "fix": { "href": "https://login.tailscale.com/admin/acls" }
}
```

This is provider metadata, not a fabricated template invocation or successful
install observation. A card resolves that fixed check kind to the same
instance's `tailnetReadiness.check` and signed observation; missing provider,
failed/stale local observations or missing/expired owner confirmation remain
pending. Templates may opt into that check kind in their own declared steps.
The installer does not append the provider declaration to the template list,
and a script's `ok` report can never satisfy an owner-confirmed tailnet check.

**The owner tests SSH from their own device and taps “I can connect”.**
`POST .../tailnet/confirm` takes only `{observationId}` and rechecks the current
human owner and a fresh local observation. A node-signed
`instance.tailnet.confirmed` receipt binds that human to the observed connectivity.
Confirmation expires after fifteen minutes and is invalidated by changed local
connectivity or a failure. This is explicitly owner-confirmed, never described
as an inbound probe by the box/kernel. The box cannot determine the owner's
source device, firewall, ACL grant or user-key login from its own listener.

Under Tailscale's default allow-all network policy no policy change is required.
If the owner's test fails, the card links
`https://login.tailscale.com/admin/acls`, names the owner-provided tailnet to
select, and shows the exact merge fragment below (using their selected tag).
The owner may narrow the source to their own Tailscale user instead of all
members; add `tagOwners` only if needed. Never replace an existing policy.
These are native Tailscale selectors, not Imajin DIDs.

```json
{
  "tagOwners": { "tag:jin": ["autogroup:admin"] },
  "grants": [
    { "src": ["autogroup:member"], "dst": ["tag:jin"], "ip": ["tcp:22"] }
  ]
}
```

This uses ordinary OpenSSH over the tailnet, not Tailscale SSH. Profile-key
installation belongs to #3527 and access-step card integration to #3518;
the CA follow-up is #3529. A passing local observation is not a claim that
those independently managed login grants exist. Keep public port 22 closed
in the machine/cloud firewall except an explicit time-boxed bootstrap allowance.
The bootstrap does not alter cloud firewall policy.

## Template contract
An installable selection is `owner/repo@<40 lowercase hex commit SHA>:path`.
Floating branches and tags are refused, including `main`; the runner never
resolves a floating name and calls it pinned. An existing floating selection
can be advanced explicitly through the install request below.

In that exact repository commit, `path/install.json` declares named steps:

```json
{"version":1,"steps":[{"name":"runtime"},{"name":"plugin"},{"name":"health"}]}
```

`path/install` is a POSIX shell script invoked once per declared name as
`/bin/sh <script> <step-name>`. Deployment code lives there, never in this runner.
Names are unique lowercase slugs, at most 64 characters; `fetch`, `render` and
`install` and `ssh-keys` are reserved. There must be 1–32 steps. Unknown fields, root/sudo
declarations, traversal and scripts escaping the checkout are refused. This
version deliberately supports only unprivileged OpenClaw templates: cloud-init
does not grant general sudo, root shell access or a Docker socket.

Each invocation receives a clean environment with `HOME` inside the private
runner state directory, `IMAJIN_RENDERED_DIR` pointing to the non-secret
`renderOpenClaw` output, and `IMAJIN_INSTALL_CONTEXT` pointing to JSON containing
`instanceId`, `agentDid`, `ownerDid`, `kernelOrigin`, `stateDir`, `keypair`,
`steps` and `stepDeclaration`.
`keypair` is an opaque plugin keypair SecretRef with exactly `source`, `provider`
and `id`: `source` is `store` **or** `exec`, and `provider`/`id` are nonempty
strings naming a configured provider and its resolvable entry. Templates must
accept either source without reading, copying, unsealing or branching on it.
Assign it unchanged to
`plugins.entries.imajin.config.agents.<agentId>.keypair`, set that entry's `did`
to `agentDid` and `actAs` to `ownerDid`, and select it with `gatewayAgent`.
There is no key-file handoff or fallback.

### Optional readiness metadata
The template, not the kernel or card, owns the list. Version 1 manifests may
add `label`, `check`, `fix` and `who` to each step. `{ "name": "runtime" }`
remains valid and means a plain step, **not** a live readiness requirement.
All metadata is non-secret display/observation data; never put credentials,
shell commands, private keys or secret-bearing URLs in it. A fictional example:

```json
{
  "version": 1,
  "steps": [
    { "name": "runtime" },
    {
      "name": "health",
      "label": "Gateway responds",
      "check": { "kind": "step-status", "step": "health", "maxAgeSeconds": 300 },
      "fix": { "action": "instance.redeploy" },
      "who": "kernel"
    },
    {
      "name": "profile",
      "label": "Owner profile configured",
      "fix": { "href": "/profile/edit" },
      "who": "owner"
    }
  ]
}
```

- `label`: nonblank plain text, up to 160 characters, with no control characters.
  Consumers must render it as text, never HTML.
- `who`: `owner`, `Jin`, `kernel`, or a DID (`did:<method>:<identifier>`,
  identifier up to 200 ASCII letters/digits/`._:%-`). `owner` means the
  instance's verified owning/acting DID, never a viewer-supplied or personal
  session default. Declaring an actor grants no authority.
- `fix`: exactly one of `href` or `action`, and requires `who`.
  `href` is a root-relative page link or absolute HTTPS URL, up to 512
  characters; whitespace, control characters, backslashes, protocol-relative
  URLs and URL credentials are refused, including percent-encoded forms.
  Owners must get a page link to an actual control. Template authors own link
  correctness; the validator does not request URLs. `action` is a named
  reference up to 100 characters: lowercase alphanumeric segments starting
  with a letter, separated by `.`, `:` or `-`. It is **not** a shell command.
  A consumer must dispatch only its own allowlisted actions under the
  authorized human session; unsupported actions stay unavailable.
- `check`: `step-status` requires `step`
  naming a step in this same manifest and integer `maxAgeSeconds` (1–86400).
  Its meaning is: the latest authenticated observation for that step in the
  current instance/template/request/run has status `ok`, and its `at` is not
  in the future or older than `maxAgeSeconds`. Missing, stale, failed, started,
  old-selection or unverified observations are **pending/unmet**, never met.
  The interpreter must discard prior-run observations when a new run starts;
  `deployed` and desired `instance.started` do not satisfy a step check.
  This is an observation reference, not an HTTP probe, expression or script.
  `owner-tailnet-ssh` is the other fixed kind: it accepts exactly `kind` and
  `maxAgeSeconds: 150`, requires `who: owner` plus a page `fix.href`, and resolves
  the instance's tailnet provider projection described above together with the
  signed `ssh-reachable` outcome, **not** a step status alone.
  It has no `step`, URL, command or expression selector. This kind
  does not change v1 reports; v2 declarations bind it using the existing
  deterministic shared validator. New behavior requires a fixed check kind,
  not executable metadata.

The installer validates the complete list before running any template step.
The kernel uses the **same** validator. Unknown keys/kinds, invalid nested
values, duplicate names, dangling check references and more than 32 steps
are refused. Optional fields may be omitted independently (except a fix needs
an actor); omission never creates a synthetic check, fix or successful state.
All declared names remain install-script invocations, including steps whose
metadata describes owner work: templates must handle such steps safely and
must not report readiness merely because they emitted an instruction.

After fetching the pinned source, the runner sends the entire validated list
as `steps` on its signed `fetch:ok` report, before rendering or executing the
template. A refusal stops installation. The local 0600 context includes the
same list as `steps` and the full original signed report as `stepDeclaration`.
That proof binds the instance, template SHA, request, run, timestamp and list.
It is an agent observation, not an independent kernel verification of the
template contents. The kernel retains and countersigns it with the other
install observations; owner-authorized detail reads include it in
`installEvents`. Consumers can therefore enumerate even not-yet-started steps.
For declared runs, unknown step names and deployment missing any declared
step's `ok` report refuse. A run ID cannot cross template/request selections.

No check or fix is executed by this metadata transport. A fresh signed health
observation and its freshness interpretation still need a consumer/producer;
this extension alone does not monitor post-update liveness. Access checks
whose providers have not landed remain pending. An unchanged installed
selection remains a no-op: existing installs acquire a declaration on the next
explicit redeploy, not by exporting keys or rewriting historical receipts.

This installer currently emits
`{"source":"store","provider":"default","id":"IMAJIN_AGENT_<SHA256(agentDid), uppercase hex>_KEYPAIR"}`.
The value resolves privately to `{did,publicKey,privateKey}`; those fields
are **not** part of the template context. The kernel-vault exec-provider
follow-up is [#3525](https://github.com/ima-jin/imajin-ai/issues/3525); it must
change only the installer/provider setup, not this template contract.

Every invocation also receives `OPENCLAW_STATE_DIR` set to
`<stateDir>/.openclaw`. The gateway must use that exact state directory and
`HOME`, under the same `imajin-runner` OS account and pinned core installation
as the CLI and SDK verifier. Preserve the built-in default store provider;
do not replace its alias/defaults in gateway config. The template must configure
the real runtime/plugin and brain, preserve mutable agent memory on redeploy, and
make its final health step check a running chat connection, not merely a copied
configuration. The generic renderer does not install OpenClaw or grant authority.
Templates must be safe to retry after interruption; completion is not recorded
until every step and the signed deployment report have been acknowledged.

Cloud-init enables lingering and starts the runner's systemd user manager.
The template's runtime step must install/enable its unit under
`$XDG_CONFIG_HOME/systemd/user`, run `systemctl --user daemon-reload`, and start
or restart it with `systemctl --user`. `XDG_RUNTIME_DIR` identifies that manager's
private bus. This keeps the runtime outside the install oneshot's cgroup and
starts it again after reboot, even when an unchanged template is an install
no-op. Do not merely background the gateway under the installer: systemd stops
the installer cgroup when its oneshot finishes. The template owns its runtime
unit's hardening, restart policy and final health check.

The runner obtains a short-lived app token by proof of possession and fetches
only the selected repository through `/github/git/<owner>/<repo>.git`.
An existing live `github:read` app authorization and agent delegation bound to
the owner's GitHub PAT are required by that proxy; claim approval does not
create them. There is no GitHub-token fallback on the box. Git hooks, global
configuration and HTTP redirects are disabled. The fetched commit is compared
to the selection before any template file executes. Script stdout/stderr is
bounded in memory and discarded, not forwarded into the journal or events.

## Signed reporting and redeploy
### Provisioning card
`/jin` shows the registered `staff-jin-box` CardKind for the verified acting
business's owner-box OpenClaw instances. Its private/no-store read surface is
`GET /auth/api/agents/instances/cards`. No placement or agent-supplied state is
accepted. Each resolve checks business authority, signed instance history,
kernel install receipts, the original box signatures and signed claim history.
It re-reads on refresh, every ten seconds, on focus, and after a claim/redeploy;
identity changes clear the previous owner's projection before another read.
Reads time out after eight seconds; a timeout/failure clears the old projection
rather than retaining a ready card while its source is unavailable.

Claim is met only after the box consumed its encrypted exchange. Install is
met only from the current selected template/request/run's signed deployment
observation. Template checks follow the documented `step-status` semantics;
a new request/run invalidates previous success, and failed runs, future or
stale health observations cannot be ready. Plain steps remain plain. Optional
checks without a fix still display their live result, but are not inserted
into the registry's fix-bearing requirement list; no synthetic fix is invented.

Template rows render exactly the `label/check/fix/who` declared in `install.json`;
there is no template-specific step-name or plugin-health convention in the card.
The generic access requirement reads the selected run's signed `ssh-keys`,
`tailnet-join` and `ssh-reachable` outcomes, never re-deriving key or ACL state.
Declared `owner-tailnet-ssh` checks read the signed `ssh-reachable` outcome.
Both also require the existing live provider to remain passed, so expired
local readiness or owner confirmation invalidates historical success.
Missing events remain Pending; template success cannot override them.
Owner fixes are their declared page links;
claim points to the actual signing control. Only the allowlisted
`instance.redeploy` action dispatches the existing human-session install
request; unknown actions remain unavailable, never shell commands.

`POST /auth/api/agents/instances/<instanceId>/install/report` accepts the closed
fields `instanceId`, `template`, `requestId`, `runId`, `step`, `status`, `at`,
`nonce`, `signature`, plus optional `steps` on `fetch:ok` only or terminal access
`observation` (never both). The signature is Ed25519 over the fixed-order JSON tuple
in `install-contract.mjs`, signed by the claimed agent key; no human session or
caller-supplied verification key is accepted. Proofs expire after 60 seconds.
Without `steps`, the existing `imajin.owner-box.install.v1` tuple is unchanged.
With `steps`, the prefix is `imajin.owner-box.install.v2` and the final tuple
element is the normalized list, after `nonce`. Normalization uses manifest
order and step keys `name`, `label`, `check`, `who`, `fix` (omitted when absent);
check keys `kind`, `step`, `maxAgeSeconds`; fix has its single `href` or `action`
key. Both sides use `validateSteps`, so reordered JSON object keys/JSONB cannot
invalidate or bypass the signature. All legacy reports remain readable.
`poll` returns the effective template selection, rendered envelope and
`sshPublicKeys` (canonical OpenSSH public-key strings only). Other
statuses are `started`, `ok`, `failed`, and terminal `deployed`; incomplete,
out-of-order, stale-selection and foreign reports refuse. Exact accepted
nonce/proof retries return the same acknowledgement without another row.

Reports are retained as `instance.install.step` attestations in context
`agent.instance.install`, keyed to the same instance, with the original agent
signature plus a kernel-signed receipt. They are returned as `installEvents`
on the existing owner-only instance detail GET (401 without authentication;
404 for personal context or another owner's instance, and 403 for
admin/member and actingFor contexts). They are observations,
not forged `instance.started` desired-state transitions. A fetch, execution or
report refusal stops install; if the reporting endpoint is reachable the box
signs a `failed` report. An unreachable endpoint cannot acknowledge a failure,
and the box never records a successful local marker in that case.

The systemd timer checks every minute, without re-claiming the existing key.
`installed.json` (0600) records the acknowledged template and request ID.
An unchanged selection performs a signed read and refreshes the existing tailnet
readiness observation when configured: no fetch, script, rendered-file rewrite,
marker rewrite or new install lifecycle record.

### Access observations
The runner emits `tailnet-join` and `ssh-reachable` before fetching the template
when tailnet enrollment is configured, and `ssh-keys` after render. All reuse
`instance.install.step`, the claimed agent signer, and the same deployment
selection/run. `started` means pending; each step then reports `ok` or `failed`.
The three names are reserved from template scripts.

Terminal access reports use `imajin.owner-box.install.v3`: the v1 tuple followed
by the normalized `observation` defined in `access-contract.mjs`. The closed
validator rejects unknown fields and free-text diagnostics. Success shapes:
- `ssh-keys`: `{keyCount, fingerprints}` (deduplicated, sorted SHA256 fingerprints,
  including a zero count). Public key bodies never enter history or script args/env.
- `tailnet-join`: `{joined: true, tag}`. Failure carries only the existing generic
  `{code: "Tailnet readiness unavailable"}`; SSH sync failure is
  `{code: "SSH_KEYS_SYNC_FAILED"}`.
- `ssh-reachable`: `{verification: "owner-confirmed", reachable: true}` only when
  the existing fresh owner confirmation and local readiness both hold. The kernel
  checks that provider again when accepting the signed step. A local SSH banner
  is **not** proof that the owner's device can connect.

Absent confirmation or unreachable SSH emits `ssh-reachable:failed` with
`verification: "owner-confirmed"`, `reachable: false`, and one suggested `rule`:
`{src:["autogroup:member"],dst:[configuredTag],ip:["tcp:22"]}`. It is a suggestion,
not a diagnosis that the policy is definitely wrong: the owner may simply not
have confirmed yet, or sshd may be down. No policy is ever written by Imajin.
An unconfirmed access check does not prevent installing the bot's runtime.
Join failure emits both failing access receipts and stops before fetch.
Configured deployments require both tailnet access steps and successful SSH
key sync; no access state is inferred from `deployed`.

Exact nonce/proof retries append no duplicate; successful same-selection polls
append no install receipts. A redeploy or ref change emits fresh access receipts.
These receipts are history: the card must continue resolving live reachability
from the expiring `owner-tailnet-ssh` provider too, never a historical `ok` alone.

## Profile SSH public keys
Owners manage keys on `/profile/edit` (or `/profile/edit?did=<business DID>`
under that business's verified owner context). The dedicated
`/profile/api/profile/<DID>/ssh-keys` route lists, adds and removes current
keys. Only one OpenSSH Ed25519, ECDSA nistp256/384/521, or RSA 3072–16384-bit
public key is accepted per addition. Options, certificates, private-key-shaped
input and multiple lines refuse; comments are discarded. Signed add/remove
attestations retain history without deleting rows. Only the current set is
projected to profile controls and the installer.

The box pulls current profile keys from the agent's live controllers: its
personal owner (`owner`); for an org-owned agent, its accepted employee
(`employee`) and the org's live owners/admins (`org_owner`, `org_admin`); and
named operators (`runtime_operate`) through existing unexpired, unrevoked
`runtime:operate` grants issued by that owner for this agent (or all targets).
The serving org DID itself is never a controller and contributes no keys.
Removed owner/admin memberships, restricted owner/admin auth-service access,
suspended identities, expired grants, wrong audiences and revoked capabilities
do not contribute keys.

The employee lane requires a bound, unsuspended human with live membership in
the serving org. Removed or missing membership, membership in the wrong org,
a suspended or nonhuman employee, or an unbound employee refuses employee
control immediately. Losing membership or being suspended retains the recorded
employee binding; that history does not confer current control or SSH keys.
No caller-supplied owner/operator list or inbound SSH is accepted.

After render and before template execution, the runner atomically replaces
`/var/lib/imajin-runner/.ssh/authorized_keys` with exactly that deduplicated set,
including an empty file when all keys are removed. Directory/file modes are
0700/0600; symlinks, non-owned paths and invalid/missing key sets refuse rather
than treating a failed lookup as an empty set. Bootstrap keys are not preserved.
Identical contents are not rewritten. Explicit redeploy re-reads the profiles,
so removed keys disappear on the next redeploy, even at the same template ref.
The signed `ssh-keys` step must succeed before the kernel accepts deployment.
This configures keys for the runner account's existing home; it does not open
public port 22, alter the non-login shell, or grant a new interactive access
policy. Tailnet/account admission belongs to the access train.

Under the verified business owner/admin context (`x-acting-as: <business DID>`),
`POST /auth/api/agents/instances/<instanceId>/install` with `{}` requests an
explicit redeploy of the same ref; `{"template":"owner/repo@<full SHA>:path"}`
advances the ref. Repository and template path cannot change. The response is
201 with `{requestId, template}` and a retained node-signed
`instance.install.requested` record naming the real human actor and business.
Any new request ID triggers install even at the same ref. Personal sessions,
ordinary members, delegated agents and another business cannot request it.

Restarts preserve pending approval and do not reclaim an installed identity.
Expiry, a lost exchange response or interruption after the kernel consumed the
claim fails closed. There is deliberately no automatic identity replacement or
second export. An expired unconsumed bootstrap can be retried on a fresh VM
after the pending request expires; preserve the abandoned VM's history. A
consumed/lost identity requires an explicit future recovery ceremony. A crash or
store refusal after the one-time exchange but before the first store commit
also fails closed; it never saves a plaintext recovery key or repeats an export.

The kernel uses existing Tier 0 vault custody and transient in-process
decryption before resealing. This is not zero-custody. Tier 1, suspended
identities, ambiguous/revoked/expired grants and tampered history refuse
delivery. Generic vault fetch and existing provision bundles cannot retrieve
instance agent keys. No new database tables or schema migrations are required.
See the [auth spec](../../apps/kernel/api-spec/auth.yaml) for wire contracts.
