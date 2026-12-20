# @imajin/corpus

Per-DID corpus indexing and BM25 search service — an internal daemon (port 8003 in production), not a subdomain web app.
GitHub source credentials belong in the kernel vault; source configuration carries references, never token values.

## What this is

Runs inside this monorepo today. Whether it's a kernel rail or a third-party app under the [registered-app contract](https://github.com/ima-jin/imajin-ai/issues/1981) hasn't been decided yet — #1981 explicitly calls this out as undecided, deferring to #1726. Until that's resolved, treat it as internal infrastructure rather than a registered app.

## Run it

```bash
pnpm --filter @imajin/corpus dev
```

See the [root README](../../README.md) for the kernel/app boundary.

## Decision records

GitHub ingestion projects line-anchored `DECISION · subject · question` cards,
`DECISION ruled · subject · choice` and `ruled c · subject · choice` lines.
Fenced examples, blockquotes and ordinary prose are not decisions. Comment and
review URLs come from GitHub, never synthesized from opaque GraphQL IDs.

Search and `corpus_search` accept `kind: "decision"`. Hits include `subject`,
`question` or `choice`, `status` (`open` / `ruled`), `date` (YYYY-MM-DD), `author`,
verbatim `quote`, `permalink`, and the authorized partition's `sourceDid`.
Open cards include a computed `ageDays`; a ruled line uses its stated date,
falling back to its source creation date. A unique same-thread subject match
(case/punctuation insensitive, ignoring parenthetical references; a multiword
card subject may prefix an inline ruling's action text) adds `cardId`
and `cardPermalink` to the ruling and marks the card ruled with the ruling date.
Ambiguous subjects remain unlinked.

Decision queries use BM25 even if semantic mode is requested; they never mix in
unfiltered embedding candidates. Ref-pinned workspace searches have no GitHub
decision records. Existing grants, source ownership and source-removal boundaries
apply unchanged. Re-syncing updates the active projection atomically with its
parent; old content-addressed revisions remain stored but hidden. Public decision
IDs remain stable for the same card position in a comment. Ingestion attestations
cover both parent threads and projected revisions; source thread counts continue
to count original threads, not projections. Existing indexes acquire projections
on their next full crawl or when a thread is re-ingested.

## Source ownership (#3089)

`resolveCorpusDid(source)` keys GitHub repositories by their owner's group DID,
resolved through the existing identity registry alias `(github, org:<lowercase owner>)`.
Repositories in the same organization share that group partition. Workspace
sources remain in the principal's partition. DIDs are never configured or
hardcoded by source name. The identity service reuses an existing alias or creates
an unclaimed business-scoped soft group stub, with signed creation provenance.
Public registry requests cannot claim the reserved `github` namespace.

An existing organization identity must be bound to its canonical registry alias
before cutover; a handle match is not proof of source ownership. Creating a stub
does **not** create controllers, memberships, or grants. Normal organization
identity/controller provisioning remains required. Explicit owner-issued
`corpus:read` / `corpus:write` grants remain an independent authorization path,
with delegator and audience bound to the resolved owner. Active human org
members and maintainers with auth-service access can also read without a
per-member grant; owners/admins can write. Live role, allowed-service and
suspension checks run on each request, without a membership cache. Removal
refuses the next membership-authorized request; an independent explicit grant
retains its own lifecycle. The signed `onBehalfOf` retains the requesting principal.
The daemon rejects source/partition mismatches and read claims used for writes.

`/auth/corpus` shows each source's actual `ownerDid`. Kernel HTTP search and
`corpus_search` default to member organizations, explicitly granted corpora,
then the verified acting principal's own corpus. Optional ordered `ownerDids`
selects 1–20 DIDs (deduplicated); it cannot be combined with `onBehalfOf` and
never grants access. Every layer rechecks live membership/grants and delegated
authority before transport. Removed memberships remain discoverable only to
report their denied layer on the next identical call; another member's personal
corpus is never discovered through membership.

Authorized hits and freshness carry the checked partition's `ownerDid` and
source, never a document-supplied owner label. Rank fusion compares within-index
rank, preferring earlier owners at equal rank, not incomparable raw BM25 scores.
One global result/evidence budget applies; source filters run inside each layer.
A 403 layer contributes only its owner DID, `status: denied` and
`requiredScope: corpus:read`, with no hits, counts or freshness; other errors
fail the request rather than silently returning partial success.
Workspace writes must target the signed principal's own
partition, even when that principal has write authority for a group.
MCP and authenticated kernel HTTP operations accept an optional `onBehalfOf`
target DID. The shared transport checks the corresponding live owner-grant or
membership authority before minting a target-bound claim;
the caller remains in signed provenance. Source ownership must match the target,
and workspace writes remain principal-owned. Explicit `onBehalfOf` preserves
the single-owner response and 403 refusal behavior rather than layered denial.
Human organization context defaults to the verified acting DID while retaining
the authenticated human for live role checks: acting as the org does not make a
plain member a writer. A delegated agent additionally needs a live
member-to-agent grant with `corpus:read` or `corpus:write` and the target org in
its audience, within that member's current authority. Assignment or OAuth scope
alone is insufficient. Node-signed `corpus.access` authorization evidence and
Record retain actor, org principal and delegated member after removal, without
queries, documents or credentials; they are not proof of completed retrieval.
Corpus-context remains opt-in and fail closed. The kernel's
[auth spec](https://jin.imajin.ai/auth/api/spec) and the daemon's `/spec`
own the wire contracts. The public registry proxies that spec for discovery;
it does not expose the private daemon or grant access. Callers never forward
their own credentials to the daemon.

Removing a source requires write authority and appends a signed
`corpus.source.removed` tombstone. Threads, indexes, embeddings and ingestion
history remain stored but hidden from active search, status and embedding work.
Removed sources cannot be silently reactivated by load, sync or owner transfer;
repeating removal is a no-op. Signing failure leaves the source active.

## One-shot owner migration

Deploy the kernel identity resolver before the daemon. Stop the daemon and any
other writers first; take the normal SQLite backup, including WAL checkpointing.
From the daemon's existing working directory and normal vault bootstrap
configuration, run once per legacy DID/source:

```bash
node --import tsx src/migrate-owners.ts "$LEGACY_DID" github:ima-jin/imajin-ai --expect-owner "$EXPECTED_ORG_DID"
```

The CLI resolves the destination through the kernel identity service using the
existing vault-backed internal credential. Its lookup is explicitly read-only:
it never creates an alias or identity, and a missing owner refuses the transfer.
The mandatory `--expect-owner` must equal the server-resolved owner before either
index is opened. This is a safety assertion, not a client-selected destination.
Missing identity/signing credentials fail closed. Use the daemon's normal
vault bootstrap configuration; never paste credentials into the command.
The transfer switches both databases to rollback journals for cross-file
transaction atomicity, then restores WAL. It copies threads, FTS rows, ref
snapshots, embedding chunks/vectors, source freshness, original signed
ingestion attestations and connector-reference/source-event history. It never
deletes rows, regenerates embeddings or rewrites historical signatures.

Both partitions retain the same signed `corpus.owner.transferred` record,
binding source, old/new owner, thread count and a hash of the original thread
rows. The old partition becomes hidden from live search/status and refuses new
ingestion for that source. Repeating the command returns `moved: 0` without
changing rows or adding another attestation. A nonempty destination for that
source is refused rather than silently overwritten; reconcile through reviewed
work before retrying. Other sources in either partition remain untouched.

Before restarting writers, verify source search and status under the new
owner-issued grants. Local fixture verification is not evidence that production
data has been migrated.

## Continuous sync
`/auth/corpus` shows each active source's interval (default 15 minutes), exact
last successful sync and last error. Save an integer interval from 1 through
10080 minutes in the source row; changes require the acting identity's live
`corpus:write` authority and append a signed `corpus.sync.updated` event.
The daemon checks due sources every 10 seconds, including after restart.
Failed attempts retain the last success and wait one interval before retrying.
Removed/transferred sources remain hidden; configuration and outcomes are retained.
One daemon process owns the scheduler and the shared manual/background per-source
flight. Do not run multiple corpus writers against this store.

Expose only the kernel's `POST /corpus/webhooks/github`, not the daemon port.
The kernel relays exact bytes without cookies or user authorization headers,
rate-limits admission, and the daemon caps the actual body at 2 MiB and verifies
`X-Hub-Signature-256` with constant-time HMAC-SHA256 comparison before parsing JSON.
Supported events are `issues`, `issue_comment`, `pull_request`,
`pull_request_review` and `push`; only registered matching sources are queued.
Repeated deliveries coalesce while a sync runs, with one trailing pass for changes
arriving during that flight. Scheduler and webhook use the same incremental adapter.
Existing successful source watermarks avoid a full historical crawl on first delivery.

Before enabling the hook, read the kernel `/vault/api/spec` and use its existing
vault import/provision approval rail to seal the GitHub-configured secret under
purpose `corpus.github-webhook`, with the corpus bootstrap DID as consumer.
The runtime key label `CORPUS_GITHUB_WEBHOOK_SECRET` is only an in-memory result
label, **not** an environment setting. Use a reusable purpose-bound grant; runtime
discovery/fetch uses `loadFromVault` on each verification and acknowledges verified
use. Missing/revoked grants return 503; there is no env/file/CLI secret fallback.
Do not paste a secret into commands or logs. If the provisioning tool is unavailable,
leave webhook delivery disabled and report that gap rather than bypassing the vault.

Background work authenticates as corpus's existing registered bootstrap service
DID with the existing challenge-response helper (the vault-minted ingestion
signing key is not a registered login identity). Each source owner must explicitly grant the bootstrap DID
`corpus:write`; the existing vault-backed internal key is also required by the
private `/auth/api/internal/corpus/credential` bridge. Every execution rechecks
registry ownership, the live corpus grant, and the owner's connector grant,
connection state and repository allowlist before any source fetch. It never borrows
the operator's session or falls back to a personal/node GitHub credential.
For workspace sources the same grant check precedes reading the owner's jailed
workspace. Unavailable authority produces a safe persisted last error.

## GitHub connector selection

On `/auth/corpus`, choose an existing GitHub OAuth connector and enter
`owner/repo`. Connector lifecycle stays on `/auth/connectors`; this form has no
token input. Source configuration persists only `credentialRef: "github:<slot>"`,
scoped to the resolved source-owner DID. Re-load the same source to select a replacement.

For every load/sync/crawl, the kernel's internal corpus transport checks the
current `github:read` grant and repository disclosure allowlist, resolves the
selected source-owner OAuth credential through the kernel vault, and forwards it in memory
on the authenticated kernel-to-corpus request. It is never included in the
request body, source config, status, or browser response. The adapter has no
environment, CLI-file, or PAT fallback. Keep this internal transport on a trusted
private network (or TLS), as for the existing vault fetch transport.

Missing/revoked credentials fail closed. Status exposes a safe per-source `error`
and preserves the last successful sync time, including for empty repositories.
Configuration and sync outcomes append signed records in each DID's SQLite
`corpus_source_events`; an unavailable corpus signing identity refuses the
operation. Existing sources need an explicit connector selection, not a migrated
node-wide token. Remove obsolete GitHub token env settings from deployments;
this change does not read or edit deployment secret files.

The caller's corpus authority is checked before credential lookup. Stored connector
refs are read from the resolved owner's status partition, and the forwarded
`X-Corpus-Credential-Ref` names only that owner's slot. A missing or revoked group
connector never falls back to the caller's personal connector.
