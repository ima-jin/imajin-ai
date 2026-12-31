# Environment configuration

The kernel is one application with path-based services, not a set of independently
running auth/pay/profile servers. The recorded deployment uses Caddy and pm2;
configuration in git is not evidence that a host has been deployed or migrated.
See [deploy posture](ops/DEPLOY-POSTURE.md) and the
[deployment runbook](../deploy/README.md) before changing a host.

## Kernel, apps and internal services

`deploy/ecosystem.dev.config.js` and `deploy/ecosystem.prod.config.js` are the
version-controlled pm2 definitions. The kernel processes are `dev-jin` on port
3000 and `prod-jin` on port 7000. Their cron schedulers are separate processes.
The production file declares only `prod-jin` and `prod-kernel-cron`; independent
apps are not kernel deploy targets or kernel readiness dependencies.

Events, coffee, dykil, links, learn and market run from independently owned
`ima-jin/<app>` repositories and use their own deployment runbooks. Do not add
them back to the kernel's workspace or ecosystem to make setup pass. Web-app port
ranges conventionally use 3xxx for dev, 7xxx for prod, x100-x199 for Imajin apps
and x400-x499 for client apps. Events retains its 3006/7006 assignment.

Corpus is an internal HTTP daemon, not a public subdomain service. Dev corpus
is recorded on the kernel host at 8013; production corpus runs on gx10 at 8003
and is absent from the kernel production ecosystem. Set `CORPUS_SERVICE_URL` to
the reachable private address; localhost is only correct when colocated. Keep
credential-bearing internal HTTP private or use TLS. Corpus owns its SQLite
store, registry-owner-DID partitioning and GitHub OAuth connector integration;
see [its runbook](../apps/corpus/README.md).

Run one corpus writer per store. Per-source schedules are persisted and edited
on `/auth/corpus`, not through new interval environment variables. Before enabling
the public GitHub hook, seal its configured secret via the existing vault
import/provision approval rail with purpose `corpus.github-webhook` and corpus's
registered bootstrap DID as consumer. `CORPUS_GITHUB_WEBHOOK_SECRET` is an
in-memory result label, not an env setting. The bootstrap service also needs
each source owner's explicit `corpus:write` grant; no operator-session fallback
exists. Expose the kernel relay, never the private daemon listener.

