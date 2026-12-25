# Postgres connection budget

The core pool policy and supported server/browser consumer entries are
implemented in this source. The [DB consumer guide](../../packages/db/README.md)
defines patched Next-14 support, vault URL initialization and allocation checks.
Registry publication and extracted-app locked adoption remain rollout work.
The fleet table below is a target allocation,
not a statement that independently deployed apps already enforce it.

The shared server has `max_connections = 100`, including 3 reserved slots:
**97 usable**, with an application/operations ceiling of **77 connections**
(floor of 80% × 97). Count connections across databases, machines and both
environments, not just one database or one PM2 inventory. These are configured
worst cases, not measured active sessions. No production database was accessed
to write this document; capacity comes from the audit in issue #3358.

## Per-process allocation

One fork process per app per environment; no PM2 cluster replicas. Corpus's
production host is different but its possible shared-Postgres logger pool is
counted conservatively. The broker worker is also reserved even if its DB log
sink is disabled. Reaper sockets are separate from the scheduler's shared pool.

| Process | Prod processes | Prod pool max | Dev processes | Dev pool max | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| kernel listener | 1 | 5 | 1 | 5 | 10 |
| kernel cron shared client | 1 | 1 | 1 | 1 | 2 |
| independent reaper | 1 | 1 | 1 | 1 | 2 |
| listener diagnostic sample | 1 | 1 | 1 | 1 | 2 |
| scorecard | 1 | 1 | 1 | 1 | 2 |
| fixready | 1 | 1 | 1 | 1 | 2 |
| karaoke | 1 | 1 | 1 | 1 | 2 |
| coffee | 1 | 1 | 1 | 1 | 2 |
| dykil | 1 | 1 | 1 | 1 | 2 |
| events | 1 | 1 | 1 | 1 | 2 |
| learn | 1 | 1 | 1 | 1 | 2 |
| links | 1 | 1 | 1 | 1 | 2 |
| market | 1 | 1 | 1 | 1 | 2 |
| corpus optional DB log sink | 1 | 1 | 1 | 1 | 2 |
| broker optional DB log sink | 1 | 1 | 1 | 1 | 2 |
| concurrent build workers (host-wide) | 4 | 1 | 0 | 1 | 4 |
| concurrent maintenance tools (host-wide) | 2 | 10 | 0 | 10 | 20 |

**Total worst case: 62 / 97 = 63.92%**, below the 77-connection ceiling.
This leaves 15 slots within the 80% budget and another 20 usable slots outside
it for recovery/headroom; the 3 reserved slots are never application capacity.
The maintenance allowance deliberately counts the old tools' driver default
of 10, even though many explicitly use one and run SQL sequentially. Disposable
database integration tests must use their own local server, never this server.

## Enforced pool policy

`@imajin/db` is the workspace package; `@ima-jin/db` is the same package's
published external name (see [publishing](../npm-publishing.md)).
`createDb` and `getClient` share one `Symbol.for('imajin.db.client')` client
per process, including separately bundled copies and Next HMR. Drizzle handles,
raw SQL helpers, bus and logger consumers do not get extra pools.
The existing pool-health snapshot uses the same validated maximum before
initialization (without creating a client) and the actual driver maximum
afterward; its checkout-age and liveness behavior are otherwise unchanged.

Each app process reads its own non-secret **`DB_POOL_MAX`**, default **1**.
Only integer strings **1–5** are accepted; empty, zero, negative, fractional,
and larger values fail before opening a client. Do not increase an app's
allocation merely because the shared parser permits a value up to five:
update this table, its regression test, and the owning deployment together.

Kernel PM2 maps `KERNEL_DB_POOL_MAX` (default **5**) into the listener's
`DB_POOL_MAX`; it maps `KERNEL_CRON_DB_POOL_MAX` (default **1**) into the cron
process's `DB_POOL_MAX`. These variables are evaluated when loading each
environment's ecosystem config. A direct non-PM2 kernel process must set
`DB_POOL_MAX=5` explicitly to use the listener allocation; the shared default
remains one. Other apps use `DB_POOL_MAX=1` or its identical shared default.
Never print PM2's environment to check these non-secret settings.

Existing bounds are unchanged: `idle_timeout=20s`, `connect_timeout=10s`,
acquire deadline 10s, total query deadline 40s, server statement timeout 30s,
and idle-in-transaction timeout 60s. Existing `DB_*_TIMEOUT_MS` overrides
retain their semantics, including explicit zero where previously supported.
The kernel listener's lane policy requires a nonzero acquire deadline of at
least 2ms; disabling the deadline would invalidate its hold-bound invariant.
The reaper deliberately uses `createReaperClient`, not `getClient`: one
short-lived socket, no prepared statements, 5s connect/idle/statement timeouts
and the scheduler's existing 10s deadline. It cannot borrow an exhausted pool.

### Kernel listener lane split (#3765)

The listener maximum remains **5**, not five per lane. Admission happens before
a background operation asks the existing physical pool for a socket:

- **3 request-only reserved slots**; requests can use all five when available.
- **2 shared background slots total**, at most **1 per named background lane**.
- `request` and `run-history` are foreground. Run-history is an authenticated
  operator HTTP read, not a scheduled reader; its existing acting-DID authority
  is unchanged.
