# Postgres connection budget

Fleet rollout acceptance requires deployed-app health and host-wide capacity evidence.

The core pool policy and supported server/browser consumer entries are
implemented in this source. The [DB consumer guide](../../packages/db/README.md)
defines patched Next-14 support, vault URL initialization and allocation checks.
The normal reviewed release published `@ima-jin/db@0.9.6`; all nine extracted
apps declare `^0.9.6` with registry-backed locks and use its supported entries.
The fleet table below remains a target allocation,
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
The shared parser accepts integer strings **1–5**; empty, zero, negative,
fractional and larger values fail before opening a client. Extracted apps
add `allocation: 1`, so even otherwise-valid overrides **2–5** fail closed.
Do not increase an app's allocation merely because the shared parser permits five:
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

The reviewed consumer implementations, locked installs, production builds,
allocation/timeout/singleton tests, and per-repo raw-client CI guards landed in:
- [scorecard PR #7](https://github.com/ima-jin/imajin-scorecard/pull/7)
- [fixready PR #33](https://github.com/ima-jin/imajin-fixready/pull/33)
- [karaoke PR #11](https://github.com/ima-jin/imajin-karaoke/pull/11)
- [coffee PR #32](https://github.com/ima-jin/coffee/pull/32)
- [dykil PR #30](https://github.com/ima-jin/dykil/pull/30)
- [events PR #81](https://github.com/ima-jin/events/pull/81)
- [learn PR #32](https://github.com/ima-jin/learn/pull/32)
- [links PR #15](https://github.com/ima-jin/links/pull/15)
- [market PR #40](https://github.com/ima-jin/market/pull/40)

The extracted repos still own their deployments. A merged lockfile is not
evidence of installed dependencies, a successful build or a restarted process.
In particular, an old `node_modules` can lack `@ima-jin/db/server` despite a
correct lockfile. [Kernel PR #3736](https://github.com/ima-jin/imajin-ai/pull/3736)
adds lockfile-change installation and foreign-lock rejection to the dev deploy.
Keep npm consumers on `npm ci` and pnpm consumers on frozen pnpm installs.
Never suppress peers, upgrade Next 14 as a pool-only change, hand-publish,
or replace vault configuration with a `DATABASE_URL` env fallback.
Dykil remains request-time DB-free; its one reserved slot is conservative.

Before increasing replicas, enabling another DB sink, adding an app, or
changing a pool override, recalculate the combined host-wide budget and keep
it at or below 77. Serialize deployments: these configs use stop/start fork
processes, not blue/green full-fleet overlap. At most four DB-capable build
workers and two maintenance tools may run against this server concurrently.
Stop unused local dev processes rather than silently oversubscribing.

### Post-merge verification

After the normal reviewed merge/deployment, run from the kernel checkout as
the PM2 owner (no signed-in user, acting identity, session headers or body):

```sh
node scripts/check-extracted-app-rollout.mjs apps dev
node scripts/check-extracted-app-rollout.mjs apps prod
```

Run each command on the host/user owning that environment's nine processes.
It reads PM2's inventory internally without printing environments; never save
or paste raw `pm2 jlist`. It requires exactly one online fork for each expected
app, no PM2 pool override other than `1`, matching manifest/lock/installed
0.9.6+ patch versions, no foreign lockfile, a nonempty production `BUILD_ID`,
a build after dependency installation and a restart after that build.
It reads the **built** `routes-manifest.json` for the deployed `basePath` and
uses PM2's `PORT` to issue only loopback GETs, without following redirects:

| App | Path after built basePath | HTTP 200 response |
| --- | --- | --- |
| scorecard | `/api/health` | JSON `status: "ok"`, `service: "scorecard"`, timestamp |
| fixready | `/` | `text/html` (no `/api/health` route exists) |
| karaoke | `/` | `text/html` (no `/api/health` route exists) |
| coffee | `/api/health` | JSON `status: "ok"`, `service: "coffee"`, timestamp, `claimed: true` |
| dykil | `/api/health` | JSON `status: "ok"`, `service: "dykil"`, timestamp, `claimed: true` |
| events | `/api/health` | JSON `status: "ok"`, `service: "imajin-events"`, timestamp, `claimed: true` |
| learn | `/api/health` | JSON `status: "ok"`, `service: "learn"`, timestamp, `claimed: true` |
| links | `/api/health` | JSON `status: "ok"`, `service: "links"`, timestamp, `claimed: true` |
| market | `/api/health` | JSON `status: "ok"`, `service: "market"`, timestamp, `claimed: true` |

Expect exit 0, `ok: true` and nine successful results. The two HTML checks
prove page availability only, not a DB round-trip; several JSON routes are
also boot/identity checks rather than DB probes. No app page behavior changes
are needed to verify the existing contracts. File timestamps are deployment
ordering checks, not cryptographic build provenance.

Using an existing protected libpq operator service/passfile aimed at the
**shared Postgres server**, without a URL/password argument or printing
credentials, run:

```sh
node scripts/check-extracted-app-rollout.mjs capacity
```

This opens one bounded, read-only, non-interactive `psql` session. Expect exit
0, `ok: true`, `maxConnections: 100`, `superuserReserved: 3`, `roleReserved: 0`,
`usable: 97`, `ceiling: 77`, `configuredTarget: 60`, and
`clientConnections <= 77`. The count includes active **and idle** client
backends across **all databases and hosts**, excluding the verifier's own
single connection. Reserved-connection setting drift fails rather than
silently changing the budget.

The checker's `configuredTarget: 60` is its older arithmetic: it omits the two
listener diagnostic sockets now counted in the table's **62/97** worst case.
A green capacity snapshot therefore does not validate the current configured
total. Include both sockets in the independent process/allocation review and
retain the 77 ceiling; do not reduce the table to match the checker.

These results are **not a fleet-wide enforcement certificate**. A low
connection snapshot is not a configured worst-case proof: separately confirm
the table's kernel listener/cron overrides, independent reapers, optional sinks,
all hosts/replicas and build/maintenance concurrency. An absent PM2 app override
does not inspect Next's file-loaded configuration; the consumer's shared
allocation check still owns runtime validation. Neither health responses nor
the capacity snapshot identify or repair kernel lane starvation (#3765).
Do not raise the listener pool to mask acquisition timeouts in this rollout.

Also check `GET http://127.0.0.1:3000/api/health?liveness=1` and
`GET http://127.0.0.1:7000/api/health?liveness=1` for HTTP 200, with no acting
identity or body; check scheduler logs for `db.reaper-failed` and
`db.reaper-close-failed` (neither expected). Attach the sanitized timestamped
reports and reviewed process inventory to #3358/#3598 before marking deployed
fleet acceptance complete. Unit tests and merged code are not live evidence.
Exit 1 means a failed check; exit 2 means an unavailable tool/artifact or usage
error. Neither mode installs, builds, restarts, deploys or mutates database rows.

## Regression gates

`packages/db/tests/pool-budget.test.ts` checks every table row, arithmetic,
the shared default/hard ceiling, and both environments' kernel PM2 settings.
`scripts/ci-guard-db-pools.mjs` runs in required CI Guards: it rejects new
raw constructions or runtime driver imports outside `packages/db`, including
renamed imports. A fixed per-file construction-count baseline only preserves
existing one-shot tools and disposable-database tests; it does not exempt
whole directories. The kernel reaper is not an exception.
`scripts/__tests__/check-extracted-app-rollout.test.mjs` covers deployed lock
formats, stale installs/builds, allocation/replica rejection, each app's real
health contract, secret-safe failures and its older server-wide 60/97 arithmetic,
subject to the diagnostic-socket limitation above.
