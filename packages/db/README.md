# Database connection recovery

Pool sizing, env defaults and the combined dev/prod capacity allocation live in
[the Postgres connection budget](../../docs/ops/postgres-connection-budget.md).

The kernel listener shares five physical sockets across foreground and background
lanes, not five per lane. Admission reserves three for requests and caps background
work at two total/one per lane, before driver checkout. Lane/PID wait and hold
diagnostics use digest-only fingerprints and one separately budgeted sample socket.
The runbook owns background hold timeouts, bounded queues/retries and the
nonzero acquire-deadline requirement; increasing the pool is not a recovery fix.

## Published consumer entries
The normal reviewed release publishes this workspace as `@ima-jin/db`.
No feature-session publish or version bump is part of #3598.

Use `@ima-jin/db/server` for `createDb`/`getClient`. This entry imports
neither Next nor the Next-specific health handler. Next 14.2.35 and patched
Next 15 releases are supported without disabling peer validation.
Use `@ima-jin/db/client` for browser-safe pool constants, the pure `poolMax`
parser, and erased database types. It does not import the driver, filesystem,
Next, or runtime environment validation. The root entry preserves existing
server APIs, including the Next health helpers; never import it in client code.

After the existing vault boot gate, initialize with
`createDb(schema, { url: config.DATABASE_URL, allocation: 1 })` or
`getClient({ url: config.databaseUrl, allocation: 1 })`.
An explicit empty URL fails rather than falling back to an environment secret.
`allocation` asserts the documented process budget against `DB_POOL_MAX`
(including a cached HMR client's maximum); it never increases the allocation.
The same global singleton and bounded client serve every schema and raw helper.
Existing kernel callers without options retain their environment URL behavior.
Changing an explicit vault URL after initialization requires a process restart;
the singleton refuses to silently keep using a different database.
Run `node scripts/verify-db-next14.mjs` from the repository root to prepare and
pack locally (never publish), perform a strict-peer locked Next 14.2.35 install,
load ESM/CJS entries, build a client/server fixture, and reject server-policy
markers in its production browser chunks. Required CI Guards runs this on PRs.

## Pool checkout-age signal and caller deadlines
Kernel's `/api/health` (including `?liveness=1`, the watchdog probe) reports
`pool: { max, inFlight, oldestCheckoutMs }`, with numeric values only.
`oldestCheckoutMs` is **0** when no checkout is in flight. The wrapper keeps
one map entry per executing top-level query, transaction, or reservation;
lazy fragments do not count, and queries/savepoints inside a held scope do
not double count its slot. Age uses a monotonic clock and includes acquisition
wait and response consumption. It is caller-visible outstanding work, **not**
an authoritative count of busy backend sockets (pipelining can also make
`inFlight` exceed `max`).

`DB_POOL_CHECKOUT_THRESHOLD_MS` defaults to **300000 ms** (five minutes, matching
the reaper default); **0 disables** this signal's 503. Invalid settings fail
validation using the same non-negative integer rules as the other DB bounds.
Health returns **503** only when the oldest age is strictly greater than this
threshold; an independent failed liveness probe still returns 503 when disabled.

Success, errors and caller deadlines remove the entry; reservations remain
tracked until release (or acquisition timeout). **Bounds only protect the caller.**
A timed-out query may leave a driver slot occupied even after `inFlight`
returns to zero. This signal detects outstanding long checkouts, not those
already abandoned by a deadline; it does not replace the actual-pool liveness
probe. The server-side reaper (#3206) reclaims stuck slots by terminating the
backend/socket; client cancellation alone cannot guarantee that.

The DB-package wire-stall reproduction tests both `prepare: true` and
`prepare: false` against a loopback protocol stub withholding ReadyForQuery.
Disabling prepared statements does not reclaim the stuck slot: the caller
deadline settles, but a second checkout still reaches its acquisition deadline.
This deterministic driver reproduction needs no database or app server and
does not claim to reproduce PostgreSQL's `pg_stat_activity` state.

## Stuck-backend reaper
`apps/kernel/src/cron/db-reaper.ts` runs directly in each environment's
`dev-kernel-cron` / `prod-kernel-cron` process once per minute. It does not
call kernel HTTP or borrow the kernel's exhausted application pool. Each run
uses one short-lived connection to that process's `DATABASE_URL`, with a
10-second total deadline, a 5-second statement/connect timeout, and forced
socket shutdown after one second on close. These recovery-only settings are
unchanged by the shared application pool policy.

The single exported `STUCK_BACKEND_PREDICATE` restricts termination to the
current database AND current role, client backends only, excluding itself,
with `state = 'active'`, `wait_event = 'ClientRead'`, and a `state_change`
older than `DB_REAPER_THRESHOLD_SECONDS` (default **300**, positive integer).
It never terminates other databases/roles, idle or replication backends.
Do not broaden this predicate to all active or all old connections.

A postgres.js CancelRequest asks the server to cancel executing work. A
backend waiting for the next client protocol message has no executing work
to cancel. The driver releases a busy slot only on ReadyForQuery or socket
death; caller deadlines do not prove reclamation. The existing bounds stay
unchanged. The server-side termination closes the stuck socket so the
application driver can replace it.

Every termination result is logged as `db.reaper` with pid, age in seconds,
application_name and a query prefix of at most 80 characters. To avoid leaking
SQL literals, the prefix contains only the leading SQL command (otherwise
`[redacted]`), not query text or parameters. `terminated: false` and
`db.reaper-failed` must be investigated; no permissions are escalated. The
normal application role must be able to terminate its own sessions.

Tests execute the unchanged exported predicate against a seeded
pg_stat_activity-shaped fixture in the repository's embedded PostgreSQL
(PGlite), covering every exclusion and the exact threshold. No production DB
or external database server is used.

## HTTP liveness in the scheduled watchdog
`scripts/pm2-health-check.sh prod` now runs the existing
`deploy/liveness-probe.mjs` in `--once --execute --watchdog` mode after the
crash-loop and process-status checks, using the same ecosystem inventory.
Kernel-owned HTTP listeners are checked on loopback at `/api/health?liveness=1`.
Independent listeners opt in with ecosystem `env.LIVENESS_PATH` and use that
loopback-relative path. Undeclared independent apps and portless workers get no
HTTP probe, restart, failure counter or receipt; a declaration cannot override
the kernel's health path. See the [target-selection contract](../../docs/ops/DEPLOY-POSTURE.md#health-checks-and-liveness).
The kernel endpoint performs `SELECT 1` through its actual pool (1.5-second
bound), without registry/HTTP fan-out. The probe's total HTTP deadline is
5 seconds; a non-2xx response, redirect, or timeout is a failure.

Persistent per-app counters trigger an exact-name `pm2 restart` after **3
consecutive failures**, normally **3 per-minute cron checks**, with 90 seconds
startup grace and a five-minute restart cooldown. Success resets the streak.
Stopped/missing processes stay stopped. Dev and prod inventories and state are
separate. State/outbox is written before restart in
`~/.imajin/liveness/<dev|prod>.json` (override directory:
`IMAJIN_LIVENESS_STATE_DIR`). A lock prevents simultaneous probe runs; do not
enable both the optional systemd continuous probe and this cron watchdog.
If a process is forcibly killed while holding a lock, Jin must verify no probe
is running before removing the stale `.lock` file.

Watchdog alerts use the existing `RESTART_ALERT_WEBHOOK` /
`STATUS_ALERT_WEBHOOK`, including the wrapper's protected webhook-file
fallback. No kernel secret needs to be copied into cron. If the internal
credential is already available, signed ops-event delivery remains in use.
Failed deliveries stay in the durable outbox; unhealthy probes or pending
alerts produce a nonzero watchdog result. Neither raw errors nor credentials
are printed.
State loading prunes retired targets' counters and pending receipts, retaining
delivered history and pending receipts for current targets. Cron and production
post-deploy checks use the same protected webhook-file resolution.

### Installation and operator verification (Jin only)
This change ships code; the agent does not SSH, install, restart production
services, or access production Postgres. The existing per-environment
`scripts/install-pm2-health-cron.sh` installs this wrapper once a minute.
After the normal reviewed deploy, Jin verifies the existing prod cron points
at this repository's `scripts/pm2-health-check.sh prod`, not an old server-only
copy. Jin restarts `prod-kernel-cron` through the normal deploy so it loads the
direct reaper, and checks its logs for `db.reaper` or failure events. No new
service, schema migration, privileged database role, or pool setting is needed.
If the optional `imajin-liveness@prod` systemd unit was enabled previously,
Jin disables that duplicate supervisor before using cron.

Jin verifies normal `/api/health?liveness=1` returns 200 and that the watchdog
state updates each minute. Then observe production for **48 hours** with no
`DB_ACQUIRE_TIMEOUT` or unexpected liveness restarts; this run cannot claim
that observation before installation.

Safe local reproduction: `node scripts/repro-db-watchdog.mjs`. It runs an
actual loopback HTTP stub, returns 503 on three virtual one-minute ticks,
persists/reloads counters like cron, records exactly one stubbed restart,
then returns 200. It needs no database, secrets, or real pm2.

## Retryable auth database timeouts
`POST /auth/api/apps/token` and `GET /auth/api/session` return **503** with
`Retry-After: 5` and `Cache-Control: no-store` for `DatabaseTimeoutError`
acquire/query bounds, including Drizzle's wrapped `cause`. Other errors and
authentication/authorization responses are unchanged. A timeout does not
clear the session cookie. No acting identity or ownership behavior changes.