- Background names: `warp-meter-replay`, `dfos-emit`, `mail-audit`, `cron`
  (all other manifest routes), `warp-watch` (including fire-and-forget watches),
  `tailnet-poll`, `relay-index`, `relay-sync`, and `log-sink` (including opportunistic cleanup).
- Names on the wire are `kernel:<lane>:<pid>`. The scheduler's separate socket
  is `kernel:cron:<pid>`; recovery/diagnostics use `kernel:reaper:<pid>`.

For smaller explicit maxima, the shared background budget is
`min(2, max - 1)`: a one-slot process cannot run background DB work, rather
than silently borrowing the last request slot. Each lane's admission queue is
bounded by the acquire deadline, with at most 100 waiting operations globally.
Overflow and expired admission never enter the driver's connection queue.

Background statements and idle transactions are bounded by
`min(2000ms, floor(acquire_timeout / 2))`, **2s by default**, with session
settings restored before releasing standalone checkouts and transaction-local
settings for explicit transactions. No socket is held during retry backoff or
relay/network calls outside an explicit transaction. Background manual
reservations are rejected; use bounded transactions instead.

Acquire wait and physical query hold totals/counts are measured by lane. A wait
over 1s (or the acquire deadline if shorter) produces at most one diagnostic
snapshot per minute, including timeout-triggered snapshots. It reports the ten
oldest holders with digest-only query fingerprints and a same-database,
same-user `pg_stat_activity` sample restricted to `kernel:%`. Raw query text,
parameters, exception messages and credentials are not logged. The sample uses
one separately budgeted short-lived recovery socket; diagnostics cannot queue
behind or recursively log through the exhausted listener pool.

Mail audit's existing durable `attempts`/`nextAttemptAt` fields stop selection
at 8 attempts; exhausted rows remain unaudited and visible, never deleted.
Warp meter snapshots, DFOS emissions, relay projection and peer sync have process-lifetime
8-attempt circuits with exponential half-to-full jitter (30–60s initially,
capped at 1h). Exhausted circuits remain closed until an operator restart;
the 10,000-entry circuit map refuses new entries rather than evicting exhausted
ones and silently retrying forever. A changed Warp usage snapshot is new work,
not an attempt to replay the same failed observation.

Post-merge dev verification (no signed-in or acting identity): send
`GET http://127.0.0.1:3000/api/health?liveness=1`, expect HTTP 200 and
`status: "alive"`, `database: true`, and `pool.max: 5`. During the next scheduled `/api/cron/warp-run-watch` and
`/api/cron/mail-audit-retry` ticks, query
`SELECT application_name, state FROM pg_stat_activity WHERE application_name LIKE 'kernel:%'`;
expect `kernel:<lane>:<pid>` names and no more than two simultaneous background
checkouts. After production deployment, record a burst window and the following
24h `DB_ACQUIRE_TIMEOUT` count on #3765: zero, or named-holder attribution for
every remaining timeout. These live checks are intentionally not run from CI.

## Rollout and operational limits

The remaining extracted-app acceptance is tracked as native sub-issue
[#3598](https://github.com/ima-jin/imajin-ai/issues/3598) of #3358.

This is the target allocation after consuming the updated shared package,
not a claim that old running binaries or npm releases already enforce it.
Fixready and karaoke already import `@ima-jin/db`; scorecard needs its raw
client replaced in its owning repository. Older published versions keep
their old pool settings until the normal reviewed release publishes this
implementation and app lockfiles are updated through their owning repos.
Do not copy package code, hand-publish, change release versions, or claim the
60-connection allocation is in force before that rollout.

The extracted app repos own their DB initialization and deployments. Some
other apps still construct their own single-connection clients after vault
boot; their one-connection allocations are counted above, but shared timeout
standardization there remains cross-repository work. Never replace vault
configuration with a `DATABASE_URL` env fallback to simplify that work.

Before increasing replicas, enabling another DB sink, adding an app, or
changing a pool override, recalculate the combined host-wide budget and keep
it at or below 77. Serialize deployments: these configs use stop/start fork
processes, not blue/green full-fleet overlap. At most four DB-capable build
workers and two maintenance tools may run against this server concurrently.
Stop unused local dev processes rather than silently oversubscribing.

After the normal reviewed deployment, Jin checks (no acting identity):
`GET http://127.0.0.1:3000/api/health?liveness=1` and
`GET http://127.0.0.1:7000/api/health?liveness=1` return HTTP 200.
For each independently deployed app, its root URL must return HTTP 200.
Using an operator database session without printing its connection string,
run `SHOW max_connections` (100), `SHOW superuser_reserved_connections` (3),
and `SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend'`
(at most 77 during the admitted workload). Check scheduler logs for
`db.reaper-failed` and `db.reaper-close-failed` (neither expected).

## Regression gates

`packages/db/tests/pool-budget.test.ts` checks every table row, arithmetic,
the shared default/hard ceiling, and both environments' kernel PM2 settings.
`scripts/ci-guard-db-pools.mjs` runs in required CI Guards: it rejects new
raw constructions or runtime driver imports outside `packages/db`, including
renamed imports. A fixed per-file construction-count baseline only preserves
existing one-shot tools and disposable-database tests; it does not exempt
whole directories. The kernel reaper is not an exception.
