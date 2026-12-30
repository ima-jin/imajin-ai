# Kernel deployment

The tracked ecosystem files are the source of truth for in-repo PM2 definitions. Workflow source is not a claim that a live host matches it. [Deploy posture](../docs/ops/DEPLOY-POSTURE.md) explains the workflow order and evidence; [environment configuration](../docs/ENVIRONMENTS.md) owns ports, domains and variable placement.

## HTTP liveness watchdog
**Installation is an operator action after the reviewed kernel deployment.** PM2 `online` proves a process exists, not that HTTP answers.
`deploy/liveness-probe.mjs` checks kernel-owned HTTP listeners and independently
owned listeners that declare `env.LIVENESS_PATH` in the selected tracked
ecosystem config. Portless workers and undeclared independent apps are excluded;
this is not a heartbeat for background jobs. Reconcile any extra live PM2 app
into the tracked config before enabling it. No SSH, timer installation or
live restart is part of this change.

Policy: a **5s total HTTP deadline**, **3 consecutive failures**, **15s between
completed sweeps**, **90s grace for an observed PID's startup**, and a persistent
**5-minute restart cooldown per app**. Success resets that app's streak.
Only 2xx is healthy. A zero/missing PM2 PID stays stopped; an unavailable PID
query is logged without restarting anything. Slow checks never overlap.
The probe runs as `jin` with the same `PM2_HOME` as the apps, and invokes only
`pm2 pid <name>` / `pm2 restart <name>` with argument arrays, never a shell,
`jlist` (which includes secrets), `all`, or `--update-env`.

Kernel-owned targets use `http://127.0.0.1:<port>/api/health?liveness=1`;
the kernel ecosystem working directory defines that ownership, and an
alternative declaration cannot override it. Other HTTP listeners opt in with a
loopback-relative absolute `LIVENESS_PATH`, such as `/health`, never a full URL.
They are probed at that declared path. No declaration means no HTTP probe,
restart, failure counter or receipt for that independent app.
For the kernel, this query checks **the same shared pool with SELECT 1**,
bounded to **1.5 seconds**, cancelling the query on timeout. A full/wedged pool
returns 503 rather than a false process-only 200. No separate connection can
mask pool exhaustion. The route also checks process-local required-vault-load
readiness (no vault I/O, registry or HTTP fan-out); an unloaded required
credential returns 503 even after the DB pool itself recovers.
`/api/health` without the query retains its aggregate readiness
contract. Restarting the kernel for a sibling's readiness failure would amplify
an outage; do not point this watchdog at aggregate readiness.

Restart attempts are saved **before** the command in
`~/.imajin/liveness/{dev,prod}.json`. That file also retains counters, cooldowns
and an ops-event outbox. Writes use an atomic rename; a per-environment lock
prevents two probes racing. SIGTERM/SIGINT finish the current bounded sweep,
then remove the lock. After SIGKILL/host failure, the next probe reclaims the
lock when its recorded PID is provably absent. An empty or unparseable owner
expires after three probe intervals (45 seconds), allowing recovery when a
process died between exclusive creation and writing its PID. Fresh ownerless
locks, live PIDs of any age, permission-denied lookups and locks whose metadata
changes during verification fail closed. Recovery is serialized by an exclusive `.lock.recovery` file;
an interrupted recovery fails closed and names the lock in the diagnostic.
Inspect ownership before removing a leftover recovery marker;
**never discard the state/outbox** to restart the probe.
Archive old delivered history under operator control rather than deleting it.
On state load, counters and pending receipts for retired targets are pruned;
delivered receipt history and pending receipts for current targets remain.

The outbox delivers (at most five pending receipts per sweep) to
`/jin/api/internal/ops-events` on that environment's kernel, authenticated with
the existing `AUTH_INTERNAL_API_KEY` loaded from the protected kernel env file.
No secret is printed or passed as a CLI value. Failed delivery remains queued
across probe/kernel restarts; 200 acknowledges an idempotent transaction that
writes both a node-signed `ops.liveness.restart` attestation and its Record event.
A crash between command and result leaves an honest `requested` receipt, not
an invented success. `restarted` means the PM2 command succeeded; the next
health check independently proves recovery.

