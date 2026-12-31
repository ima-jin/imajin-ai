# Deploy posture

This document describes the repository's deployment contracts. Workflow source proves the configured sequence, not that a host has run it. Use the Actions run, serving build, migration status and service health as evidence of a particular deployment.

## Development and production

Development deployment starts on the protected main push through [deploy-dev.yml](../../.github/workflows/deploy-dev.yml), without waiting for another CI run. It fetches main but deploys the immutable event SHA, not a newer branch tip. Production deployment accepts the release tag or an explicitly selected ref through [deploy-prod.yml](../../.github/workflows/deploy-prod.yml), with the required `production` environment reviewer. Concurrency serializes each environment's deploys without cancelling an active restart.

### Main push trust and analysis

Main's active **Branch Protection** ruleset requires pull-request review, the
merge queue and the six required CI contexts (`Lint & Typecheck`, `Test`,
`Build`, `Check Migrations`, `CI Guards`, `SonarCloud`); it forbids force
pushes and deletion. This was checked through
`GET /repos/ima-jin/imajin-ai/rules/branches/main` and
`GET /repos/ima-jin/imajin-ai/rulesets/13424889`. Classic branch protection
can return 404 while this ruleset is active. This credential reports
`current_user_can_bypass: never` but cannot enumerate bypass actors; absence
of that field is not proof there are none. Do not weaken main's protections.
Before touching the dev checkout, a read-only Actions API check requires a
completed, successful canonical CI `merge_group` run for the exact push SHA
in this repository. Missing/failed evidence or an API error stops deployment,
including an exceptional push that bypassed the queue. This lookup does not
start or wait for a new CI run. Neither PR events nor dispatches can start
the dev job.

Full CI remains on PRs and the merge queue. The queue rechecks affected
packages plus cross-PR guards; Sonar is a job-level compatibility skip there,
with actual PR analysis required before queue entry. Main pushes run
[SonarCloud Main](../../.github/workflows/sonarcloud-main.yml) independently
of dev. It scans the pushed revision on branch `main` with the unchanged
quality gate and settings, using the merged PR head's successful full-CI
`coverage-lcov` artifact (retained 14 days). This is a PR coverage snapshot,
not freshly measured coverage of the queue's combined tree; the queue still
tests affected code against its base. Missing/expired coverage, no matching
successful PR CI, or missing credentials fails analysis rather than silently
scanning without coverage. No test suite, lint, typecheck or build is repeated.

CI completion consumers were audited: dev now uses push; Trusted Fork
SonarCloud still consumes only PR CI; Smoke Test SDK Install consumes Publish
Packages, not CI. Release is dispatch-driven; Tag Release consumes main pushes
and dispatches tag-based production deployment; that workflow publishes npm
only after a successful deploy. Publish Packages retains its tag/dispatch/reusable
triggers, but real npm publication requires the production-deploy caller and
resolved deployed SHA; manual npm dispatch is refused. None depends on CI-on-main.
The production environment's reviewer gate is unchanged.

The release path is **dispatch Release → review and merge its PR → automatic tag and deployment dispatch → production approval**. The Release workflow chooses the bump from the latest release tag and changes workspace manifests in lockstep. Feature changes do not edit manifest versions. Do not create tags by hand or deploy with a manual production `git pull`.

Release branch pushes and PR creation use a GitHub App installation token, scoped to `imajin-ai` with **Contents: Read & write** and **Pull requests: Read & write** only. Ryan provisions the App and the Actions variable `RELEASE_APP_ID` and Actions secret `RELEASE_APP_PRIVATE_KEY` in the GitHub UI. Missing configuration fails before branching. Keep **Allow GitHub Actions to create and approve pull requests OFF**. The app bot opens the PR automatically and CI starts on `pull_request`; no manual PR or CI dispatch, PAT or bypass actor is needed. Ryan's review and the production approval remain unchanged. See [release setup and verification](../npm-publishing.md#cutting-a-release).

`scripts/lib/git-version.mjs` supplies the shared Git tag lookup for the release bump base, falling back to the manifest only when no release tag exists.

