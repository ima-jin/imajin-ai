# Owner-box claim and template install
The first-boot runner claims its identity, then installs the instance's pinned
template. The template owns gateway/plugin/model setup; delegation capabilities
must already be granted. SSH/access provisioning is a separate operation.
The business instance must already exist with target `owner-box`. Discover its
ID under the verified business context at `/auth/api/agents/instances`.

Generate cloud-init from a reviewed checkout (arguments contain public selectors
only), then supply the resulting file as Ubuntu 24.04 VM user-data:

```bash
node deploy/owner-box/cloud-init.mjs https://jin.imajin.ai inst_INSTANCE > /tmp/imajin-cloud-init.yaml
```

Cloud-init bootstraps Node 24.16.0 and OpenClaw 2026.11.6 in the root-owned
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
promise of cryptographic encryption at rest: 2026.11.6 stores values inside
its private SQLite state database. Protect the runner's entire state directory
and disk/backups accordingly. No runner seed is persisted outside that store.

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
`install` are reserved. There must be 1–32 steps. Unknown fields, root/sudo
declarations, traversal and scripts escaping the checkout are refused. This
version deliberately supports only unprivileged OpenClaw templates: cloud-init
does not grant general sudo, root shell access or a Docker socket.

Each invocation receives a clean environment with `HOME` inside the private
runner state directory, `IMAJIN_RENDERED_DIR` pointing to the non-secret
`renderOpenClaw` output, and `IMAJIN_INSTALL_CONTEXT` pointing to JSON containing
`instanceId`, `agentDid`, `ownerDid`, `kernelOrigin`, `stateDir` and `keypair`.
`keypair` is an opaque plugin keypair SecretRef with exactly `source`, `provider`
and `id`: `source` is `store` **or** `exec`, and `provider`/`id` are nonempty
strings naming a configured provider and its resolvable entry. Templates must
accept either source without reading, copying, unsealing or branching on it.
Assign it unchanged to
`plugins.entries.imajin.config.agents.<agentId>.keypair`, set that entry's `did`
to `agentDid` and `actAs` to `ownerDid`, and select it with `gatewayAgent`.
There is no key-file handoff or fallback.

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
`POST /auth/api/agents/instances/<instanceId>/install/report` accepts the closed
fields `instanceId`, `template`, `requestId`, `runId`, `step`, `status`, `at`,
`nonce`, `signature`. The signature is Ed25519 over the fixed-order JSON tuple
in `install-contract.mjs`, signed by the claimed agent key; no human session or
caller-supplied verification key is accepted. Proofs expire after 60 seconds.
`poll` returns the effective template selection and rendered envelope. Other
statuses are `started`, `ok`, `failed`, and terminal `deployed`; incomplete,
out-of-order, stale-selection and foreign reports refuse. Exact accepted
nonce/proof retries return the same acknowledgement without another row.

Reports are retained as `instance.install.step` attestations in context
`agent.instance.install`, keyed to the same instance, with the original agent
signature plus a kernel-signed receipt. They are returned as `installEvents`
on the existing owner-authorized instance detail GET. They are observations,
not forged `instance.started` desired-state transitions. A fetch, execution or
report refusal stops install; if the reporting endpoint is reachable the box
signs a `failed` report. An unreachable endpoint cannot acknowledge a failure,
and the box never records a successful local marker in that case.

The systemd timer checks every minute, without re-claiming the existing key.
`installed.json` (0600) records the acknowledged template and request ID.
An unchanged selection performs one signed read only: no fetch, script,
rendered-file rewrite, marker rewrite or new lifecycle record.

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