The recipient is the node's **server-configured `nodeOperatorDid`**, not a DID
supplied by the probe. Confirm it is Ryan's operator identity (or the correct
operator organization) before enabling. Receipts appear in that identity's
**`/jin` → Record**, action `ops.liveness.restart`; org context uses normal
validated acting-as access. Personal/other-org Records never inherit them.
The kernel does **not** message Telegram. A gateway may consume/escalate these
ops events; delivery to an offline kernel is necessarily delayed until it can
record them. Probe stderr/journal plus the persistent outbox are the offline
operator evidence.

Operator steps (repeat for dev/prod, do not execute from an agent run):

1. Deploy this code through the normal reviewed release/deploy pipeline.
   Verify `GET /api/health?liveness=1` answers within 2s with `database: true`;
   verify each selected listener implements its configured path. A 404 is a
   configuration failure; unrelated undeclared apps must remain unselected.
2. Check the appropriate kernel env file contains the existing internal key
   without displaying it, and that node metadata has the intended operator DID.
3. From `/home/jin/prod/imajin-ai`, inspect safely with
   `node deploy/liveness-probe.mjs --env prod --once --dry-run`.
   Dry-run is the default and never restarts or sends a real receipt. It does
   persist observations. Do not run a second copy alongside an active daemon.
4. Verify `/usr/bin/node`, `User=jin`, both `/home/jin/{dev,prod}/imajin-ai`
   repository/env paths, and `PM2_HOME=/home/jin/.pm2`. After review, run the
   following exact, idempotent operator commands **on the host** (never from
   an agent run). Install from the reviewed production checkout after both
   environments carry the DB-aware health route:

   ```bash
   sudo install -m 0644 /home/jin/prod/imajin-ai/deploy/imajin-liveness@.service /etc/systemd/system/imajin-liveness@.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now imajin-liveness@dev.service imajin-liveness@prod.service
   sudo systemctl is-enabled imajin-liveness@dev.service imajin-liveness@prod.service
   sudo systemctl is-active imajin-liveness@dev.service imajin-liveness@prod.service
   sudo journalctl -u imajin-liveness@dev.service -u imajin-liveness@prod.service --since '5 minutes ago' --no-pager
   ```

   Both `is-enabled` and `is-active` must report two successful units; zero
   installed units is **not** completion. Repeating install/enable is safe.
   For an already-running unit after a future reviewed code/unit update,
   restart only the two watchdog instances with
   `sudo systemctl restart imajin-liveness@dev.service imajin-liveness@prod.service`.
   This is not a PM2 application restart. The unit explicitly passes
   `--execute`; there is no automatic deploy hook.
5. Inspect the journal and `/jin` Record. Test a **stub**, never deliberately
   block production: `pnpm --silent test:agent scripts/__tests__/liveness-probe.test.mjs`.
   It withholds real HTTP responses and uses a stubbed restart command to
   restore health, then verifies the receipt. No PM2 command is executed.
6. To disable, stop the appropriate watchdog unit. PM2 apps remain untouched.
   Keep state/outbox so pending alerts and cooldowns survive re-enabling.

## Reboot ordering and required vault credentials

PM2 resurrection can start the kernel before PostgreSQL is accepting queries.
The kernel awaits one vault-secret load attempt, then retries failed required
loads in the background after **1, 2, 4, 8, 16, then at most 30 seconds**
between attempts, until successful. Attempts are single-flight per
process/credential, use the existing bounded DB/HTTP transports, and log a
secret-free retry diagnostic.
Boot does not wait forever silently; `/api/health` and
`/api/health?liveness=1` return **503** with `requiredVault.ready: false`
while required loads are pending. Health checks never fetch or acknowledge a
secret. The watchdog's existing grace/cooldown remains unchanged.

Act-as stays fail-closed while `ATTESTATION_INTERNAL_API_KEY` is unloaded:
authenticated act-as requests receive **503 not-ready**, not a misleading
403 membership denial. Personal requests that need no act-as validation
retain their existing behavior. Server components receive a
`VaultNotReadyError` rather than silently substituting personal identity.
Successful retry restores act-as without a manual PM2 restart or vault event;
vault update/rotation events also refresh the in-memory handoff.
Userspace `bootstrapInternalApiKey` uses the same retry mechanism.