The tag workflow records release close-out independently; it never publishes npm.
Production deployment must succeed before its dependent publish job uses the exact
deployed SHA. The executing npm job also declares the `production` environment;
GitHub may request a second approval for that sequential job. Do not weaken the
gate to avoid it. Trusted-publisher setup and real OIDC provenance verification
remain operator steps; a source merge or already-published skip proves neither.
See [npm publishing](../npm-publishing.md#trusted-publishing-and-provenance).

## Workflow ordering

Both environment workflows follow this order:

1. Fetch the intended source and synchronize the tracked ecosystem configuration to the environment's live config path.
2. Install with `pnpm install --frozen-lockfile --ignore-scripts`, refusing manifest/lockfile drift without lifecycle scripts, then explicitly rebuild the required native SQLite dependency.
3. Check that the vault path used for provisioning matches the kernel process's path.
4. Build workspace packages needed by provisioning.
5. Apply kernel-owned migrations before provisioning imports the current schema.
6. Provision service bootstrap identities using the kernel environment file and selected ecosystem configuration.
7. Snapshot intentionally stopped processes before a build can restart anything.
8. Build affected ecosystem-owned workspace apps through `build-changed.sh`.
9. Reap orphan listeners, reconcile ecosystem-owned process definitions and restart other selected processes by name.
10. Persist PM2 state, assert listener ownership, install the PM2 health schedule and run post-deploy health checks.

The production kernel is reconciled from the ecosystem file explicitly. Restarting only by name can reuse a stale executable or lose required Node arguments. `pm2-reconcile.sh` replaces stale invocation definitions and restarts matching ones; reconcile failures fail deployment.

Intentionally stopped apps remain stopped under the shared deployment selector, except the explicitly deployed production kernel. Portless cron workers have their own inclusion policy. Extracted apps are not rebuilt or migrated by this repository; a standalone process retaining an environment-prefixed name can still be selected for a name-based restart.

Install roots refuse mixed npm/pnpm/yarn lockfiles, including untracked or dangling
foreign locks; nested/ancestor locks are not the install root. This guard also runs
before the dev same-SHA fast path. Dev workspace-package build failure is fatal.
Next builds stage output and require a nonempty `BUILD_ID` before promotion,
instead of deleting the running `.next` before compilation.

The standalone npm dev helper compares manifest/lockfile changes against
`.next/.deploy-sha`, also clean-installing on first adoption, missing modules or
unavailable history. It runs `npm ci --ignore-scripts --include=dev` and builds
in a private sibling directory; install/build failure leaves live dependencies,
build and process untouched. Successful promotion retains a private backup;
restart failure is nonzero and does not stamp the target SHA. Independently owned
apps must adopt this helper in their own deploy entry points. This is not proof
that any dev app has rolled out or permission for a hand install.

## What deployment evidence means

The build process derives the displayed release identity from Git and stamps a build hash. Compare the routed health response to the intended source; a successful source build is not evidence that the public listener serves it.

Each service reports migration state from its own database connection. The kernel aggregator relays those blocks and degrades when a service reports pending migrations; it does not inspect another app's database directly. Migration head, applied count and pending count are schema evidence, not proof that rollback code remains compatible.

Migration failure, build failure, listener reaping failure and restart failure are deployment failures. The build report distinguishes restart failure from compilation/port-reaping failures. Use the [deployment runbook](../../deploy/README.md) for exit-code interpretation.

PM2 `online` proves a process exists, not that HTTP responds. Kernel process-liveness
checks use a bounded shared-pool query and process-local required-vault readiness,
with no vault I/O or sibling HTTP fan-out. Pending required loads return 503 even
after DB recovery. Failed boot loads retry single-flight after 1/2/4/8/16 seconds,
then at most 30 seconds between attempts until recovery; act-as stays fail-closed
with authenticated not-ready 503 rather than a membership 403. The
[reboot-ordering runbook](../../deploy/README.md#reboot-ordering-and-required-vault-credentials)
owns optional host ordering and diagnostics. Aggregate readiness must not trigger
kernel restart merely because a sibling is unhealthy. The
[liveness watchdog](../../deploy/README.md#http-liveness-watchdog) owns cooldown/outbox
and explicit installation; source/tests do not establish host rollout.

Both kernel health modes also return `pool: {max, inFlight, oldestCheckoutMs}`.
Checkout age strictly above `DB_POOL_CHECKOUT_THRESHOLD_MS` (default 300000 ms)
triggers 503; 0 disables only this signal. These are caller-visible outstanding
scopes, not physical socket occupancy: deadlines remove their entries, pipelining
may exceed `max`, and a held transaction/reservation counts once. No SQL or query
text is read for the snapshot. The actual-pool probe and server reaper remain
independent; an empty metric is not proof no driver slot is stuck. See the
[DB contract](../../packages/db/README.md#pool-checkout-age-signal-and-caller-deadlines).

`scripts/ci-guard-required-contexts.mjs` verifies that declared required CI jobs exist. Live branch-protection checks require suitable ruleset-read authority; an advisory check without that authority is not proof of the live setting. Rebase a migration-bearing branch against current main before readiness and resolve numbering collisions without rewriting applied history.

## Configuration and credentials

The tracked [development](../../deploy/ecosystem.dev.config.js) and [production](../../deploy/ecosystem.prod.config.js) ecosystem files own in-repo process definitions. [Environment configuration](../ENVIRONMENTS.md) documents ports, domains and variable ownership. Compare live process definitions safely rather than assuming the tracked file is a deployment inventory.

PM2 process dumps contain full environments and secrets. The workflows use a protected temporary file for the vault consistency check and emit only the selected safe diagnostic. Do not print environment files, full process dumps, cookies or credential values into logs.

Service bootstrap must target the same vault file the kernel reads. App-secret declaration sync does not generate values, activate a grant or restart an app. Operator-supplied credentials require masked entry and a separate countersignature; app runtime adoption needs the documented pre-import vault boot boundary. See the [author](../app-self-secrets-author.md) and [operator](../app-self-secrets-operator.md) guides.

Billing/admin credentials and inference credentials are distinct grants. Loading one does not authorize the other. Loop publication also requires the exact principal's live grant; a reduction in warning volume is not proof of authority.

### Postal domain administration

Org mail-domain provisioning is optional and operator-owned; the [mail-domain guide](../guide/domain-ownership.md#mail-domains) describes setup. No deployment step provisions these node-level settings:

- `POSTAL_ADMIN_URL` is the HTTPS origin of the Postal domain-admin API, configured in the kernel's `.env.local`.
- `POSTAL_ORGANIZATION` is this node's one pre-existing Postal organization permalink, configured in the kernel's `.env.local`.
- `POSTAL_ADMIN_TOKEN` is sealed as an exact node-scoped vault field through the existing node vault tooling and read with `loadAndUnseal` at request time; it has no environment fallback or auto-generation, and a missing or invalid value fails closed.

Both environment variables are optional in `.env.example`, so `check-env` does not detect missing setup; the mail-domains panel reports it. Nothing contacts or deploys the Postal host at build time.

## Independently owned apps

Coffee, dykil, events, learn, links and market own their source, registration, setup and deployment. Use their owned repository runbooks rather than removed workspace targets. Public routing prefixes and port assignments are in [environment configuration](../ENVIRONMENTS.md).

The kernel production ecosystem declares exactly `prod-jin` and
`prod-kernel-cron`. Fixready, karaoke and scorecard own `prod-fixready` (7400),
`prod-karaoke` (7401) and `prod-scorecard` (7402) in their respective
`ima-jin/imajin-<app>` repositories, each with `ecosystem.prod.config.cjs`,
`scripts/deploy-prod.sh` and `DEPLOY.md`. Merge those app-owned deploy paths
before releasing the kernel inventory change. Removing an ecosystem entry does
not delete or stop its existing PM2 process.

`deploy-prod.yml` reconciles declared processes from the ecosystem file. Its
shared selector also selects existing, non-stopped `prod-*` processes not in
that file and restarts them by name, retaining their saved app-owned definitions.
Thus kernel deploys previously reconciled these three sidecars from the kernel
file and still restart running copies by name after removal, like coffee.
Intentionally stopped copies stay stopped; absent copies are started by their
own repository's deploy, not by the kernel. Production readiness and health
inventory remains strictly the kernel-declared apps, with no missing-app waiver.

Do not restore a removed kernel app copy as rollback. Deploy the app's reviewed prior ref with matching build and dependencies, verify its working directory, listener and prefixed health, and persist its process definition. Source extraction is not proof of an app's import or end-to-end acceptance.

App tables and recorded migration history remain intact. The kernel migration runner owns kernel schemas; each standalone app owns its current schema contract and migrations. Do not drop application schemas or normalize historical ledger rows during a deployment.

Payment callbacks to standalone apps have compatibility configuration. Keep a configured legacy bearer and matching receiver secret until that receiver's signed-webhook deployment is independently verified. The kernel's additive signature alone does not establish receiver support. Use each app's runbook for callback adoption; do not infer completion from absence of source in this repository.

- Keep `COFFEE_SERVICE_URL` and `COFFEE_WEBHOOK_SECRET` set while coffee uses its legacy Bearer.
- Keep `LEARN_SERVICE_URL` and `LEARN_WEBHOOK_SECRET` set while learn uses its legacy Bearer.
- Keep `MARKET_SERVICE_URL` and `MARKET_WEBHOOK_SECRET` set while market uses its legacy Bearer.

Each kernel secret must match the receiver's `WEBHOOK_SECRET`.
`kernel-webhook-legacy.ts` attaches the Bearer only while that secret is set;
the detached signature is additive. Remove compatibility configuration only
after that receiver's signed verification is deployed and verified.

## Corpus and inference hosts

Corpus production is assigned to a separate host in the recorded configuration. Configure `CORPUS_SERVICE_URL` for its actual address; localhost is correct only when the daemon is colocated. GitHub partitions use registry-resolved owners and their selected OAuth connectors. Live auth-enabled human members/maintainers may read and owners/admins write, alongside independent owner grants. Agents need scoped, target-bound member delegation; membership does not release connector credentials. A local CLI login is not consent.

Deploy the owner resolver before the daemon. A separately authorized owner migration requires backups and stopped writers, preserves rows and original signatures, and is not an automatic deploy step. The [corpus runbook](../../apps/corpus/README.md) owns that procedure.

The [inference updater](../../deploy/infer-passthrough/README.md) is separate systemd automation. Before staging a release it checks main ancestry and successful production deployment evidence for the exact SHA. Candidate, live and rollback health use the explicitly declared host auth mode. Source presence is not host installation, and liveness alone does not prove an agent completion.

The [vault SSH action](../deploy/vault-ssh-deploy.md) requires a repository/environment-bound grant, verified GitHub OIDC, host CA/principal configuration, pinned public host keys and non-swappable ephemeral key storage. Credential-free dry runs validate the contract, not a live target or runner's trust configuration.

## Health checks and liveness

Post-deploy `--deploy` checks first run up to eight bounded readiness rounds,
requiring two consecutive all-healthy rounds with unchanged PM2 PIDs/restart
counters before and after HTTP. Requests and PM2 snapshots keep their five-second
bounds; capped backoff does not turn persistent errors, redirects or restart loops
into success. This phase neither restarts processes nor writes watchdog state.
It then runs the restart/status/HTTP watchdog gate and separately attempts pending
alert delivery. Alert backlog warns without failing healthy apps.
Dev and prod opt into readiness; cron stays single-shot.
Diagnostics expose only allowlisted process metadata and bounded exit-code/signal
records, never raw logs or full environments. PM2 online alone remains insufficient.

`scripts/pm2-health-check.sh` does more than read pm2 state. It also runs `deploy/liveness-probe.mjs --env <scope> --once --execute --watchdog` against the ecosystem file, so a process that pm2 reports as `online` but that has stopped answering HTTP fails the health check. The probe result counts toward the health check's exit code.

The kernel's ecosystem working directory anchors ownership, as in the deploy scripts. The kernel and HTTP listeners in that directory always use `/api/health?liveness=1`; a path declaration cannot override their protection. Other listeners opt in with `env.LIVENESS_PATH` in their ecosystem entry, for example `"/health"`; the existing separate kernel services explicitly declare their kernel health path. A declaration must be a loopback-relative absolute path, not a URL. Portless workers and undeclared apps are not HTTP-probed, restarted or given failure counters or receipts by the liveness probe. A declared path returning anything outside the successful HTTP range remains a failure.

On state load, counters and pending receipts for apps no longer selected are pruned; delivered receipt history and pending receipts for current targets remain. Pending receipts report `level: "warn"` and `pendingEvents`, including quiet cron output, without changing the app-health exit status. HTTP, PM2 and state failures still fail; never clear the outbox to silence a warning.

Approved kernel provisioning writes an independent vault-generated
`kernel.ops-events` credential atomically to
`~/.config/imajin/pm2-ops-events-key.<scope>` (0600). Deploy and cron read the same
file and send `x-ops-events-key` only to the loopback ops-events POST handler;
other internal routes reject it. The cron bootstrap DID still receives only its
cron secret, never this credential or a kernel-wide key. The plain Node probe
refuses missing/unsafe files without loading a kernel env file or bootstrap key.
`IMAJIN_LIVENESS_CREDENTIAL_FILE` changes only the shared file path.
Vault rotation needs an approved deploy to refresh it; a stale copy leaves
receipts pending. The protected webhook selected by `PM2_ALERT_WEBHOOK_FILE`
remains the fallback. Each sweep attempts up to five retained receipts with
original IDs/payloads and persists accepted delivery before continuing.
Follow the [owned delivery runbook](../../deploy/README.md#http-liveness-watchdog);
no manual credential copy, new cron grant or state-file edit is required.

The probe exclusively locks its state file. A lock whose recorded owner is provably absent is reclaimed without discarding counters, cooldowns or receipts. An empty or unparseable owner expires after three probe intervals (45 seconds), covering a crash between exclusive creation and writing the PID. A fresh ownerless lock, live PID of any age, denied owner lookup, changing lock metadata or concurrent recovery fails closed. Configuration errors name the ecosystem path, state errors name the operation and state path, and PM2 lookup errors name the affected app. Diagnostics use bounded error codes, not raw configuration or subprocess text. An unavailable PM2 lookup fails the watchdog while other targets are still checked.

`PM2_HEALTH_LIVENESS=0` skips the HTTP probe. It exists only for test fixtures whose ecosystem declares no port. It is on by default; do not set it in dev or production.

Database waits on the auth and session paths are bounded (they answer `503` with `Retry-After` instead of hanging). The reaper terminates only stale `ClientRead` backends matching its database/role predicate, so a stuck pool has a recovery path rather than an unbounded wait.

## Rollback and recovery

Use the [PM2 rotation procedure](../../deploy/README.md#pm2-log-rotation-proliant-operator-only)
for operator-only installation, pre-install incident snapshots and count-bounded
compressed archives; no deploy hook installs it and active logs must not be flushed.
The [repository-owned Postgres backup runbook](../../ops/backup/README.md) owns
confirmed host settings, diff/install and daily NAS checks. It syncs the full
completed local backlog and permits local retention only after successful rsync;
partial/failed sync retains dumps. Neither script's source proves host adoption
or a successful restore drill.

The [DFOS recovery runbook](dfos-relay-recovery.md) separates missing node genesis,
original-byte replay, and per-peer gossip pauses. The alert-only chain-health
probe is not restart liveness; never remint an existing chain or reset cursors
to silence an alert.

Use [the rollback runbook](ROLLBACK.md) to redeploy the reviewed prior ref through the existing approved production workflow. Migration history remains forward-only. Code rollback is safe only if its schema contract is compatible with the already-applied migrations; otherwise use reviewed corrective forward migration or backup recovery.

The [baseline manifest](../../migrations/kernel-baseline.json) fixes the historical cut and checksums. Existing complete databases adopt the baseline without DDL; fresh databases initialize it before pending root migrations. A deployment does not authorize regeneration of that cut, force-adoption, checksum replacement, row deletion or production reinitialization. Follow the [baseline runbook](../../migrations/BASELINE.md).

## Verification boundaries

Serving health/build evidence, a migration report and workflow success answer different questions. None alone proves an application's user flow, a provider account's grants, a runner's host trust or a real-data restore. Record the exact ref and relevant evidence without credential values.

Workflow changes that run privileged follow-ups from reviewed main cannot prove their own post-merge path from a PR. For fork Sonar, verify the trusted exact-head status and actual Sonar issue count separately from a compatibility skip. See [contributor guidance](../../README.md#sonarcloud-on-fork-prs).
