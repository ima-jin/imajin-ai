# Database Migrations

> **This document is superseded by the `imajin-db` skill.**
> For agents: the skill has full migration instructions, schema layout, and query patterns.
> For humans: see below for the quick reference.

## Quick Reference

Active migrations in this repository are **kernel-only**: generated
`migrations/0001_kernel_baseline.sql`, followed by migrations numbered above
the historical cut in `migrations/kernel-baseline.json`. Archived mixed-owner
history is audit-only; app migrations live in app repositories.
See [the baseline runbook](../migrations/BASELINE.md) for generation,
verified ledger adoption, seed inventory and Jin's isolated restore commands.
The baseline's idempotency is transactional ledger-based, not repeated DDL.

```bash
# Run pending migrations
node scripts/migrate.mjs

# Or via wrapper
./scripts/migrate.sh

# Explicit kernel filter (equivalent to the default in this repository)
node scripts/migrate.mjs --owner kernel
```

### Adding a Migration

1. Create `migrations/NNNN_description.sql` (next number above the archived cut and active files)
2. All DDL must be idempotent (`IF NOT EXISTS`, `IF EXISTS`, `DO $$ ... EXCEPTION ...`)
3. Use schema-qualified names (`auth.identities`, not `identities`)
   and `-- owner: kernel`; app-owned SQL belongs in its app repository.
4. Commit — it runs automatically on next deploy

### Schema reuse review and generated catalog

Before adding a table, column, index or enum value, read the generated
[kernel schema summary](db/schema-summary.md) and the relevant `/spec` fields.
Every migration PR must carry a **Schema reuse** section naming the existing
tables, columns and `/spec` fields considered, and explaining why each new
element is not covered. Missing section = human-review send-back, **not** a CI
failure. Overlap findings are suggestions, not proof of duplication.

New migrations should include a one-line SQL `COMMENT ON TABLE` and
`COMMENT ON COLUMN` purpose for each new table/column. Explain the domain
meaning, not merely repeat its name. These comments are the summary’s purpose
source; existing table ownership notes are a fallback. Do not edit applied SQL
to backfill comments; any future DDL belongs in its own migration.

The following commands are static SQL analysis only. No database, environment
file or credentials are needed:

```bash
node scripts/generate-schema-summary.mjs --write
node scripts/generate-schema-summary.mjs --check
node scripts/check-schema-overlap.mjs --base origin/main
node scripts/check-schema-overlap.mjs --replay
```

Commit the regenerated summary with migration changes. CI compares generated
bytes with the committed file and gates only on staleness. The separate overlap
job is explicitly nonblocking, including reporting errors, and writes the step
summary plus one updated bot PR comment (fork PRs get summary-only output).
It never enforces the PR-body section.
For offline fixture comparisons, `--base-dir /path/to/baseline-checkout`
uses that directory’s active SQL chain instead of resolving a git merge-base.

The parser in `scripts/lib/migration-ownership-parser.mjs` reads the manifest
baseline and active root successors, never the archive or external app schemas.
It tracks literal CREATE/ALTER/DROP table/column/index/constraint DDL, enum
additions and COMMENT ON, including literal guarded DDL in DO blocks; it does
not execute functions, dynamic SQL, or infer runtime JSON keys. For new SQL
syntax, add a parser fixture alongside the migration so the catalog remains
meaningful.

The [replay audit](db/schema-overlap-audit.md) compares the baseline as a whole
internally, then each successor’s additions against the preceding schema.
Candidates are ranked by name tokens (including identity/actor synonyms),
type and FK target, identical indexes, and possible JSONB storage. Generic
cross-table boilerplate is suppressed; same-type-only hints stay within a
table. The full report retains lower-confidence false positives for review.
Consolidation cards are follow-up work: migrate then deprecate, with an
attestation for each state change, no row deletes. This tooling does not
consolidate, rename, drop, or deprecate anything.

### Scaffolding from Schema Changes

```bash
cd apps/kernel  # or whichever app
npx drizzle-kit generate
# Move output from drizzle/ to migrations/, rename, add idempotent guards
```

### New Environment Setup

```bash
# Fresh DB: baseline, then post-cut migrations
node scripts/migrate.mjs

# Existing DB: verify the complete matching historical ledger, mark baseline
# applied without DDL, then apply only post-cut migrations
node scripts/migrate.mjs
```

### Rules

- **Never use `drizzle-kit push`.** Always use migration files.
- **Post-cut DDL is idempotent.** The generated baseline executes once atomically
  with its tracking row; adoption never executes baseline DDL.
- **One migration file per schema change.** Don't let two agents work on the same migration.
- **Schema-qualified names everywhere.** `auth.identities`, not `identities`.
- **Forward-only. Migrations are additive; no down-scripts.** A column or table may be dropped only
  **≥1 release after** the last code that reads it shipped. Rollback = redeploy the last good tag
  (`docs/ops/ROLLBACK.md`), which leaves the schema ahead of the code — so the previous release must
  still run against the current schema. Never drop or rename in the same release that stops using a
  column.

### Tracking

`public._migrations` stores filename + SHA-256. Baseline and adoption-history
checksum mismatches fail closed. Post-cut files retain the legacy warn/skip
behavior. Never edit applied SQL or blindly seed tracking; the old
`seed-migrations.mjs` path is disabled in baseline layout.

Historically this table was shared across every mode: `--owner <app>` only changed which
files a given run reads from disk, never how a run records what it
applied. A database migrated exclusively with the plain no-flag command
and a database migrated by running every owner's `--owner` slice once each
(plus `--owner kernel` for shared files) converge to the same rows in
`public._migrations`, because both apply the same files under the same
filenames/checksums.

### Ownership

Every table/view/type/function created in `migrations/` is owned by exactly
one app (or the kernel), tracked in `migrations/ownership.json` and
documented in `migrations/OWNERSHIP.md`. A new migration must declare its
owner with a `-- owner: <name>` header; `scripts/check-migration-ownership.mjs`
enforces in CI that a migration only touches tables its declared owner
actually owns, and that any new table it creates is registered in the map.
See `migrations/OWNERSHIP.md` for the full rule, the current map, and the
known cross-owner gaps that predate this guard and are not yet fixed.