Ordering the host's PM2 startup unit after `postgresql.service` (or the
actual PostgreSQL instance unit, e.g. `postgresql@16-main.service`) is optional
defense in depth, not a correctness requirement or a restart runbook. Unit
ordering alone does not prove DB readiness. Any host unit change is a separate
reviewed operator action; no live server changes are part of this fix.
If readiness stays red, inspect the retry diagnostic and existing provisioning
configuration without printing credentials; automatic retry never bypasses
grant validation or replaces a rejected credential with an environment value.

Regression coverage (no live DB/PM2): run
`pnpm --silent test:agent packages/auth/tests/vault-load-retry.test.ts packages/auth/tests/internal-post.test.ts apps/kernel/src/lib/auth/__tests__/provide-vault-internal-api-key.test.ts apps/kernel/app/api/health/__tests__/route.test.ts`.

## Authentication deadlines

Kernel boot injects in-process JWT verification and current-identity lookup; infrastructure packages do not import kernel code. Standalone corpus and broker consumers use HTTP. Remaining auth and WebSocket HTTP calls share a five-second headers-and-body deadline without retry. Incoming request timeout alone does not bound an outbound response-header wait.

Internal diagnostics include only safe cause code, target path and duration, never cookies, credential headers, query strings or raw upstream errors. The real-network reproduction is `packages/auth/tests/session-stall-repro.test.ts`; it uses ephemeral test material, not real sessions or databases. Server Action reference noise is a separate failure class.

- `UND_ERR_HEADERS_TIMEOUT` identifies an outbound response-header stall in `packages/auth/src/internal-fetch.cjs`; the receiving server's request timeout does not bound that wait.
- `REPRO_DEFAULT_HEADERS=1` enables the optional native-header-timeout diagnostic in the real-network repro; it can wait about five minutes and is not the bounded-pass criterion.

## Database deadlines and pool-stall reproduction

The shared `@imajin/db` client retains `max: 10`, `idle_timeout: 20` and
`connect_timeout: 10`. Its process-global singleton makes Next's separate
bundles and the DB liveness check use the same pool. Each new connection supplies PostgreSQL
`statement_timeout=30000` and `idle_in_transaction_session_timeout=60000`
startup parameters. Runtime settings (milliseconds, non-negative integers):

- `DB_STATEMENT_TIMEOUT_MS`: default 30000, server statement execution.
- `DB_IDLE_TRANSACTION_TIMEOUT_MS`: default 60000, server idle-in-transaction.
- `DB_ACQUIRE_TIMEOUT_MS`: default 10000, queued queries/reservations/transactions.
- `DB_QUERY_TIMEOUT_MS`: default 40000, total client query response/transaction
  callback deadline, including checkout for queries.

Timed-out queries are cancelled, including removal of still-queued work.
Reservations arriving late are released; transaction callbacks never start
after a checkout timeout. A callback deadline forces rollback and rejects the
caller without waiting indefinitely for its transport. Never await same-kernel
HTTP or non-DB work inside a transaction. Stage external work before checkout
or deliver only after commit. Query cancellation is best-effort when the
transport is broken; the DB-aware watchdog is the recovery backstop.
Broker consent notifications now insert on the dedupe transaction's own
connection and deliver after commit. Relay operations originating inside a
transaction (including signed-mail audit) queue until the outermost commit;
rollback/timeout drops the queued delivery. Savepoints merge into their parent.
An autocommit/COMMIT timeout does not prove that a write was not applied:
do not automatically retry value-moving writes after an ambiguous response.

**Explicit opt-outs:** a dedicated long-running worker may set the relevant
`DB_*_TIMEOUT_MS=0` (or a larger bound) only in that worker's environment, never
the HTTP kernel environment. No kernel request path opts out. The migration
runner `scripts/migrate.mjs` uses its own direct postgres client, not the shared
runtime client, and therefore deliberately retains migration-specific policy.
The companion `0237_database_runtime_bounds.sql` is idempotent `SELECT 1`:
no role/database-wide timeout is changed and no rows are rewritten/deleted.

Local-only real PostgreSQL repro: start a disposable Postgres with a loopback
port and **database `imajin_runtime_repro`**, set `DB_BOUNDS_REPRO_URL` in the
environment, then run `pnpm exec tsx scripts/repro-db-pool-stall.ts`.
The script refuses non-loopback or other database targets. It holds all ten
pool connections, asserts bounded query failure, serves the actual shared
DB liveness check, and exercises the watchdog with a **fake exact-app restart**
that releases those connections. It proves recovery, receipt delivery and
cooldown without invoking PM2, systemd, or any production endpoint.

