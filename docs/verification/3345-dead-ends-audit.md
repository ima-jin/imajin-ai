# Dead ends and parallel paths audit — #3345

Audit date: 2026-12-17. Source baseline: `bc5cb43de7e5d3994495431c31377dbaa1e0d418` (main, v0.9.3).
Run: `01a28614-d03f-771b-bed1-3de2ba800dbb` · cloud · branch `fix/3345-audit-dead-ends`.
Review: [PR #3632](https://github.com/ima-jin/imajin-ai/pull/3632).

## Result

Four confirmed seams, **not** four newly discovered incidents:

1. **F2 — parallel org credential writers / field grammar:** highest follow-up priority because the same connector row can reference two credential representations. Existing #3319 owns convergence.
2. **F3 — unfinished connector-shadow retirement:** live dual state, already deliberately deferred in #1929; source age does not override its soak prerequisite.
3. **F1 — orphan notification-template implementation:** an unimported older fork beside the maintained implementation. New native sub-issue #3634 of the completed consolidation #615.
4. **F4 — bus naming drift:** confirmed adjacent signal, already #3322. **No dead bus delivery or genuinely orphan HTTP route was established.**

The spike changes only this report, its frozen review data, read-only audit instrumentation and acceptance tests. It deletes/refactors no product code, changes no manifests, migrations, schemas, runtime configuration, Sonar rules or CI workflows, and never starts an app.

## Scope and reproducible method

The tracked inventory contains **4,831 files**, **2,689 non-test JS/TS code files**, and **735 Next `route.ts` handlers**, across `apps/`, `packages/`, `scripts/` and `deploy/`. Current apps are kernel, broker-agent and corpus; the brief's coffee/dykil/events/learn/links/market apps have been extracted. This is a monorepo-source audit, not a claim about their external callers or live deployments.

Run `node scripts/audit-dead-ends-spike.mjs > /tmp/3345-candidates.json` from a checkout with the baseline's product sources. No dependencies, database, network or environment secrets are required. The script excludes itself and its acceptance test from inventory counts. It reads tracked files without executing application imports. Output contains source locations and identifiers, never copied source lines or credential-field literal values; `--fixture` reads synthetic text from stdin, not a caller-selected file. Git uses `/usr/bin/git` on Linux or the standard Program Files Git path on Windows, never PATH lookup. Its output is a **candidate inventory**, never a deletion list; historical counts below belong to the pinned baseline, not to future main.

- **Unused code:** try a dependency-free lexical export/file/dependency sweep rather than installing knip. Export names present in only one production file, source filenames without stem references, and dependencies absent from package-local source become candidates. Local uses, framework conventions, package exports and out-of-package build entries need review. This is not a transitive import graph or full knip equivalent.
- **Orphan routes:** enumerate Next route files, remove route groups, normalize dynamic segments, and look for another code file containing the route's static prefix. Also compare API-spec path templates with exact route templates, adding service-variable bases. Corpus/Express, operation/path-level `servers`, concrete server bases, parameter-name equivalence, dynamic dispatch, proxies and external consumers require manual resolution. A matching string may itself be a comment; a missing one proves nothing about external use.
- **Parallel writers:** group literal Drizzle insert/update payloads by table symbol + sorted column set and by overlapping column. Follow candidate call chains, uniqueness keys, owner/slot predicates and conflict targets manually before calling them “same row.” Nested objects, spreads, raw SQL, aliases and computed payloads are incomplete; overlaps are correlated candidates, not distinct defects.
- **Encoding drift:** inventory literal `provider:` values and credential-looking `-api-key:` / `-token:` / `-key:` strings. Review executable builders and readers against `connection-holding.ts` and `vault/field-grammar.ts`. Distinguish vendor, connector catalogue ID, purpose, vault namespace and UI copy.
- **Retirement markers:** inventory comment lines with legacy/deprecated/shadow/TODO-retire and no same-line issue reference. For reviewed hits, read the whole comment and referenced issue, then use `git blame`, not checkout mtimes. **N = 90 days** for the review threshold; the broad script does not implement issue-state or age filtering.
- **Dead bus edges:** compare literal `publish('event', …)` sites to `packages/bus/src/config.ts` defaults in both directions. Review variable publishers, signed external ingress, independent grant-bound subscriptions, DB overrides and reactor registration before inferring a dead edge.
- **Model audit:** this run's model reviewed deterministic candidates, followed cited source and issue context, and grouped six proposed seams into four confirmed findings plus two rejected generalizations. This was an **in-run discovery-style pass**, not an independently executed discovery-harness/PGX job, benchmark, child run or second reviewer. The brief prohibits child runs; no discovery-harness service was invoked.

The monorepo contains no `howdoi` route→page lookup to extend (tracked-source search); #2978 explicitly places `howdoi.sh` in a workspace discovery skill and tracks the missing `x-ui` contract. Its existing card is the correct owner, not a new route-removal card. No other repository's runtime or gateway config was inferred from a stale local clone.

## Measured sample and detector ranking

[Frozen samples](3345/samples.json) contain each exact candidate, source location(s), verdict, reason, and finding mapping. **Six purposively selected contrast cases per detector** cover plausible signals and confounders; this is not a random sample. The model grouping has its own six-case review. Unreviewed candidates remain candidates, not filed findings.

Here “sample FP rate” means **rejected alarms / reviewed alarms**, i.e. the false-discovery proportion used to estimate review noise. A population classifier FPR, `FP / (FP + TN)`, cannot be measured without sampling non-hits. Rejected alarms include conservative rejections where static evidence cannot establish a dead path; they are not proof that every route/event has a live consumer. No confidence or recall claim is made, and these small, correlated samples must not be extrapolated to the whole repository.

Ranked by practical usefulness after manual review (the model row is synthesis, not an independent detector):

- **1. encodings:** 136 occurrences; reviewed 6, confirmed 2, FP 4; sample FP rate **66.7%** (hit rate 33.3%). Both useful hits map to F2; four corpus `attestation-key:` log prefixes are noise. Recommend a much narrower executable-field guard.
- **2. retirements:** 302 comment lines; reviewed 6, confirmed 2, FP 4; sample FP rate **66.7%** (hit rate 33.3%). Both useful hits map to F3. Broker advisory shadow mode, CSS shadow tokens and a historical note about the replaced approval rail are not retirement work.
- **3. writers:** 462 groups (94 exact column sets + 368 column overlaps); reviewed 6, confirmed 1, FP 5; sample FP rate **83.3%** (hit rate 16.7%). F2 required predicate/upsert review. Common timestamps, authorized status transitions and revocation/expiry flows are not conflicting implementations merely because columns overlap.
- **4. unused:** 1,731 candidates (1,718 exports, 3 files, 10 dependencies); reviewed 6, confirmed 1, FP 5; sample FP rate **83.3%** (hit rate 16.7%). F1 is actionable. `IntentionParams`, `TokenResponse` and `parseGitHubSource` are used inside their defining modules; provision-bootstrap's tsup entry imports sources outside its own directory.
- **5=. routes:** 247 flags (173 no-local-caller + 74 spec-no-exact-handler); reviewed 6, confirmed 0, FP 6; sample FP rate **100.0%** (hit rate 0%). Platform association endpoints, Express corpus routes, the corpus `[operation]` dispatcher and an operation-level server override explain the reviewed flags.
- **5=. bus:** 103 flags (26 no-default-chain + 77 no-literal-publisher); reviewed 6, confirmed 0, FP 6; sample FP rate **100.0%** (hit rate 0%). Absence from defaults is not absence of delivery; literal publication misses dynamic instance events. External app ingress and dynamic event names require an inventory beyond this sweep.
- **Synthesis. model:** 6 proposed seams reviewed, confirmed 4, rejected 2; sample FP rate **33.3%** (hit rate 66.7%). F1–F4 survive source/issue review; “no local caller means orphan” and “no cross-file export use means dead behavior” do not. This is self-review, not independently validated model accuracy.

The conclusion is **not** that a broad sweep has low noise. It does not. Only bounded contracts with explicit ownership/baselines are suitable for warn-only CI; broad candidates belong in periodic human review.

## Ranked findings and filing evidence

### F2 — two credential representations on the same connector key

At the pinned baseline:

- [`anthropic/api/token/route.ts:15–22`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/app/anthropic/api/token/route.ts#L15-L22) supplies verified org-seal provenance to the shared token factory.
- [`connector-token-paste.ts:226,264–290`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/kernel/connector-token-paste.ts#L226-L290) constructs `${opts.id}-api-key:${ownerDid}` and records its reference through [`connector-registry-store.ts:110–143`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/kernel/connector-registry-store.ts#L110-L143).
- [`org-held-connection.ts:85–99`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/kernel/org-held-connection.ts#L85-L99) builds an external-MCP namespace field and directly upserts the same `(ownerDid, provider, purpose, slot)` unique key for primary Anthropic inference.
- [`org-held-brain.ts:37–38`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/inference/org-held-brain.ts#L37-L38) explicitly accepts both shapes; [`org-held-connection-policy.ts:7–8`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/kernel/org-held-connection-policy.ts#L7-L8) still checks provenance through field equality.

This proves parallel representation/maintenance cost, **not** a newly reproduced auth or inference failure. The writer group also includes external-MCP binding rows; those are not automatically the same row. Personal sealing and verified org sealing have distinct authority/custody paths: any convergence must test both and preserve stored read compatibility.

Filing check: read completed #2699, completed #3318 and every comment. #3318 moved vendor/holding/purpose into columns; that is not evidence it promised to unify credential fields. Existing open **[#3319](https://github.com/ima-jin/imajin-ai/issues/3319)**, native parent **[#2699](https://github.com/ima-jin/imajin-ai/issues/2699)**, already covers the unfinished namespace/provenance contract. [Evidence added there](https://github.com/ima-jin/imajin-ai/issues/3319#issuecomment-7823172823); no duplicate remediation issue. New guard child #3635 is separately bounded to advisory CI wiring.

### F3 — connector shadow state remains live after 107 days

Retirement preflight for #1929 requires zero live readers and evidence of production data migration before any old path is removed.

[`schemas/connectors.ts:14–18`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/db/schemas/connectors.ts#L14-L18) says “Shadow, not replacement.”
[`connector-registry-store.ts:16–22,245–246`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/kernel/connector-registry-store.ts#L245-L246) documents fail-open projection writes and directs grant readers to `channel_links`; [`connector-token-paste.ts:299–315`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/kernel/connector-token-paste.ts#L299-L315) still does so.
Blame for both sampled markers is `3a5e43289e`, 2026-09-01: **107 days** before this audit, beyond N=90. The surrounding blocks reference old implementation issues; absence of a same-line reference is not absence of a retirement owner.

Existing **[#1929](https://github.com/ima-jin/imajin-ai/issues/1929)**, native parent **[#1922](https://github.com/ima-jin/imajin-ai/issues/1922)**, owns exactly this intentional deferral. [Evidence added](https://github.com/ima-jin/imajin-ai/issues/1929#issuecomment-7823173166). Its #1926/provider-soak precondition remains authoritative. No gateway/static-key retirement was claimed complete, and no live configuration was inspected.

### F1 — older notification template fork has no production importer

[`src/lib/notify-templates.ts:30–139`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/notify-templates.ts#L30-L139) is an older template array and `getTemplate` implementation with no tracked production import/re-export found by filename search. Last modification: `cb3f157ca`, the kernel service-consolidation move.
The live [`notify/template-store.ts:21,140–147`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/notify/template-store.ts#L21) imports `./templates`, **not** `../notify-templates`. The maintained [`notify/templates.ts:493`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/notify/templates.ts#L493) contains the corresponding sale template plus newer scopes.

Read completed #615 (service consolidation), #1510 (data-driven templates) and #3013 (maintained notification copy), including comments. #1510 deliberately retains the **live** in-code fallback, not this unimported top-level copy. All-state `notify-templates` and `notify duplicate` searches found no cleanup owner. Filed **[#3634](https://github.com/ima-jin/imajin-ai/issues/3634)** as a **native child of [#615](https://github.com/ima-jin/imajin-ai/issues/615)** rather than a standalone post-consolidation gap. No deletion in this spike.

### F4 — event vocabulary still has parallel lifecycle names

[`warp/dispatch.ts:1146`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/warp/dispatch.ts#L1146) publishes `warp.agent.dispatched` alongside `warp.run.*` lifecycle defaults.
[`github/approvals-execution.ts:175`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/apps/kernel/src/lib/github/approvals-execution.ts#L175) publishes `action.approved` alongside `operator.approval.*` / `approval.decision` vocabulary. This is the existing naming inconsistency, not proof of dropped events.

Read open **[#3322](https://github.com/ima-jin/imajin-ai/issues/3322)**, native parent **[#3257](https://github.com/ima-jin/imajin-ai/issues/3257)**; [added current evidence](https://github.com/ima-jin/imajin-ai/issues/3322#issuecomment-7823173522). No new incident card. [`publish.ts:36–45`](https://github.com/ima-jin/imajin-ai/blob/bc5cb43de7e5d3994495431c31377dbaa1e0d418/packages/bus/src/publish.ts#L36-L45) delivers to grant-bound subscribers independently of chain configuration; DB chains override defaults. Neither runtime subscribers nor DB overrides were available to this source-only audit.

## Warn-only CI recommendations

- **Recommend, narrowed encoding detector — [#3635](https://github.com/ima-jin/imajin-ai/issues/3635), native parent [#3319](https://github.com/ima-jin/imajin-ai/issues/3319):** `scripts/ci-guard-connector-encodings.mjs`. Check executable credential builders/provenance against an owner-issue baseline, not arbitrary provider-looking strings. Exclude logs/comments, UI catalogue IDs, migrations and explicit read compatibility. No runtime rewrite or field-value logging. This splits CI wiring from #3319's already-required grammar consistency test.
- **Recommend, explicit retirement metadata — [#3636](https://github.com/ima-jin/imajin-ai/issues/3636), native parent [#3345](https://github.com/ima-jin/imajin-ai/issues/3345):** `scripts/ci-guard-retirement-markers.mjs`. Only explicit retirements carry owner issue, replacement/retained path and review date; resolve block references and use N=90 days. Advisory bounded baseline; broker shadow mode and CSS tokens do not warn. Source age prompts review, never automatic deletion or issue reopening.
- **Do not promote broad unused/writer/route/bus scans yet:** measured noise is 83–100%. Unused analysis needs framework/build/package entry graphs; writer analysis needs AST payloads and row predicates; routes need resolved OpenAPI servers, dynamic handlers and external consumer evidence; bus needs variable publisher resolution, DB chain inventory and subscription/registration evidence. #2978 already owns page/spec `x-ui` metadata. No redundant follow-up cards for these deferred experiments.
- **Do not run the model pass in CI:** it is review assistance, not deterministic proof; the independent PGX/discovery-harness validation remains unmeasured. Before promoting either narrowed guard beyond advisory, require two reviewed runs and a fresh sample of at least 30 warnings with ≤10% false alarms. Both filed guards remain warn-only and never auto-file issues.

Filing checks also read #1701 and #1702, their superseding #1699 and its final ruling: background miners were folded into the now-completed quality-mining epic. They are not existing implementations of these bounded PR guards. No open epic on #3345; no standalone issue was created for an existing seam.

## Acceptance evidence and validation

- **Ranked detector report + measured sample:** the seven ranked rows above and `3345/samples.json`; exact reviewed locations and review reasons are retained, including negative controls and limitations.
- **Every confirmed seam dispositioned:** F1→#3634 / parent #615; F2→#3319 / parent #2699; F3→#1929 / parent #1922; F4→#3322 / parent #3257. Parent links were read back through GitHub's native relationship API.
- **Guard recommendations filed:** #3635 / parent #3319; #3636 / parent #3345, with concrete scopes, exclusions and tests.
- **No production changes:** `git diff --name-only bc5cb43de7e5d3994495431c31377dbaa1e0d418...HEAD` must contain only this report, `docs/verification/3345/samples.json`, `scripts/audit-dead-ends-spike.mjs`, and `scripts/__tests__/audit-dead-ends-spike.test.mjs`.

Run `pnpm --silent test:agent scripts/__tests__/audit-dead-ends-spike.test.mjs` for acceptance-artifact checks, including missing-parent/unfiled-finding/noisy-metric negative controls. Run `node --check scripts/audit-dead-ends-spike.mjs` and rerun the sweep to check its syntax and compare frozen sample membership/counters. The test preserves historical evidence; it does not assert that future product code must retain an audited defect.

The full agent suite runs once at the end. The PR body records exact final-head CI, typecheck and Sonar results, including any failures; this historical report does not predict those gates. No browser, app server, database access or live mutation is required.

**Post-merge verify:** none required for this source/document-only spike. An unattended reviewer can rerun the two commands above on the merged checkout without credentials, then confirm the native issue-parent links; runtime remediation belongs to the linked implementation issues.

## Complete external-write ledger

- PR created: [#3632](https://github.com/ima-jin/imajin-ai/pull/3632).
- Issues created: [#3634](https://github.com/ima-jin/imajin-ai/issues/3634) → parent [#615](https://github.com/ima-jin/imajin-ai/issues/615); [#3635](https://github.com/ima-jin/imajin-ai/issues/3635) → parent [#3319](https://github.com/ima-jin/imajin-ai/issues/3319); [#3636](https://github.com/ima-jin/imajin-ai/issues/3636) → parent [#3345](https://github.com/ima-jin/imajin-ai/issues/3345).
- Issue comments created: [run telemetry on #3345](https://github.com/ima-jin/imajin-ai/issues/3345#issuecomment-7822967205); [F2 on #3319](https://github.com/ima-jin/imajin-ai/issues/3319#issuecomment-7823172823); [F3 on #1929](https://github.com/ima-jin/imajin-ai/issues/1929#issuecomment-7823173166); [F4 on #3322](https://github.com/ima-jin/imajin-ai/issues/3322#issuecomment-7823173522).
- Native relationships created: #3634→#615, #3635→#3319, #3636→#3345. No issues reopened, no external-repo writes, no PR reviews, merges, queue operations, manual CI dispatches or rule changes.
- The final PR verification comment (final SHA plus CI/Sonar links) is linked from the final handoff rather than embedded here, avoiding a self-referential head-SHA commit cycle.