GPU services belong to [ima-jin/imajin-ml](https://github.com/ima-jin/imajin-ml),
not the kernel ecosystem. Resolve actual host/model configuration there instead
of relying on a copied LAN address or model inventory in this guide.

## Owner-box runtime configuration

The read-only Tailscale connector is separate from sealed box enrollment.
Use the connector's write-only OAuth controls and explicit opted-in device tags,
never a personal API token or node credential. Inventory sync uses signed
webhooks plus a fifteen-minute polling backstop; after three missed intervals
it reports stale, immediately so on revoke. Device presence and freshness are
not deployment or ingress authority. See the [Tailscale spec](https://jin.imajin.ai/tailscale/api/spec).

Warp `host` is a per-dispatch exact worker selector, independent of the
environment ID or image. A direct human owner/org-admin registers allowed IDs
under the effective principal through the [Warp contract](https://jin.imajin.ai/warp/api/spec);
there is no environment-variable host override or hosted retry on refusal.
Provider permissions and actual host ownership still need independent verification.
The [image runbook](../infra/warp/README.md) separately owns prewarmed toolchain,
store and image-visibility setup; no image rollout is implied by source support.

Business owner-box runtime bootstrap is separate from the kernel ecosystem and
Local bundle installer. Its [runbook](../deploy/owner-box/README.md) owns the
checksum-pinned tooling, non-root runner, private state and systemd timer.
Tailnet enrollment is sealed through the owner control before claim approval,
never supplied as an environment variable or copied into cloud-init. Profile
SSH public keys arrive through the authenticated install selection; they are not
a node-wide authorized-key environment setting. These contracts do not establish
that any host is deployed, interactive SSH works, or a template has chat access.

Provision-record staff workspaces are separate from owner-box template execution:
they record a full source commit, path and the verified owner's GitHub OAuth
connector, with no new environment secret or node-token fallback. Manifest-owned
instructions/skills and staff-owned continuity follow the
[workspace contract](../deploy/openclaw/README.md#staff-workspace-pinned-artifact-owned-templates).
An explicit `memoryEmbeddings` connector/model choice uses the existing
agent-mode passthrough and budget; do not add provider keys or static JWT headers
to box config/environment. Plugin capabilities and keyword fallback are described
in [first boot](agents/openclaw-first-boot.md).

OpenClaw notification wakes use an effective-owner vault grant and an
agent-bound local store reference, not a new shared environment secret.
Run the plugin's `seal-wake` command as the gateway user/profile, then launch
through the generated wrapper. Core's whole env-template token is populated
only in that child environment from the exact sealed store entry; it is not
a hand-set environment credential or a rendered SecretRef object.
Do not persist the hook bearer in box configuration or shell startup files.
See [first boot](agents/openclaw-first-boot.md#notification-wakes) for runtime
setup; a workspace-only refresh does not install hooks.

Keep `hooks.defaultSessionKey` and both notification targets at `agent:main:main`,
with exactly `agent:main:main` and `agent:main:imajin-peer:` as allowed prefixes.
Main-only pinned bundles fail verification before apply; workspace refresh does
not install runtime hooks. Verify actual supervised startup as well as config
validation. Generated `mcp.servers.imajin` is disabled and credential-free; no
environment token or org toggle repairs the still-blocked runtime caller binding.
See the [MCP runbook](ops/openclaw-mcp.md) for isolated-agent OAuth requirements.

GitHub ordinary-command delivery uses the plugin's non-secret `githubLocalChannel`
selection and root-owned `/etc/imajin/github-box/channel.json` (0640,
`imajin-infer` group), outside updater replacement paths. The optional
`INFER_PROXY_GITHUB_CHANNEL_CONFIG` points to a non-secret alternative file, never
a token. Use actual numeric agent/plugin/service UIDs, the same Linux host network
namespace and readable `/proc/net/tcp` evidence; separate OS users/services for
untrusted agents. No JWT belongs in the gateway or command environment.
The [GitHub runbook](agents/github-git-read-proxy.md#producers-and-the-private-local-channel)
owns channel fields, UID gates, routing and rollout. Source support is not
proof of installation on a host.

The trusted `deploy/github-box/setup.sh` writes that channel file using the actual
agent UID and installed passthrough service user (or explicit `--bridge-uid`),
and installs an agent-readable runbook at
`/usr/share/imajin/docs/github-git-read-proxy.md`. Identical reruns preserve the
file; differing/malformed content needs deliberate `--replace`, never a symlink
bypass. Setup supplies no grants, self-consent or plugin configuration, and does
not restart inference; follow its remaining steps to start the plugin listener.

## Database isolation

Org provisions store a nullable human employee binding with versioned acceptance.
Apply the ordinary employee-binding/acceptance, speaker-attribution and retained
notification-attempt migrations through the reviewed runner. Legacy null bindings
remain unchanged. Pending assignments stay suspended until employee acceptance;
controller and SSH authority are evaluated live, not from an environment owner
override. The [generated schema summary](db/schema-summary.md) describes the active
baseline and successors; it is not evidence a particular database applied them.

Use a separate database and credential per environment. The recorded kernel
names are `imajin_dev` and `imajin_prod`. Standalone applications own their
schemas and may have their own databases; sharing a server does not authorize
cross-owner reads. See [migration ownership](../migrations/OWNERSHIP.md).

Set `DATABASE_URL` through protected local configuration, not source or commands
containing a password. For remote development, use an authorized SSH tunnel and
a dedicated development database. Do not point a local test runner at production.
The shared `@imajin/db` client bounds pools, acquisition and statement deadlines.
`DB_POOL_MAX` defaults to 1 and accepts only integer strings 1–5. PM2 maps
`KERNEL_DB_POOL_MAX` (default 5) to the listener and `KERNEL_CRON_DB_POOL_MAX`
(default 1) to cron; a direct listener needs its explicit allocation. The
[connection budget](ops/postgres-connection-budget.md) counts the independent
reaper, diagnostic sockets, builds, maintenance and both environments. Its 62/97 fleet target is
not proof that old deployed apps already enforce shared policy. Vault-initialized
consumers use the server-only entry and explicit URL/allocation, never an
environment-secret fallback; browser consumers use the separate pure client entry.
Liveness probes use that same pool. Defaults and `DB_*` overrides are in the
[database deadline runbook](../deploy/README.md#database-deadlines-and-pool-stall-reproduction).

The five-socket listener reserves three foreground slots and admits at most two
background queries, one per named lane, before driver checkout. Lane/PID hold
diagnostics use a separate budgeted socket and digest-only query fingerprints.
Keep a nonzero acquire deadline of at least 2ms; one-slot processes admit no
background DB work. The connection-budget runbook owns retry/hold bounds.

Both kernel health modes expose `pool: {max, inFlight, oldestCheckoutMs}`.
They also expose process-local `requiredVault: {ready, pending}` and return 503
while registered required loads are unavailable. Failed boot loads retry
single-flight with capped backoff until recovery, without health-triggered secret
fetch/ack. Authenticated act-as stays not-ready (503), never a personal fallback
or false membership denial. See [reboot ordering](../deploy/README.md#reboot-ordering-and-required-vault-credentials).
`DB_POOL_CHECKOUT_THRESHOLD_MS` defaults to 300000 ms; an age strictly above it
returns 503, while 0 disables this signal only. It measures caller-visible work,
including acquisition/response wait, not backend socket occupancy: caller
deadlines remove entries even if a driver slot remains stuck. Keep the independent
pool probe and reaper; `prepare:false` is not a stuck-slot recovery mechanism.
See the [DB package](../packages/db/README.md) for metric limits.

Kernel-owned listeners always use the DB-aware kernel liveness path. Independent
HTTP listeners opt in through their ecosystem entry's `LIVENESS_PATH`, a
loopback-relative path such as `/health`; undeclared apps and portless workers
are not HTTP-probed or restarted by the watchdog. Approved environment-specific
kernel provisioning writes an independent vault-generated ops-events credential
to `~/.config/imajin/pm2-ops-events-key.<scope>` (0600). Deploy and cron read that
same protected file, not a bootstrap key, kernel env file or kernel-wide key.
`IMAJIN_LIVENESS_CREDENTIAL_FILE` overrides only the path and must match in both.
`PM2_ALERT_WEBHOOK_FILE` selects the protected fallback webhook file.
Pending receipts remain visible warnings, not health failures; do not clear them.
See [liveness operations](ops/DEPLOY-POSTURE.md#health-checks-and-liveness) for
route-only custody, rotation and delivery limits.

Use root SQL migrations through `scripts/migrate.mjs` or `scripts/migrate.sh`.
Never use `drizzle-kit push`, reset a deployed database or delete migration rows.
A fresh kernel uses the generated kernel baseline and post-cut files; existing
DBs adopt it through the [baseline procedure](../migrations/BASELINE.md).

## Configuration sources

Public cumulative usage publication is off by default. The server-only
`USAGE_COST_TO_DATE_ENABLED=true` flag is insufficient on its own: reviewed
`apps/kernel/src/lib/usage/cost-coverage.json` must record a green coverage
audit, its HTTPS evidence link, the exact public principal DID and an audit
timestamp after all four recorded dependency merges. The committed report is
blocked; the sandbox has no ledger database access and cannot certify coverage.
Before changing it, rerun the operator's agent-cost coverage audit against the
intended environment: Warp terminal-run coverage and joins, gateway loops and
turn coverage (at least 95% joined), 24-hour warning absence, and provider-billed
ingest/reconciliation. Link the evidence in the enabling PR. Do not infer green
from merged code, emitter-health telemetry, a zero total or unit tests.
After review and deployment, set the flag in protected runtime configuration.
The endpoint remains 404 for every other DID regardless of session or acting-as.
See the usage spec for the aggregate signature and offline verification command.

Each running service owns an untracked `.env.local` and a checked-in
`.env.example`. Example files contain variable names, safe defaults and policy,
never credentials. Use environment-derived URLs, not hardcoded service hosts.

- `APP_URL` is the kernel's runtime public origin for browser redirects.
- Channel-link approval redirects use `APP_URL`, then `NEXT_PUBLIC_BASE_URL`,
  then the request origin for direct local use. Forwarded host/proto headers do
  not select it: configure the public origin behind Caddy. Return paths stay
  sanitized and same-origin; no change to consent or acting-identity checks.
- `AUTH_SERVICE_URL`, `PAY_SERVICE_URL`, `PROFILE_SERVICE_URL` and similar server
  URLs address kernel service prefixes on the configured origin.
- `NEXT_PUBLIC_*` values are browser-visible and may be built into assets; they
  must never carry secret material. Local setup uses the consolidated kernel.
- `SESSION_COOKIE_SCOPE` defaults to host-only. Same-origin path-proxied apps
  still require the documented [cookie isolation](security/cookie-isolation.md)
  controls; a host-only cookie is not path isolation.

Registered-app integrations discover wire contracts through the owning service's
live spec, such as [auth](https://jin.imajin.ai/auth/api/spec),
[connections](https://jin.imajin.ai/connections/api/spec) or
[pay](https://jin.imajin.ai/pay/api/spec). A spec link is not authorization.

## Environment validation

### DFOS relay authority

`RELAY_GOSSIP_PAUSED_PEERS` is a comma-separated runtime list of peer URLs;
unset defaults to `https://relay.dfos.com`, including persisted push-enabled
peers. Explicitly empty resumes that default only after operator approval and
environment restart; the stored push flag must still permit gossip.
Read-through, sync, cursors and local writes remain independent. Keep credentials
out of this setting and follow [relay recovery](ops/dfos-relay-recovery.md).

[`deploy/caddy/registry.caddy`](../deploy/caddy/registry.caddy) is the source of
truth for `registry.imajin.ai` and `dev-registry.imajin.ai`. It is a fragment
applied into `/etc/caddy/Caddyfile`, not a standalone config: the `access_log`
snippet it imports is defined at the top of that server file. Replace only
these two host blocks, preserving the shared snippet and other hosts; run
`caddy validate --config /etc/caddy/Caddyfile` and, only on success,
`systemctl reload caddy`. Applying the fragment is an operator action, not CI.

Both hosts serve `/relay`, `/relay/` and `/relay/*` directly, without a redirect
hop (dev proxies to localhost:3000; prod to localhost:7000). The exact `/relay/`
rewrite avoids Next's trailing-slash redirect and preserves the query string.
Non-relay paths retain the permanent redirect to the corresponding
`(dev-)jin.imajin.ai/registry` path; the old `/registry/relay` mount remains.

After merge, run `bash scripts/check-registry-relay.sh` (requires Bash, curl
and Node, no credentials) or pass one or both registry HTTPS origins as arguments.
It checks unauthenticated GET/POST `/relay/operations` without following redirects,
the root and trailing-slash relay paths, well-known/OpenAPI advertisements,
the non-relay 301 destination, and the legacy jin mount. A 401 on the empty
POST is expected: it proves the write reached the kernel without admitting it.
Self-URLs must use the registry authority; `https://relay.dfos.com` in `peers`
is an upstream peer, not a self-URL. No signed-in or acting-as identity is used.

`RELAY_AUTHORITY` is the relay's configured API-AUTH `host[:port]`, without a
scheme, path or trailing slash. Hosted pm2 environments set
`dev-registry.imajin.ai` (dev) and `registry.imajin.ai` (prod); local development
uses `localhost:3000`. It is read at relay construction, never from `Host`,
`X-Forwarded-Host` or the request URL. Restart the kernel after changing it.
An unset authority leaves upstream API-AUTH routes unavailable (503).

The canonical relay serves `/openapi.json` and advertises it in
`/.well-known/dfos-relay`. Reads also remain available through
`/registry/relay/*` on the kernel origin. API-AUTH proofs on either mount must
name the canonical configured authority; a proof for `jin.imajin.ai` is not
accepted in place of `registry.imajin.ai` (likewise dev). Operation ingestion
retains the single compatibility gate, not a second API-AUTH check:
DFOS JWTs bind to the relay DID and require a live `relay.peer` attestation;
Imajin Bearer/session credentials remain accepted. See the
[admission contract](relay-dfos-peer-admission.md#dfos-055-one-operation-write-gate).

`scripts/check-env.ts` runs before builds and checks `.env.local` against
`.env.example`. A missing required variable fails. A missing entire file is a
hard error for an ecosystem deploy target; an undeployed workspace is a warning.
Standalone repositories validate their configuration themselves.

Place an annotation immediately above a variable to describe its handling:

- `# optional`: absence is a grouped warning, not an error.
- `# vault-sourced: <reason>`: absence is expected; a hand-set value warns that
  it is deprecated and must be removed only after coordinated rotation/adoption.
- `# deprecated: <reason>`: absence is expected; presence warns with that reason.
- No annotation: the variable is required.

## Vault path and bootstrap

`VAULT_PATH` belongs in the pm2 ecosystem environment, not `.env.local`.
Dev uses `~/.imajin/vault.dev.json`; prod uses `~/.imajin/vault.prod.json`.
The runtime expands the leading tilde. Production refuses an unset path or a
configured missing vault; an empty production vault degrades health.

`scripts/check-vault-path-consistency.mjs` compares ecosystem, provisioning env
and the running kernel's path before deploy. A mismatch fails; a redundant
matching `.env.local` value warns. This prevents provisioning into one vault
while the kernel reads another. It reads path metadata, not vault contents.

For a genuinely new vault only, `VAULT_ALLOW_BOOTSTRAP=1` explicitly permits the
missing file and warns until the first seal creates it. Remove that permission
once the file exists. Do not enable it to silence a missing production vault.
Health reports status, path, entry count and bootstrap metadata, never values.

## Service identities and internal secrets

`provision-service-bootstrap.mjs` discovers required service bootstrap pairs from
`.env.example`, then ensures the appropriate vault grant after migrations and
before check-env. Both keys present are preserved; a half-present/empty pair
fails rather than overwriting identity. Neither key is printed.

For in-repo services use `--all` or a service name; standalone checkouts use
`--app <slug>` or `--service-dir <path>`. A standalone `.env.local` must already
exist. `--dry-run` checks configuration and imports without minting, writing,
granting or contacting the database. Production provisioning remains behind the
existing deployment reviewer gate.

Single-consumer generated internal secrets are purpose-bound, vault-held and
resolved in memory. Initial generation is automatic; replacement/revocation
needs the documented operator authority. Shared credentials need explicit grants
to each external consumer, using that consumer's existing bootstrap identity.
`ATTESTATION_INTERNAL_API_KEY` is vault-only; a hand-set env value is ignored.
A missing vault credential fails closed instead of creating a shared-key fallback.

The cron scheduler fetches purpose `kernel.cron-secret` with its
`KERNEL_CRON_VAULT_BOOTSTRAP_*` identity; there is no `CRON_SECRET` env variable.
Use the existing provisioning/rotation controls, not a copied bearer token.
For node-root or internal-secret rotation, follow the
[key roles and rotation runbook](security/node-key-roles-and-rotation.md).

## Internal-secret replacement and service bootstrap operations

A single-consumer generated secret is self-granted to the node by purpose and
resolved with `getInternalSecret`. Initial generation records metadata/hash, not
bytes. Human countersignature is needed to import, replace or revoke, not to
create the first internal value. Granting a shared value to corpus is a separate
operator action through `grantInternalSecretTo`, reusing the existing wrapped
material rather than generating a second value. Corpus resolves the current
purpose grant on each boot with its existing bootstrap identity and sends a
deferred acknowledgement on first use.

`rotateInternalSecret` keeps the purpose, replaces the self-grant and reissues
external grantees with their terms. `revokeInternalSecret` withdraws the self-grant
and its provisioning lookup together; the next lookup generates a fresh value.
External grantees are not silently changed by that revoke: re-grant or revoke
each explicitly, and heed the logged stale-grantee error. Tier 1 refuses node
self-replacement before writing. Other running processes keep cached values until
restart. These supported operations are not permission to delete DB rows by hand.

For provisioning, use plain Node's ESM entry point with the kernel's protected
env file and the intended `--env dev|prod` ecosystem. Do not invoke it through a
CommonJS-transpiling wrapper. Choose exactly one of `--all`, a service name,
`--app <slug>` or `--service-dir <path>`. `--app` resolves a one-segment slug next
to the kernel checkout; a standalone checkout must declare its required bootstrap
pair in `.env.example` and already have `.env.local`.

Optional bootstrap pairs and undeployed in-repo services without env files are
skipped. Both absent keys cause an in-process mint, identity registration and
atomic mode-0600 file installation; both present nonempty keys are preserved.
An incomplete/empty pair fails without replacement. Every existing or newly
minted pair has its required grant ensured idempotently, so a write/grant
interruption can be retried. A standalone service receives the attestation key,
never the kernel cron secret merely because of its directory name. Restart its
owned process after provisioning so it fetches the value in memory.

The output contains service, DID, existing/minted status and grant id only,
never private material. `--dry-run` validates file pairs and loads the modules a
real run uses without a database call, mint, file write or grant. Local setup
runs provisioning after migrations; normal deploy runs it before check-env and
restart, behind the existing production reviewer gate.

Cron routes return 503 with a warning when their vault secret is unavailable and
401 for the wrong bearer. A missing scheduler identity/grant fails provisioning;
repair the vault/identity, not an invented CRON_SECRET env value. Each scheduler
uses its own environment's cron grant and records its first-use acknowledgement.

The recorded standalone web-app port pairs are coffee 3100/7100, dykil 3101/7101,
links 3102/7102, learn 3103/7103 and market 3104/7104, with their corresponding
path prefixes. They remain app-repository responsibilities, not kernel workspace
entries or live-host evidence. Configuration paths and actual process ownership
must be checked against those owned runbooks before a host change.
Fixready (3400/7400), karaoke (3401/7401) and scorecard (3402/7402) are also
independently owned apps, not entries in the kernel production ecosystem.
Their production PM2 entries and deploy procedures live in
[imajin-fixready](https://github.com/ima-jin/imajin-fixready/blob/main/DEPLOY.md),
[imajin-karaoke](https://github.com/ima-jin/imajin-karaoke/blob/main/DEPLOY.md) and
[imajin-scorecard](https://github.com/ima-jin/imajin-scorecard/blob/main/DEPLOY.md).
They own database names, credentials and deployment; do not treat this port
convention as a shared-database access grant.

Common public settings include `NEXT_PUBLIC_DOMAIN`, `NEXT_PUBLIC_BASE_URL` and
`NEXT_PUBLIC_SERVICE_PREFIX`. `APP_URL` is an origin, not a path. `VAULT_PATH`
comes from the ecosystem environment and overrides an env-file value in pm2;
provisioning must resolve the same file. Without an explicit path in nonproduction
local development, `~/.imajin/vault.json` can bootstrap implicitly; production
requires the configured per-environment path. Health exposes only vault status,
path, entry count, last-loaded time and bootstrap state, never field names/values.

## App-owned secrets and restarts

Provider-billed usage uses separate vault-held billing credentials and live
`warp:billing`/`moonshot:billing` grants, not dispatch/inference keys or new
environment knobs. Vendor eligibility/reporting and publication delays still
apply. Direct gateway usage additionally needs the compatible plugin and explicit
`openclaw-hooks` emitter registration; source presence does not enable it.
See [cost reporting](DEVELOPER.md#incurred-only-cost-reports) before comparing
incurred observations, billed statements and emitter health.

Apps declare secret names/kinds in `imajin.app.json`. Manifest sync adds slots
only. Random values require signed Generate; existing/operator-supplied strings
need masked Set and a separate human countersignature. Pending staging is not a
grant. `createVaultBoot` loads approved values into typed server-only memory
before dynamic DB/server imports; never backfill them into `process.env`.

Adoption is per app/environment, not automatic. Do not remove a required env value
until its consumer has adopted vault boot, has approved usable material and has
passed a coordinated restart. A vault rotation does not change a provider account;
running processes retain loaded values, and rotating session secrets can log users
out. See the [author](app-self-secrets-author.md) and
[operator](app-self-secrets-operator.md) guides for adoption inventory.

Pay callers use scoped app-service tokens, not a shared pay API key. Approve
only required service scopes; pledge setup also requires the user's own session
and later charges must reference its recorded setup. Topups are pending rail
payments, not direct caller-supplied credits. Check the live pay spec.

## Deployment boundaries

Use the reviewed Release and deploy workflows, not `git pull` on a production
host. The [vault SSH action](deploy/vault-ssh-deploy.md) uses ephemeral job keys
and OIDC with separately installed host trust. The
[inference updater](../deploy/infer-passthrough/README.md) has its own protected
runtime configuration and exact-SHA production-evidence checks. Those runbooks
describe supported procedures, not proof that a particular host is configured.