## Configuration and deployment

Registry-host Caddy routing is tracked in [`caddy/registry.caddy`](caddy/registry.caddy).
It is a fragment of the server Caddyfile, not a standalone config; see the
[relay routing and operator procedure](../docs/ENVIRONMENTS.md#dfos-relay-authority).

| Tracked file | Environment path | Kernel port |
|---|---|---|
| `ecosystem.dev.config.js` | `~/dev/ecosystem.config.js` | 3000 |
| `ecosystem.prod.config.js` | `~/prod/ecosystem.config.js` | 7000 |

Edit the tracked config through a reviewed PR. The deploy workflows copy it into place before builds and reconcile processes from that file; do not hand-edit a live config without recording the change here.

Production deployment follows Release dispatch, reviewed release PR, automatic tag/deploy dispatch and the existing production approval. Redeploy an approved ref through that workflow. Do not create tags by hand, bypass approval or use a manual production pull.

The release PR is opened automatically by a scoped GitHub App token, also used for the branch push; its `pull_request` event starts CI. Ryan provisions the App on `imajin-ai` only with Contents and Pull requests read/write permissions, the Actions variable `RELEASE_APP_ID` and Actions secret `RELEASE_APP_PRIVATE_KEY`. Keep the Actions PR-creation setting OFF. See [release setup](../docs/npm-publishing.md#cutting-a-release); do not open the PR by hand or substitute a PAT.

## Kernel environment loading

The standalone kernel runs through Node with `--env-file` pointing to its untracked kernel environment file. Plain Node does not load that file automatically, and PM2's unsupported `env_file` property is not a substitute. Only the path belongs in the ecosystem definition; secret values do not.

Missing env files make Node fail; a missing production signing key makes protected operations refuse rather than use a development key. A real deployment preserves `--env-file`, reconciles from the tracked config and saves PM2 state so reboot resurrection keeps the invocation.

Do not diagnose this by printing env files or full PM2 dumps. Use the vault-path consistency checker and safe signing-identity diagnostics; any development fallback in a production identity is a failure, not permission to reseal data with a replacement key.

## Direct listener and process reconciliation

PM2 must supervise the listener, not an npm wrapper whose child can retain the port after restart. Next apps execute the Next binary directly; the kernel executes its server, and the development corpus daemon uses Node's in-process TypeScript loader.

`scripts/pm2-reconcile.sh <ecosystem-file> <name>...` compares the stored executable and interpreter with the tracked definition. A stale or absent definition is recreated; a matching one uses the ordinary file-based restart. Before start, unowned listeners are reaped through the shared port helper. Failure to free a port, query PM2 or reconcile a process fails deployment rather than masking it with a cold start.

`PORT_REAP_FAILED` means `scripts/lib/reap-port.sh` cannot free a required listener; the app is not started and the build exits with code 1.

The workflows save process state and run `scripts/assert-pm2-listeners.sh` to establish listener ownership. An intentional stopped-process snapshot is preserved across build/restart selection, except for the explicitly deployed production kernel. Consult the workflow and shared selector for cron-worker handling.

Each ecosystem app has an explicit shutdown timeout. Do not shorten it to PM2's default or use an npm wrapper to work around a stale invocation.

## PM2 log rotation (ProLiant, operator-only)

Use **pm2-logrotate**, pinned and installed by
`scripts/setup-pm2-logrotate.sh`. No deploy hook installs it automatically.
Run once **after merge and the approved deployment**, as `jin`, for the shared
`PM2_HOME=/home/jin/.pm2` daemon, not once per environment. Never run this from
an agent, via SSH automation, as root, or against a different PM2 daemon.

Policy: **50 MiB per file**, checked every **30 seconds**; rotate every nonempty
application log at **midnight in the host's local timezone**, including small
logs; **gzip**, **14 rotated archives per log plus the active file**. Archive
filenames use UTC with millisecond precision. The module's `TZ=UTC` setting
affects filenames, **not the cron timezone**. This is count retention, not
14 days: busy services can consume 14 archives sooner. Size is a polling
threshold, not a hard disk quota; writes/compression can overshoot it.
The module covers **all applications in this daemon**, including all current
and future `prod-*` and `dev-*` processes, independent apps, PM2 modules, and
PM2's own size-checked daemon logs. It has no prefix-only filter.
Unregistered/orphan files are not automatically rotated; inventory them
separately rather than deleting incident evidence.

**First rotation preserves the incident window recorded in the deployment PR.**
Before even installing the module (which can immediately begin rotating),
the script stops only an existing rotation module and gzip-copies every
`prod-*.log*` / `dev-*.log*` file, including existing rotations, into owner-only
`/home/jin/.pm2/incident-3764/`. It tests each gzip and publishes `SHA256SUMS`
only after all copies succeed. Already-gzipped inputs are double-gzipped in
this snapshot. Source logs are never removed or emptied by the setup script.
The module then uses its normal **copy/compress-then-truncate** rotation;
it does not unlink active logs or restart applications. Like other
copytruncate implementations, it has a small concurrent-write loss window;
the independent pre-install snapshot protects the historical incident window,
not a promise of lossless ongoing logging.

The incident snapshot is deliberately **outside automatic retention** and
must remain until the operator explicitly archives/releases the incident hold.
It is one finite snapshot, not a second unbounded log stream. Ordinary rotated
archives are aged out by the module; do not mistake its 14-file policy for an
incident hold. Reapplying verifies and reuses the original snapshot, reinstalls
the pinned module, reapplies settings and saves PM2 state without duplicating
modules, cron jobs or snapshots. It never refreshes the incident snapshot.
Failed/interrupted snapshot creation prevents installation and leaves logs
intact; an incomplete snapshot must be inspected and **moved aside**, not
deleted, before retrying. An existing module remains stopped on archive
verification failure; correct the archive before reapplying.

Exact one-time operator steps on the host (no manual production pull):

1. Deliver the reviewed script through the normal approved deploy pipeline.
   As `jin` in `/home/jin/prod/imajin-ai`, inspect the plan (default is dry-run,
   which calls no PM2 commands and creates no files):

   ```bash
   export PM2_HOME=/home/jin/.pm2
   bash scripts/setup-pm2-logrotate.sh --dry-run
   date '+%Z %z'
   df -h /home/jin/.pm2
   du -ch /home/jin/.pm2/logs/prod-*.log* /home/jin/.pm2/logs/dev-*.log*
   ```

   Free space must exceed **twice all selected source bytes + 1 GiB**,
   conservatively allowing incompressible data plus the first module rotation.
   If not, stop and provision capacity; never make room by dropping logs.
   Ensure `pm2`, `gzip`, `sha256sum`, `flock`, GNU `stat`/`df`, and `awk` are on
   jin's PATH and the existing daemon's `rpc.sock` is present.
2. Apply once and verify the held snapshot without printing log contents:

   ```bash
   bash scripts/setup-pm2-logrotate.sh --apply
   (cd /home/jin/.pm2/incident-3764 && sha256sum --check --status SHA256SUMS)
   gzip -t /home/jin/.pm2/incident-3764/*.gz
   ```

   Every command must exit 0. Snapshot includes `prod-jin-out.log.gz` and
   `prod-jin-error.log.gz`; retain both. In the protected host session, confirm
   the UTC incident window exists without displaying potentially sensitive
   log lines. Set `INCIDENT_DATE`, `INCIDENT_START_UTC` and `INCIDENT_END_UTC`
   from the reviewed PR's incident window (UTC date and `HH:MM:SS` bounds).
   Adapt only the timestamp matcher if the log format differs:

   ```bash
   : "${INCIDENT_DATE:?Set the UTC incident date from the reviewed PR}"
   : "${INCIDENT_START_UTC:?Set the UTC start time from the reviewed PR}"
   : "${INCIDENT_END_UTC:?Set the UTC end time from the reviewed PR}"
   gzip -cd /home/jin/.pm2/incident-3764/prod-jin-out.log.gz |
     awk -v day="$INCIDENT_DATE" -v start="$INCIDENT_START_UTC" -v end="$INCIDENT_END_UTC" '
       index($0, day) {
         clock = substr($0, index($0, day) + length(day) + 1, 8)
         if (clock >= start && clock <= end) n++
       }
       END {print "incident-window lines:", n+0; exit !(n>0)}'
   ```

   Exit 0 and a nonzero count establish the held window. If absent, keep all
   files and inspect held prior rotations too; do not claim preservation
   until the incident is located.
3. Check only module configuration and metadata (never dump all PM2 env):

   ```bash
   pm2 get pm2-logrotate
   pm2 pid pm2-logrotate
   stat -c '%n %s bytes' /home/jin/.pm2/logs/prod-jin-{out,error}.log
   find /home/jin/.pm2/logs -maxdepth 1 -type f \( -name 'prod-*__*.log.gz' -o -name 'dev-*__*.log.gz' \) -printf '%f %s bytes\n'
   ```

   Expect `max_size=50M`, `retain=14`, `compress=true`, `workerInterval=30`,
   `rotateInterval=0 0 * * *`, `rotateModule=true`, `TZ=UTC`,
   `dateFormat=YYYY-MM-DD_HH-mm-ss-SSS`, and a nonzero module PID.
   Allow the 30s poll **plus compression time for the initial ~4 GB**;
   repeat the last two commands after completion. Both initially oversized
   jin logs (~4 GB / ~83 MB) must have new, gzip-valid `__*.log.gz` rotations
   and smaller active files; `gzip -t <each-new-archive>` must exit 0.
   If still oversized after 30 minutes, treat setup as unverified and inspect
   module-local errors without flushing anything.
4. After the next host-local midnight, repeat the archive listing and `gzip -t`
   for a nonempty **under-50-MiB dev log**: a new archive proves age rotation
   independently of size. Count each file's archives: at most 14 after cleanup.
   Recheck the held snapshot checksum; it must still pass. Confirm the host's
   existing PM2 startup service resurrects the saved module after the next
   planned reboot; `pm2 save` alone does not install a startup service.
5. Disable only if needed with `pm2 stop pm2-logrotate` and `pm2 save`.
   Apps keep running; keep all active logs, rotations and incident snapshots.
   Correct configuration and reapply to re-enable. Never use `pm2 flush`,
   `truncate`, `rm` on logs, or `pm2 restart all` for this procedure.

Offline regression checks (fake PM2, no host connection):
`pnpm --silent test:agent scripts/__tests__/setup-pm2-logrotate.test.mjs`.

## PM2 restart and stopped-service checks

`scripts/check-pm2-restarts.sh` compares restart counters within a sliding window and reports crash loops. `scripts/check-pm2-status.sh` reports parked errored/stopped declared apps, respecting intentional stops and one-shot policy. `scripts/pm2-health-check.sh` runs the install preflight and both checks with the worst exit result.

The deploy workflows run the idempotent `scripts/install-pm2-health-cron.sh` per environment and execute a post-deploy check. The schedule logs problems in the environment's PM2 health log. Optional webhook configuration is stored in a protected file rather than embedded in crontab. Without a webhook, failures remain in logs and deployment results.

The wrapper reads `PM2_ALERT_WEBHOOK_FILE` or the protected per-scope default and supplies the probe's fallback webhook in memory. Production post-deploy checks select the same file as cron. Pending receipts produce `level: "warn"` with `pendingEvents`, including in quiet cron output; they never turn healthy HTTP responses into a failed deploy. HTTP/PM2/state failures still fail the watchdog. Never clear the outbox to silence a delivery failure.

The default watchdog delivery path is the kernel's loopback
`POST /jin/api/internal/ops-events`, using `x-ops-events-key`. This distinct
credential is generated in the vault under purpose `kernel.ops-events`;
it is never a copy of `AUTH_INTERNAL_API_KEY`, the attestation key or the cron
secret. Only the exact ops-events POST handler reads this purpose; other
internal routes keep their original credentials and reject this token.
Legacy kernel-owned ops callers may still use their existing internal key,
but that broad key is never provisioned to the watchdog.

On an environment-specific kernel deploy, the existing approved provisioning
step atomically writes the vault-generated credential to the owner-only
`~/.config/imajin/pm2-ops-events-key.<scope>` file (0600). A vault error fails
provisioning without replacing a working file. No value is printed, placed
on a command line, copied by a human, or exported into env. The cron bootstrap
DID is still granted **ONLY the cron secret**; watchdog provisioning never
adds a grant to it. The watchdog no longer reads any bootstrap private key
or kernel `.env.local`.

Deploy and cron use the same per-environment file directly under plain Node,
without an auth-package build or vault round trip in the probe. Missing,
oversized, malformed, group/world-readable, wrong-owner or symlink credential
files are refused; the existing protected webhook remains the fallback.
`IMAJIN_LIVENESS_CREDENTIAL_FILE` overrides only the non-secret file path
(both provisioning and execution must use the same override). The credential
is read once per sweep and sent only to the loopback ops-events URL.
Vault rotation requires the next approved deploy to refresh this file; stale
copies are refused by the route, retaining undelivered receipts as warnings.
Each accepted receipt is persisted as delivered before continuing;
refused/timed-out deliveries remain pending for the next minute. Up to five
pending receipts are attempted per sweep, preserving their IDs and event
contents. No production state file needs editing.

- `PM2_ALERT_WEBHOOK` is the optional repository secret used by the installer, stored in the protected `~/.config/imajin/pm2-alert-webhook.<scope>` file for cron.
- `RESTART_ALERT_WEBHOOK` overrides the restart-check webhook in the environment; keep its value out of crontab and logs.
- `RESTART_ALERT_THRESHOLD` is the maximum tolerated restart increase in the window (default 5); a larger increase alerts.
- `RESTART_ALERT_WINDOW` is the restart sampling window in seconds (default 600).
- `RESTART_ALERT_STATE` selects the restart sample file (default `~/.cache/imajin/pm2-restarts.<scope>.json`).
- `STATUS_ALERT_WEBHOOK` selects the stopped-service webhook, falling back to `RESTART_ALERT_WEBHOOK` and then the protected scope file.
- `STATUS_ALERT_REPEAT` is the repeat interval in seconds for an unchanged app/status alert (default 3600); a newly observed pair alerts immediately.

A quiet restart counter is not proof that a parked process is healthy. Process status, HTTP liveness and aggregate readiness remain separate signals.

## Kernel cron scheduler

`apps/kernel/src/cron/schedule.ts` declares job paths, UTC schedules and overlap policy. One `*-kernel-cron` process per environment runs the scheduler directly with Node's TypeScript loader and kernel bootstrap configuration. `CRON_BASE_URL` must match the kernel's loopback port.

The scheduler obtains its cron bearer from a live vault grant into memory; do not hand-set a cron secret. Provisioning creates the bootstrap identity and grant before check-env/build. Missing custody or authority fails closed; the bounded boot retry is not permission to bypass it.

A job does not overlap itself. Logs contain job, outcome, HTTP status and duration, never the bearer. The authenticated cron-status projection reports last run, stale ticks and whether the scheduler has recorded state. Each cron route refuses missing vault custody or a wrong bearer.

Rotation uses the existing vault approval rail. The kernel resolves the current secret, while the scheduler fetches its grant at boot. The cron manifest guard rejects route/schedule drift. Apps own their schedulers outside this workspace.

- `CRON_STATE_PATH` overrides the scheduler state file, which defaults to `apps/kernel/.cron-state.json`.
- `CRON_VAULT_FETCH_TIMEOUT_MS` bounds the boot-time vault-fetch retry window in milliseconds (default 120000); exhaustion fails closed.
- `scripts/ci-guard-cron-manifest.mjs` checks cron route/schedule agreement through `scripts/__tests__/ci-guard-cron-manifest.test.mjs` in CI.

## Scoped pay callers and card rail

Deploy the kernel contract before app callers. Approve required refund and pledge-charge service scopes through the operator-countersigned app-service scope flow; registration or a shared pay key does not replace scoped authority.

Legacy pledges without app-bound setup transactions require fresh setup. Reconcile ambiguous/interrupted charges before retrying rather than assuming processor idempotency lasts indefinitely. Session-cookie topups create pending funding, not direct credits of caller-supplied cash.

Node-owned Stripe topup sells receipt-backed MJN, not emitted MJNx. Its connector belongs to the node DID, not the human operator or buyer. Historical withdrawal reconciliation reads that account; supported withdrawal requests use the documented rail. Unconfigured node custody yields the explicit card-rail configuration error without preventing kernel startup.

`NODE_CARD_RAIL_NOT_CONFIGURED` means the node's card rail is not configured: topup returns HTTP 503 and the Stripe withdrawal adapter reports the same error; kernel startup remains available.

Operator setup, separately per environment:

1. Resolve the node's public identity from the registry contract and confirm it matches the bootstrapped node identity.
2. Create a restricted Stripe credential with Checkout Sessions write, Payment Intents read and Webhook Endpoints write; historical transfer reconciliation also needs Transfers read. Do not use a full-access key.
3. Enter it only through the authenticated masked Stripe connector input over TLS in that node's authorized context. The flow seals the API key, provisions the per-owner webhook and seals its signing secret separately.
4. Approve both readable vault custody and the node owner's Stripe event scope. A bare sealed field without a live grant/webhook is not a configured rail.
5. Inspect metadata-only connector status and webhook delivery, then verify a test-mode topup completes and credits MJN once. Revocation must make the next attempt refuse; clients do not cache unsealed keys.

If node-owner context is unavailable, leave the rail disabled until properly provisioned. Generic vault Set/Rotate does not replace connector webhook provisioning and scope approval. Never paste credentials into chat, source, shell history, env files, logs or diagnostic responses.

See the [pay spec](https://jin.imajin.ai/pay/api/spec) and [registration contract](../docs/REGISTRATION.md).

## Independently owned apps and corpus

Coffee, dykil, events, learn, links and market own their source, PM2 definitions, builds, migrations and deployment procedures. Kernel-only nodes need no checkout of those apps. The [environment guide](../docs/ENVIRONMENTS.md) retains their routing/port configuration.

An app process retaining an environment-prefixed name can still be bounced by the kernel's name-based restart selection. That does not transfer build or schema ownership. Reconcile the actual working directory and public health before claiming a cutover; do not run a frozen removed-app build against drifting dependencies.

App schemas, rows and recorded migration history remain intact. For legacy webhook consumers, keep matching service URLs and bearer secrets until each receiver's signed-webhook deployment is verified. The additive kernel signature alone does not establish receiver support. Consult the owned app runbook and [webhook security guide](../docs/security/kernel-webhooks.md).

- Keep `COFFEE_SERVICE_URL` and `COFFEE_WEBHOOK_SECRET` set while coffee uses its legacy Bearer.
- Keep `LEARN_SERVICE_URL` and `LEARN_WEBHOOK_SECRET` set while learn uses its legacy Bearer.
- Keep `MARKET_SERVICE_URL` and `MARKET_WEBHOOK_SECRET` set while market uses its legacy Bearer.

Each kernel secret must match the receiver's `WEBHOOK_SECRET`.
`kernel-webhook-legacy.ts` attaches the Bearer only while that secret is set;
the detached signature is additive. Remove compatibility configuration only
after that receiver's signed verification is deployed and verified.

### Events rollback

Events uses its owned prior deployment ref with a matching build/dependency set through the standard approved workflow. Verify working directory, listener, prefixed health and PM2 persistence. The removed kernel copy is not a rollback target, and no SQL/data rollback follows from a code rollback.

### Corpus placement

The production ecosystem has no corpus entry; recorded production placement is on a separate host. Development corpus remains an ecosystem-owned daemon. Configure the actual service URL and follow the [corpus runbook](../apps/corpus/README.md) for source-owner grants, OAuth selection and separately authorized migration.

Check-env uses ecosystem working directories to decide whether a missing service environment is a target error or a non-target warning. Do not add a fictitious production daemon merely to suppress a warning.

## SSH and inference deployment

The [vault SSH action contract](../docs/deploy/vault-ssh-deploy.md) requires repository/environment-bound authority, verified OIDC, pinned public host keys, host CA/principal policy and non-swappable ephemeral keys. Source fixtures do not establish host trust.

The [inference updater](infer-passthrough/README.md) is separate systemd automation with exact-SHA successful production deployment evidence and declared-mode health gates. Installation and privileged runner configuration are operator prerequisites, not consequences of a kernel source merge.

## Build exit codes

| Code | Meaning |
|---|---|
| `0` | Builds, listener clearing and required restarts succeed. |
| `1` | A build fails or an orphan listener cannot be cleared. |
| `2` | Builds and ports are ready, but a required restart/cold-start fails. |

Any nonzero result fails the workflow. Use [rollback guidance](../docs/ops/ROLLBACK.md) and the [baseline contract](../migrations/BASELINE.md) for recovery; migrations remain forward-only and recorded rows are not rewritten.

`scripts/build-restart-failed.test.sh` covers `RESTART_FAILED`: builds and port clearing can succeed while required PM2 restart and cold-start both fail, producing exit code 2 rather than a green deployment.
