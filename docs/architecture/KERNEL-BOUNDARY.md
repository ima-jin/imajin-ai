# Kernel boundary: trust layer and agent operations app

## Reading this map

This is an extraction map, not a claim that extraction has happened. The kernel
currently hosts both trust services and the operator harness. **Stays** means
kernel-owned trust implementation or public integration contract; **moves** means
app-owned operations behavior. The harness must integrate as a registered app,
not read kernel tables, import kernel implementation files, borrow the node
signer, or carry copies of kernel authorization policy.

The inventory below is anchored to `main` commit
`520d4d8d1928d627ab6d2764a01248c472636d41`. Paths are repository-relative;
line references in the dependency register refer to that same tree. Every tracked
file in the eleven requested roots is included, including tests, test helpers and
stylesheets. Production and test/support entries are separate for review.
Privacy-sensitive vocabulary filenames are cited through percent-encoded relative
links with neutral labels; decoding the link yields the exact tracked path.

Scope and authority: [#3375](https://github.com/ima-jin/imajin-ai/issues/3375),
parent [#3374](https://github.com/ima-jin/imajin-ai/issues/3374), including its
[superseding comment](https://github.com/ima-jin/imajin-ai/issues/3374#issuecomment-6933300672).
The ruled destination is a **vendor-neutral** private agent operations app, with
Warp as one adapter, assignable as one unit. Plugins, SDKs, loop publishing and
app-contract seams remain public. The map feeds #3366 in the v0.9.0 train;
implementation is the v0.10.0 extraction train, not a mid-flight move. After
cutover, remove the old harness implementation from the kernel in one PR rather
than keeping a second copy. That is source removal, not deletion of historical
data: retain events, receipts, grants and attestations.

Inference and session-command dispositions marked **recommended** below are
working assumptions for dependency analysis, **not rulings**. Ryan must decide
them. If he chooses another option, regenerate the affected boundary edges before
the extraction PR. This documentation changes no runtime contract.

## File-level split rules

### Loop trust rail versus runs projection

`apps/kernel/src/lib/loops/ingest.ts`, `authorize-publisher.ts`, `receipts.ts`,
`receipt-types.ts` and `output-redaction.ts` stay. Signature verification, request
validation, ownership reservation, artifact custody, receipt serialization and
warn-only surface observations stay with that rail. `step-types.ts` validates
published facts; accepting a signed fact is not dispatching a task.

`cycle.ts`, `horizon.ts`, `step-lease-history.ts` and `spend.ts` move their
orchestration/projection behavior. Their existing SQL, node signing and
in-process ingest calls are **not** portable app integrations.

`apps/kernel/src/lib/loops/query.ts` is mixed:
- **Stays**: `listLoops`, `listLoopsPage`, scoped lineage/history SQL and raw
  receipt serialization, because the retained loop APIs and MCP readers use them.
- **Moves**: the `projectHorizon` invocation and horizon-specific response
  composition; `getLastStepEventAt` and `getStepLoopIds` are ops-status readers,
  whose client-side composition moves while their scoped data access must be
  exposed by the public read seam.
- `getLoopWithHistory` must become a raw scoped history primitive rather than
  importing app projection code. Keep storage and authorization in the kernel;
  compute the horizon in the app from authorized events and lease facts.
  `LoopWithHistory` currently includes `Horizon`; replace that private type
  coupling with a public raw response contract, and deliberately version/update
  existing HTTP and MCP consumers. Do not silently drop the existing field.

`apps/kernel/src/lib/loops/spend.ts` similarly cannot take its joins against
`kernel.loops`, `kernel.loop_events` and `usage.incurred` into the app. Move the
run/subject cost allocation and presentation, retain or expose narrowly scoped
ledger/receipt queries on the kernel side, and make the app use those APIs.
`registeredRunIds` and `unregisteredSessionIds` are mixed storage helpers:
their generic membership query belongs behind that kernel read contract, not in
an app holding database credentials.

`apps/kernel/src/lib/loops/bus-chain.ts` stays as a generic chain observer;
its current vendor-event special cases must be replaced by normalized,
principal-attributed facts rather than preserving vendor-agent awareness.

### Console and usage are not wholesale moves

Trust console shell, grants, approvals, vault, reach, organizations, registered
apps, identities and the generic signed-usage feed stay. Runs, horizon, spend,
brief settings, Record lane and ops-liveness behavior move. Shared attention,
approval and signing helpers must be split at their exported behavior, not copied
wholesale into a private app. The dependency register lists the current imports
that prevent removing app code cleanly.

`apps/kernel/src/lib/jin/record-events.ts` moves the Record read-model composition,
not authority to query `registry.system_events`, grant history or approvals
directly. A public, principal-scoped audit read capability is an additional
extraction prerequisite; the loop-event seam alone does not expose this history.
Keep historical organization attribution and revocation semantics in the kernel
read service. The app must not reconstruct authority from membership.

`apps/kernel/src/lib/usage` retains the incurred ledger, emitter registration,
validation, budgets, rollups, reconciliation, receipts and generic billed
ingestion. `warp-incurred.ts`, `warp-credit-rate.ts` and `billed/warp.ts` move
vendor-specific metering and statement conversion. In mixed files,
`billed/statement-connectors.ts` retains the generic billing credential factory
and non-agent billing adapter, but its `warpBilling` binding moves;
`billed/ingest-job.ts` drops that vendor registration; `emitter-health.ts`
retains generic emitter health but moves vendor activity/error interpretation
and removes its dependency on the app's spend module.

## Four public app-contract seams

1. **Gap — registered-app loop event subscription.**
   `apps/kernel/app/api/loops/route.ts` GET calls `requireAuth` and
   `resolveActingDid`, with principal-scoped snapshot reads through
   `apps/kernel/src/lib/loops/query.ts`; it does not implement an app-scoped
   subscription/replay contract. `apps/kernel/src/lib/loops/emit.ts` is an
   internal node-witness publish helper, not a subscriber transport.
   `apps/kernel/src/lib/mcp/tools/loops.ts` already supplies `loops_list` and
   `loops_get` under `loops:read`, with a token gate and live MCP grant gate:
   useful external pull reads, but not the epic's subscription seam.
   Missing: registered-app subscription authority, scoped event delivery,
   replay/cursor and revocation behavior. Do not label existing reads as absent,
   or label an in-process bus observer as an external subscription.
   The generic catch-up mechanism does exist at
   `apps/kernel/app/auth/api/events/subscriptions/catchup/route.ts` and
   `apps/kernel/src/lib/auth/event-subscriptions.ts`, but is session-identity/
   delegation-entitlement based. `packages/auth/src/grant-scopes.ts`
   maps subscribed event types: `loops:publish` has an empty event list and
   no scope maps the loop lifecycle into that catch-up feed. This is a
   missing loop/app entitlement and delivery contract, not a proposal to
   rebuild the entire event system.
2. **Exists — registered-app incurred usage write API.**
   `apps/kernel/app/usage/api/incurred/route.ts` implements
   `POST /usage/api/incurred` with `requireAppAuth` under `usage:emit`,
   active emitter lookup, issuer/acting-for matching, per-row validation,
   deduplication and `usage.incurred` publication. It returns 202 with
   `inserted`, `skipped` and `rejected`. Validation is in
   `apps/kernel/src/lib/usage/incurred-ingest.ts`; registration/caller checks
   are in `apps/kernel/src/lib/usage/emitters-store.ts`.
   Existing proof: `apps/kernel/app/usage/api/incurred/__tests__/route.test.ts`
   and `apps/kernel/src/lib/usage/__tests__/incurred-ingest.test.ts`.
   This proves a write door, not blanket permission to attribute arbitrary
   principals; extraction must preserve verified acting identity and emitter
   authority, not trust an app-selected owner.
3. **Exists — external loop publisher ingest.**
   `apps/kernel/app/api/loops/route.ts` POST reads a bounded request, parses
   it and calls `apps/kernel/src/lib/loops/ingest.ts`; successful signed
   envelopes receive 201 with `ok` and `loopId`.
   `apps/kernel/src/lib/loops/verify-publisher-signature.ts` verifies the
   publisher's current registered key. `authorize-publisher.ts` independently
   requires self-publishing or a live `loops:publish` delegation for the
   claimed principal (the internal node-witness exception is not available
   to the extracted app). A registered app must sign as itself and obtain
   publisher standing; registration alone is not publish authority.
   Existing proof: `apps/kernel/app/api/loops/__tests__/route.test.ts`,
   `apps/kernel/src/lib/loops/__tests__/authorize-publisher.test.ts` and
   `apps/kernel/src/lib/loops/__tests__/publisher-command-boundary.test.ts`.
   A separate-process publisher exercise remains an extraction acceptance
   check; this docs-only review establishes the implemented contract, not a
   claim to have run that exercise.
   Use this signed ingest door, not generic `POST /api/events`:
   `apps/kernel/src/lib/kernel/emittable-events.ts` reserves the loop and
   usage namespaces against generic app event emission.
4. **Gap — registered-app console panels.**
   `apps/kernel/app/jin/page.tsx` statically imports and renders the panels;
   `apps/kernel/app/jin/layout.tsx` provides the authenticated shell.
   `apps/kernel/app/jin/registered-apps-panel.tsx` lists registrations, not
   executable app panels. No registered-app panel manifest, loader or
   authorization-aware extension mechanism exists in this console tree.
   Missing: a public panel declaration/rendering boundary that cannot import
   private app components or widen the shell's acting identity.

These seams are implementation inputs, not work implemented by this PR.
Additional dependencies exposed by the map include scoped audit history,
app-safe usage/billing reads and command transport (subject to Ryan's ruling);
the four epic checkboxes are not a license to read other kernel tables.

## Open question: inference — Ryan's call

**Option A (recommended): stays.** Retain the inference trust service:
`apps/kernel/src/lib/inference`, `apps/kernel/app/infer` and
`apps/kernel/app/api/inference`, including `/infer/v1/self`.
`auth.ts` and `route-context.ts` resolve verified app/session and organization
context; `brain.ts`/`org-held-brain.ts` enforce credential authority;
`spend-cap.ts` and `usage-ledger.ts` enforce/record principal-attributed usage.
The compatibility adapters are model-service adapters, not vendor-agent
orchestration. The extracted harness calls this public service when needed.
Capture/consent/resolution and vocabulary contracts remain public inference
capabilities rather than becoming private harness internals.

**Option B: moves.** Put inference execution/capture in a separately registered
service while retaining `/infer/v1/self` discovery, grants, vault authority and
metered usage in the kernel. This requires new remote credential/inference
mediation and migration of existing callers, not simply moving the directory.
It is a broader contract change than extracting ops.

Recommendation: A, removing the direct vendor-agent connector dependency in
`http-connector-authority.ts` by inversion. Existing domain vocabularies are
not evidence that private ops code belongs in the kernel; keep the public
vocabulary contract and review domain ownership separately.
All inference inventory rows are **stays (recommended; awaiting Ryan)**.

## Open question: session commands — Ryan's call

**Option A (recommended): stays for authority, not orchestration.**
Retain the five `apps/kernel/src/lib/jin/session-command*.ts` files as the
public authority/receipt contract, splitting mixed responsibilities during
extraction:
- `session-command-contract.ts`: signed frames, bounded payload schemas,
  approval bindings and outcomes are a public interoperable contract.
- `session-command-authority.ts`: current keys, service-of standing and
  verified loop-origin ownership are trust decisions.
- `session-command-intake.ts`: validate publisher signatures, correlation,
  lineage, freshness and immutable approval/outcome evidence in the kernel.
- `session-command-store.ts`: keep principal-scoped proofs, atomic command
  claims and retained outcome/child-lineage evidence in kernel custody.
- `session-commands.ts`: keep prepare/verify and principal countersignature
  enforcement; move `pushOwnAgent` transport and the orchestration part of
  deliver/dispatch behind an authorized app-facing command/receipt seam.
  Do not export node signing keys, internal transport credentials or a
  database transaction object to an app. Approval CAS plus durable command
  claims remain one kernel-owned authority operation.

**Option B: moves.** Move the entire command rail into the harness and keep only
generic grants, approval decisions and signed loop receipts in the kernel.
Before removal this needs an app-owned command store, public origin/binding
proof access and a replacement for kernel approval execution's current imports.
It must not let the harness infer command authority from a run label or session.

Recommendation: A. The current code performs live key/agent/lineage checks and
couples signed commands to operator approval decisions; moving it wholesale
would move trust policy, not just orchestration. The inventory's five rows and
`apps/kernel/app/jin/api/internal/session-events/route.ts` therefore **stay (recommended;
awaiting Ryan)**. Runs controls and their browser transport client move;
the retained approval UI calls a public signing/authority contract instead of
importing an ops client. No existing public registered-app command-delivery
API is claimed here.

The two proposed decision lines are [submitted for Ryan on #3374](https://github.com/ima-jin/imajin-ai/issues/3374#issuecomment-7744106067); neither option
is treated as `DECISION ruled` in this map. Private-repository analysis tooling
and licensing costs remain an epic concern, not a decision made here.

## Import-resolution vocabulary and audit method

Each source→target edge below names the source line and a real target file.
The scan covers tracked TS/JS files across the repository, resolving kernel
`@/` aliases, relative files and index modules; it includes static imports,
type imports, re-exports and literal dynamic imports/require calls. Tests and
fixtures are included separately. Bare third-party packages are not
kernel-file imports; constructed module paths and non-import URL/data
references require cutover review, not a claim of whole-program analysis.
Outside the explicit move set, callers are conservatively treated as staying.

Only these three dispositions are used:
- **moves with it**: move only the named ops branch/export/test case with the
  target; keep a mixed source's generic trust behavior in the kernel.
- **becomes an API call**: replace an implementation dependency with an
  authenticated public request; a missing endpoint is a prerequisite, not
  permission to retain a private import.
- **is inverted**: the kernel owns a neutral contract/data input; app behavior
  is supplied externally, or app-only composition is removed from the kernel.
  A runtime plugin that imports a private module is not an inversion.

For moves→stays dependencies, the same rule forbids private implementation
imports: use registered-app APIs and published public contracts/SDKs, with
verified personal or acting-organization attribution. In particular,
`src/lib/warp` and `src/lib/loops/cycle.ts` must stop using the node signer,
`src/db`, vault internals and direct ledger/history reads when moved.
Type-only edges are not excused: publish neutral contracts rather than
importing a private app type. The file-level register is followed by the
additional symbol-level edges in files whose ownership is mixed.

## Stay→move import register

### Production and operational scripts

14 literal import edges under the stated working assumptions.

- `apps/kernel/app/jin/operator-approvals-panel.tsx`:88 → `apps/kernel/app/jin/session-command-client.ts` (static) — **becomes an API call**: Keep neutral principal signing public; invoke the public command prepare/authority API rather than the ops client's private runs route. Registered-app command delivery remains a gap pending Ryan's ruling.
- `apps/kernel/app/jin/page.tsx`:15 → `apps/kernel/app/jin/spend-panel.tsx` (static) — **is inverted**: Replace this static app panel with a registered-app console declaration; extension seam is a gap.
- `apps/kernel/app/jin/page.tsx`:16 → `apps/kernel/app/jin/runs-panel.tsx` (static) — **is inverted**: Replace this static app panel with a registered-app console declaration; extension seam is a gap.
- `apps/kernel/app/jin/page.tsx`:19 → `apps/kernel/app/jin/record-panel.tsx` (static) — **is inverted**: Replace this static app panel with a registered-app console declaration; extension seam is a gap.
- `apps/kernel/app/jin/summary-attention.ts`:2 → `apps/kernel/src/lib/jin/runs-lane.ts` (static) — **moves with it**: Move runNeedsAction with runs-lane; retain trust-card attention exports here.
- `apps/kernel/src/lib/github/connector.ts`:1380 → `apps/kernel/src/lib/github/loop-observe.ts` (dynamic) — **moves with it**: Move the loop-observation bridge to the app; retain generic connector events/public publishing.
- `apps/kernel/src/lib/inference/http-connector-authority.ts`:45 → `apps/kernel/src/lib/warp/connector.ts` (dynamic) — **is inverted**: Replace vendor-agent switch case with public app/connector authority metadata; never load private adapter code.
- `apps/kernel/src/lib/kernel/org-provider-management.ts`:11 → `apps/kernel/app/warp/api/environment/route.ts` (static) — **moves with it**: Move only the vendor environment/settings branch; retain organization management and custody checks.
- `apps/kernel/src/lib/loops/query.ts`:20 → `apps/kernel/src/lib/loops/horizon.ts` (static) — **is inverted**: Return scoped raw history/lease facts; app computes horizon using public types, not a kernel-imported projector.
- `apps/kernel/src/lib/mcp/tools/index.ts`:15 → `apps/kernel/src/lib/mcp/tools/warp.ts` (static) — **is inverted**: Remove static ops tools from kernel ALL_TOOLS; discover/invoke them at the registered app boundary.
- `apps/kernel/src/lib/mcp/tools/index.ts`:19 → `apps/kernel/src/lib/mcp/tools/cycle.ts` (static) — **is inverted**: Remove static ops tools from kernel ALL_TOOLS; discover/invoke them at the registered app boundary.
- `apps/kernel/src/lib/usage/billed/ingest-job.ts`:25 → `apps/kernel/src/lib/usage/billed/warp.ts` (static) — **moves with it**: Move only the vendor-agent provider registration/reader invocation; generic billed ingestion stays.
- `apps/kernel/src/lib/usage/emitter-health.ts`:3 → `apps/kernel/src/lib/loops/spend.ts` (static) — **is inverted**: Retain a generic kernel membership query contract; ops health consumes public reads, not app spend helpers.
- `scripts/backfill-warp-briefs.ts`:19 → `apps/kernel/src/lib/warp/brief-backfill.ts` (dynamic) — **moves with it**: Move the vendor backfill entrypoint; media custody must be invoked through public app APIs.
### Tests and fixtures

32 literal import edges under the stated working assumptions.

- `apps/kernel/app/__tests__/options-preflight.test.ts`:35 → `apps/kernel/app/jin/api/events/route.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/app/__tests__/options-preflight.test.ts`:60 → `apps/kernel/app/warp/api/dispatch/route.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/app/__tests__/options-preflight.test.ts`:61 → `apps/kernel/app/warp/api/environment/route.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/app/__tests__/options-preflight.test.ts`:62 → `apps/kernel/app/warp/api/runs/[runId]/cancel/route.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/app/__tests__/options-preflight.test.ts`:63 → `apps/kernel/app/warp/api/runs/[runId]/conversation/route.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/app/__tests__/options-preflight.test.ts`:64 → `apps/kernel/app/warp/api/runs/[runId]/followups/route.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/app/__tests__/options-preflight.test.ts`:65 → `apps/kernel/app/warp/api/runs/[runId]/route.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/app/__tests__/options-preflight.test.ts`:66 → `apps/kernel/app/warp/api/runs/[runId]/transcript/route.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/app/__tests__/options-preflight.test.ts`:67 → `apps/kernel/app/warp/api/runs/route.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/app/api/loops/receipts/__tests__/route.test.ts`:34 → `apps/kernel/src/lib/loops/__tests__/horizon-fixtures.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/app/jin/__tests__/page.render.test.tsx`:10 → `apps/kernel/src/lib/jin/__tests__/runs-fixture.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/app/jin/__tests__/summary-attention.test.ts`:2 → `apps/kernel/src/lib/jin/__tests__/runs-fixture.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/inference/__tests__/org-held-inference.integration.test.ts`:72 → `apps/kernel/app/warp/api/runs/route.ts` (static) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/kernel/__tests__/external-mcp.integration.test.ts`:86 → `apps/kernel/src/lib/warp/connector.ts` (static) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/loops/__tests__/ingest.test.ts`:38 → `apps/kernel/src/lib/loops/__tests__/horizon-fixtures.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/loops/__tests__/projection-integration.test.ts`:9 → `apps/kernel/src/lib/loops/__tests__/horizon-fixtures.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/loops/__tests__/query.test.ts`:26 → `apps/kernel/src/lib/loops/__tests__/horizon-fixtures.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/loops/__tests__/step-types.test.ts`:4 → `apps/kernel/src/lib/loops/__tests__/horizon-fixtures.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/loops/__tests__/surface-lease.test.ts`:13 → `apps/kernel/src/lib/loops/__tests__/horizon-fixtures.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/mcp/__tests__/agent-usage-parity.test.ts`:11 → `apps/kernel/src/lib/warp/__tests__/run-access-stub.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/mcp/__tests__/agent-usage-parity.test.ts`:22 → `apps/kernel/src/lib/warp/dispatch.ts` (type) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/mcp/__tests__/agent-usage-parity.test.ts`:44 → `apps/kernel/src/lib/mcp/tools/warp.ts` (dynamic) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/mcp/__tests__/agent-usage-parity.test.ts`:49 → `apps/kernel/src/lib/mcp/tools/warp.ts` (static) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/mcp/__tests__/agent-usage-parity.test.ts`:50 → `apps/kernel/app/warp/api/dispatch/route.ts` (static) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/notify/__tests__/approval-inbox-count.integration.test.ts`:7 → `apps/kernel/src/lib/jin/__tests__/pglite-record-events-harness.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/notify/__tests__/pglite-connector-inbox-harness.ts`:20 → `apps/kernel/src/lib/jin/__tests__/pglite-record-events-harness.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/notify/__tests__/reach-approvals-recovery.integration.test.ts`:7 → `apps/kernel/src/lib/jin/__tests__/pglite-record-events-harness.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/usage/__tests__/budget-ledger.test.ts`:6 → `apps/kernel/src/lib/warp/__tests__/run-fixture.ts` (static) — **is inverted**: Keep neutral public-contract fixtures/schema helpers available to trust tests; private ops fixtures cannot be imported.
- `apps/kernel/src/lib/usage/__tests__/budget-ledger.test.ts`:19 → `apps/kernel/src/lib/usage/warp-incurred.ts` (static) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/usage/billed/__tests__/billing-seal-ingest.test.ts`:72 → `apps/kernel/app/warp/api/billing-key/route.ts` (static) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/usage/billed/__tests__/statement-routes.test.ts`:23 → `apps/kernel/app/warp/api/billing-key/route.ts` (static) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.
- `apps/kernel/src/lib/usage/billed/__tests__/statements.test.ts`:2 → `apps/kernel/src/lib/usage/billed/warp.ts` (static) — **moves with it**: Move this ops-specific test case/import with its target; keep unrelated trust cases in the kernel suite.

### Mixed-file symbol/response edges

These are additional to the 46 whole-file edges above. They prevent a
file-level “stays” classification from concealing moved behavior.

- `apps/kernel/src/lib/notify/operator-approvals-service.ts`:52 → `apps/kernel/src/lib/jin/session-commands.ts` (`commandService` dynamic import, including `deliverSessionCommand`) — **is inverted**: retain verify/binding checks and atomic approval/command persistence locally; hand delivery to an authorized external transport, never import the app implementation. Its line 50 type query must narrow to the retained public authority contract rather than include app delivery exports.
- `apps/kernel/src/lib/usage/billed/ingest-job.ts`:27 → `apps/kernel/src/lib/usage/billed/statement-connectors.ts` (`warpBilling` beside retained `kimiBilling`) — **moves with it**: move only the vendor-agent binding/registration; the other billing reader keeps the generic factory.
- `apps/kernel/app/api/loops/[loopId]/route.ts`:13 → `apps/kernel/src/lib/loops/query.ts` (`getLoopWithHistory`, currently returns `horizon`) — **is inverted**: retain raw scoped facts and explicitly evolve the response contract; the app composes horizon.
- `apps/kernel/src/lib/mcp/tools/loops.ts`:35 → `apps/kernel/src/lib/loops/query.ts` (`getLoopWithHistory`, currently returns `horizon`) — **is inverted**: retain scoped MCP fact reads and public schema; move ops projection out with a deliberate compatibility transition.
- `apps/kernel/app/jin/__tests__/summary-attention.test.ts`:3 → `apps/kernel/app/jin/summary-attention.ts` (`runNeedsAction` beside trust-card helpers) — **moves with it**: move run-attention assertions only; keep trust-card assertions here.
- `apps/kernel/src/lib/jin/__tests__/session-commands.test.ts`:15 → `apps/kernel/src/lib/jin/session-commands.ts` (`dispatchSessionCommand` among authority helpers) — **moves with it**: move orchestration/transport cases; retain signature, origin, expiry, approval and replay authority tests.
- `apps/kernel/src/lib/notify/__tests__/operator-approvals-service.test.ts`:51 → `apps/kernel/src/lib/jin/session-commands.ts` (`SessionCommandError` re-export from a mixed service) — **is inverted**: retain this public authority error independently of delivery; split the test's whole-service mock so moved delivery is a neutral contract while kernel approval/command authority remains exercised.
- `apps/kernel/src/lib/loops/__tests__/output-sql.test.ts`:16 → `apps/kernel/src/lib/loops/query.ts` (`getLoopWithHistory`) — **is inverted**: retain raw output/history assertions; split out any horizon response expectations.
- `apps/kernel/src/lib/loops/__tests__/projection-integration.test.ts`:8 → `apps/kernel/src/lib/loops/query.ts` (`getLoopWithHistory`) — **is inverted**: retain ingest/projection custody assertions; run app horizon composition against public facts.
- `apps/kernel/src/lib/loops/__tests__/query.test.ts`:24 → `apps/kernel/src/lib/loops/query.ts` (mixed readers) — **moves with it**: move horizon/status-composition cases, leaving scoped SQL/history isolation tests in the kernel.
- `apps/kernel/src/lib/loops/__tests__/signed-receipts.test.ts`:32 → `apps/kernel/src/lib/loops/query.ts` (`getLoopWithHistory`) — **is inverted**: preserve raw signed-receipt assertions independently of app projection.
- `apps/kernel/src/lib/loops/__tests__/surface-lease.test.ts`:12 → `apps/kernel/src/lib/loops/query.ts` (`getLoopWithHistory`) — **is inverted**: preserve scoped lease/history facts independently of app horizon state.

Retained imports of `listLoops` alone, `kimiBilling` alone and trust-card
attention helpers do not cross ownership and therefore need no ops resolution.
Recommended retained session-command authority imports likewise do not cross;
if Ryan chooses the wholesale move, enumerate those callers anew, including
`apps/kernel/src/lib/notify/operator-approval-session-outcome.ts`,
`apps/kernel/src/lib/ws/session-commands.js` and their tests/transport wiring.

## Complete requested-root inventory

587 tracked files: 307 production/style files and 280 test/support files. A mixed file has one primary owner plus an explicit export/branch split above; a “stays” label is not permission to keep its listed ops dependency.

### `apps/kernel/src/lib/warp`

#### Production/styles

- `apps/kernel/src/lib/warp/brief-backfill.ts` — **moves**: Vendor-agent brief backfill belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/brief-filing.ts` — **moves**: Vendor-agent brief filing belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/brief-ledger.ts` — **moves**: Vendor-agent brief ledger belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/brief-limit.ts` — **moves**: Vendor-agent brief limit belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/brief.ts` — **moves**: Vendor-agent brief belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/connector.ts` — **moves**: Vendor-agent connector belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/corpus-context.ts` — **moves**: Vendor-agent corpus context belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/dispatch.ts` — **moves**: Vendor-agent dispatch belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/environment.ts` — **moves**: Vendor-agent environment belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/environments.ts` — **moves**: Vendor-agent environments belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/errors.ts` — **moves**: Vendor-agent errors belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/loop-emit.ts` — **moves**: Vendor-agent loop emit belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/loop-refs.ts` — **moves**: Vendor-agent loop refs belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/reconcile-blocked.ts` — **moves**: Vendor-agent reconcile blocked belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/route-context.ts` — **moves**: Vendor-agent route context belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/route-errors.ts` — **moves**: Vendor-agent route errors belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/run-access.ts` — **moves**: Vendor-agent run access belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/run-watch-sweep.ts` — **moves**: Vendor-agent run watch sweep belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/scope-manifest.ts` — **moves**: Vendor-agent scope manifest belongs to the app adapter, not kernel trust policy.
- `apps/kernel/src/lib/warp/usage-sweep.ts` — **moves**: Vendor-agent usage sweep belongs to the app adapter, not kernel trust policy.

#### Tests/support

- `apps/kernel/src/lib/warp/__tests__/brief-filing.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/brief-ledger.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/connector.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/corpus-context.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/dispatch.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/environment.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/environments-spec.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/loop-emit.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/loop-refs.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/reconcile-blocked.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/route-context.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/route-errors.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/run-access-storage.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/run-access-stub.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/run-access.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/run-fixture.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/run-watch-sweep.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/scope-manifest.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/terminal-publish-claim-race.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/usage-hook.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/usage-sweep.postgres.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/usage-sweep.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/warp-run-loop-bridge.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/warp/__tests__/watch-run.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.

### `apps/kernel/src/lib/loops`

#### Production/styles

- `apps/kernel/src/lib/loops/artifact-store.ts` — **stays**: Principal- and loop-scoped custody of redacted, content-addressed output.
- `apps/kernel/src/lib/loops/authorize-publisher.ts` — **stays**: Live publisher authority is independent of signature possession.
- `apps/kernel/src/lib/loops/bus-chain.ts` — **stays**: Generic signed chain observations stay; invert vendor-event principal mapping.
- `apps/kernel/src/lib/loops/cycle.ts` — **moves**: Cycle phases, child linkage and lifecycle orchestration belong to the app; replace SQL/signing with public rails.
- `apps/kernel/src/lib/loops/emit.ts` — **stays**: Internal node-witness observations are kernel trust evidence, not an external app transport.
- `apps/kernel/src/lib/loops/horizon.ts` — **moves**: Ranked horizon zones, exit conditions and run projection are ops composition.
- `apps/kernel/src/lib/loops/ingest.ts` — **stays**: Verify authority and signed facts before durable kernel publication.
- `apps/kernel/src/lib/loops/output-redaction.ts` — **stays**: Credential-safe receipt/output facts are a trust boundary.
- `apps/kernel/src/lib/loops/output-validation.ts` — **stays**: Bounded credential-free JSON/output schemas protect ingest.
- `apps/kernel/src/lib/loops/prepare-output.ts` — **stays**: Ownership reservation and redacted output persistence remain kernel custody.
- `apps/kernel/src/lib/loops/query.ts` — **stays**: Mixed: scoped registry/history SQL stays; horizon and ops-status composition move behind the read seam.
- `apps/kernel/src/lib/loops/read-request.ts` — **stays**: Bounded HTTP body parsing protects the public loop rail.
- `apps/kernel/src/lib/loops/receipt-types.ts` — **stays**: Signed receipt lookup request validation is public contract.
- `apps/kernel/src/lib/loops/receipts.ts` — **stays**: Authorized, signature-bound receipt lookup belongs to the trust rail.
- `apps/kernel/src/lib/loops/serialize.ts` — **stays**: Raw scoped loop/event serialization is public read-contract data.
- `apps/kernel/src/lib/loops/spend.ts` — **moves**: Mixed: run/subject cost composition moves; scoped SQL and membership helpers require kernel APIs.
- `apps/kernel/src/lib/loops/step-lease-history.ts` — **moves**: Historical lease replay used by the ops horizon moves with projection.
- `apps/kernel/src/lib/loops/step-types.ts` — **stays**: Public signed step-fact validation stays, independent of scheduling.
- `apps/kernel/src/lib/loops/surface-conflict.ts` — **stays**: Node-signed warn-only collision facts stay with ingest.
- `apps/kernel/src/lib/loops/surface-lease-policy.ts` — **stays**: Public observation lease lifetime stays with the trust rail.
- `apps/kernel/src/lib/loops/surface-lease.ts` — **stays**: Durable signed surface observations and ownership collision policy stay.
- `apps/kernel/src/lib/loops/surface-query.ts` — **stays**: Principal-scoped lease/conflict fact reads are kernel-owned.
- `apps/kernel/src/lib/loops/types.ts` — **stays**: Public loop envelope, references and publisher-signature parsing stay.
- `apps/kernel/src/lib/loops/verify-publisher-signature.ts` — **stays**: Current publisher-key verification is kernel authority.
- `apps/kernel/src/lib/loops/verify-stored-receipt.ts` — **stays**: Historical proof/artifact integrity verification is a trust service.

#### Tests/support

- `apps/kernel/src/lib/loops/__tests__/artifact-store.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/authorize-publisher.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/bus-chain.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/cycle-signing-integration.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/cycle.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/emit.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/horizon-binding.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/horizon-contract.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/horizon-fixtures.ts` — **moves**: Signed step/lease fixtures move with horizon tests; invert shared trust-test fixture dependencies.
- `apps/kernel/src/lib/loops/__tests__/horizon-lease-history.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/horizon-publisher.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/horizon.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/ingest.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/output-fixtures.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/output-redaction.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/output-sql.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/projection-integration.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/publisher-command-boundary.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/query.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/read-request.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/signed-receipts.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/spend.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/step-types.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/surface-ingest.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/surface-lease.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/surface-query.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/types.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/loops/__tests__/verify-publisher-signature.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.

### `apps/kernel/src/lib/jin`

#### Production/styles

- `apps/kernel/src/lib/jin/front-door.ts` — **stays**: Reach topics, admission tiers and owned gate configuration are trust-console support.
- `apps/kernel/src/lib/jin/grant-activity.ts` — **stays**: Grant cleanup/activity projection supports retained authorization UI.
- `apps/kernel/src/lib/jin/grants-lane.ts` — **stays**: Live and historical app/delegation/vault authority remains in the trust console.
- `apps/kernel/src/lib/jin/ops-liveness-contract.ts` — **moves**: Ops watchdog observation vocabulary moves with the operations app; public emission stays generic.
- `apps/kernel/src/lib/jin/ops-liveness.ts` — **moves**: Watchdog restart evidence composition moves; kernel attestation persistence remains a public rail.
- `apps/kernel/src/lib/jin/record-events.ts` — **moves**: Record-lane composition moves; scoped audit/grant/approval access requires a kernel API.
- `apps/kernel/src/lib/jin/runs-lane.ts` — **moves**: Blocked-run ordering, trees and conflicts are ops presentation.
- `apps/kernel/src/lib/jin/session-command-authority.ts` — **stays** (recommended; awaiting Ryan): Recommended: current keys, serving-agent standing and loop-origin checks stay as public authority.
- `apps/kernel/src/lib/jin/session-command-contract.ts` — **stays** (recommended; awaiting Ryan): Recommended: signed command, binding and outcome schemas stay public.
- `apps/kernel/src/lib/jin/session-command-intake.ts` — **stays** (recommended; awaiting Ryan): Recommended: signed outcome correlation, freshness and lineage checks stay in trust custody.
- `apps/kernel/src/lib/jin/session-command-store.ts` — **stays** (recommended; awaiting Ryan): Recommended: atomic command claims and retained outcome/origin proofs stay in kernel custody.
- `apps/kernel/src/lib/jin/session-commands.ts` — **stays** (recommended; awaiting Ryan): Recommended mixed split: prepare/verify authority stays; transport and dispatch orchestration move by inversion.
- `apps/kernel/src/lib/jin/spend-lane.ts` — **moves**: Provider trend/cap presentation moves; read kernel usage/cap APIs, not tables.
- `apps/kernel/src/lib/jin/spend-registry.ts` — **moves**: Run/issue/PR spend aggregation and fallback composition are ops behavior.
- `apps/kernel/src/lib/jin/spend-route-gate.ts` — **moves**: Ops route admission wrapper moves; app authentication must use public authority, not operator internals.
- `apps/kernel/src/lib/jin/spend-shared.ts` — **moves**: Vendor run costs and issue-link heuristics are app-owned spend behavior.

#### Tests/support

- `apps/kernel/src/lib/jin/__tests__/front-door.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/grant-activity.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/grants-lane.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/ops-liveness.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/pglite-record-events-harness.ts` — **moves**: Record-model harness moves; retain a neutral approval-schema fixture for trust tests by inversion.
- `apps/kernel/src/lib/jin/__tests__/record-events.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/runs-fixture.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/runs-lane.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/session-commands.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/spend-lane.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/spend-registry.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/jin/__tests__/spend-shared.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.

### `apps/kernel/src/lib/inference`

#### Production/styles

- `apps/kernel/src/lib/inference/anthropic-messages/forward.ts` — **stays** (recommended; awaiting Ryan): Recommended: forward supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/anthropic-messages/route-support.ts` — **stays** (recommended; awaiting Ryan): Recommended: route support supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/auth.ts` — **stays** (recommended; awaiting Ryan): Recommended: verified app/session scope and principal admission remain shared trust authority.
- `apps/kernel/src/lib/inference/brain-http-errors.ts` — **stays** (recommended; awaiting Ryan): Recommended: brain http errors supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/brain.ts` — **stays** (recommended; awaiting Ryan): Recommended: credential-authorized model selection stays a trust service.
- `apps/kernel/src/lib/inference/capture.ts` — **stays** (recommended; awaiting Ryan): Recommended: consent-governed gesture capture remains a public inference service.
- `apps/kernel/src/lib/inference/completions/anthropic-adapter.ts` — **stays** (recommended; awaiting Ryan): Recommended: anthropic adapter supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/completions/errors.ts` — **stays** (recommended; awaiting Ryan): Recommended: errors supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/completions/message-mapping.ts` — **stays** (recommended; awaiting Ryan): Recommended: message mapping supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/completions/openai-compatible-adapter.ts` — **stays** (recommended; awaiting Ryan): Recommended: openai compatible adapter supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/completions/response-mapping.ts` — **stays** (recommended; awaiting Ryan): Recommended: response mapping supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/completions/types.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference/capture/consent contract types stay public.
- `apps/kernel/src/lib/inference/consent.ts` — **stays** (recommended; awaiting Ryan): Recommended: consent gate and confirmed-intent authority stay public.
- `apps/kernel/src/lib/inference/context.ts` — **stays** (recommended; awaiting Ryan): Recommended: authorized context gathering stays with the inference service.
- `apps/kernel/src/lib/inference/embeddings.ts` — **stays** (recommended; awaiting Ryan): Recommended: embeddings supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/http-connector-authority.ts` — **stays** (recommended; awaiting Ryan): Recommended mixed split: generic grant readiness stays; invert the vendor-agent connector case.
- `apps/kernel/src/lib/inference/inference-burn-down.ts` — **stays** (recommended; awaiting Ryan): Recommended: scoped inference budget measurement stays with enforcement.
- `apps/kernel/src/lib/inference/metadata-validation.ts` — **stays** (recommended; awaiting Ryan): Recommended: metadata validation supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/model-catalog.ts` — **stays** (recommended; awaiting Ryan): Recommended: model catalog supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/model-limits.ts` — **stays** (recommended; awaiting Ryan): Recommended: model limits supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/offered-models.ts` — **stays** (recommended; awaiting Ryan): Recommended: offered models supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/org-held-brain.ts` — **stays** (recommended; awaiting Ryan): Recommended: organization custody, member consent and credential authority stay shared.
- `apps/kernel/src/lib/inference/org-inference-safety.ts` — **stays** (recommended; awaiting Ryan): Recommended: org inference safety supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/policy.ts` — **stays** (recommended; awaiting Ryan): Recommended: inference execution under resolved authority stays shared.
- `apps/kernel/src/lib/inference/presence-brain.ts` — **stays** (recommended; awaiting Ryan): Recommended: presence brain supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/presence-query-usage.ts` — **stays** (recommended; awaiting Ryan): Recommended: presence query usage supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/pricing.ts` — **stays** (recommended; awaiting Ryan): Recommended: pricing supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/resolve.ts` — **stays** (recommended; awaiting Ryan): Recommended: signed resolution receipts and intent attribution stay public.
- `apps/kernel/src/lib/inference/route-context.ts` — **stays** (recommended; awaiting Ryan): Recommended: verified personal/acting-organization context stays shared.
- `apps/kernel/src/lib/inference/route-discovery-store.ts` — **stays** (recommended; awaiting Ryan): Recommended: route discovery store supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/route-discovery.ts` — **stays** (recommended; awaiting Ryan): Recommended: route discovery supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/self-discovery-card.ts` — **stays** (recommended; awaiting Ryan): Recommended: self discovery card supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/self-discovery-connectors.ts` — **stays** (recommended; awaiting Ryan): Recommended: self discovery connectors supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/self-discovery-grants.ts` — **stays** (recommended; awaiting Ryan): Recommended: self discovery grants supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/self-discovery.ts` — **stays** (recommended; awaiting Ryan): Recommended: self discovery supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/session-headers.ts` — **stays** (recommended; awaiting Ryan): Recommended: session headers supports the authorized, metered public inference service.
- `apps/kernel/src/lib/inference/spend-cap.ts` — **stays** (recommended; awaiting Ryan): Recommended: declared cap validation/enforcement is trust policy, not ops dashboard logic.
- `apps/kernel/src/lib/inference/types.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference/capture/consent contract types stay public.
- `apps/kernel/src/lib/inference/usage-ledger.ts` — **stays** (recommended; awaiting Ryan): Recommended: principal-attributed incurred writes and publication stay in kernel custody.
- [domain vocabulary module](../../apps/kernel/src/lib/inference/vocabulary/%61%67%72%69%66%6F%72%74%72%65%73%73.ts) — **stays** (recommended; awaiting Ryan): Recommended: intent-vocabulary implementation remains with public inference pending domain-ownership review.
- `apps/kernel/src/lib/inference/vocabulary/contract.ts` — **stays** (recommended; awaiting Ryan): Recommended: pluggable vocabulary type contract remains public, not private ops IP.
- `apps/kernel/src/lib/inference/vocabulary/imajin.ts` — **stays** (recommended; awaiting Ryan): Recommended: intent-vocabulary implementation remains with public inference pending domain-ownership review.
- `apps/kernel/src/lib/inference/vocabulary/index.ts` — **stays** (recommended; awaiting Ryan): Recommended: current vocabulary registry remains with inference pending a separate domain-ownership review.

#### Tests/support

- `apps/kernel/src/lib/inference/__tests__/assigned-org-bot.integration.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/auth.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/brain-errors-test-support.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/brain-http-errors.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/brain.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/capture.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/consent.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/context.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/embeddings.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/http-connector-authority.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/inference-burn-down.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/metadata-validation.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/model-catalog.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/model-limits.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/org-held-inference.integration.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/org-held-self-grant.integration.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/org-inference-safety.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/policy.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/presence-query-usage.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/pricing.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/resolve.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/route-context.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/route-discovery-store.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/route-discovery.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/seed-org-with-assigned-bot.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/self-discovery-connectors.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/self-discovery-grants.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/self-discovery.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/spend-cap.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/__tests__/usage-ledger.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/anthropic-messages/__tests__/forward.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/anthropic-messages/__tests__/route-support.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/completions/__tests__/anthropic-adapter.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/completions/__tests__/errors.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/completions/__tests__/message-mapping.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/completions/__tests__/openai-compatible-adapter.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/completions/__tests__/response-mapping.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- [domain vocabulary test](../../apps/kernel/src/lib/inference/vocabulary/__tests__/%61%67%72%69%66%6F%72%74%72%65%73%73.test.ts) — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/inference/vocabulary/__tests__/imajin.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.

### `apps/kernel/src/lib/mcp`

#### Production/styles

- `apps/kernel/src/lib/mcp/agent-binding.ts` — **stays**: Public agent binding MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/connection-selector.ts` — **stays**: Public connection selector MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/corpus-denial.ts` — **stays**: Public corpus denial MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/mcp-grant.ts` — **stays**: Public mcp grant MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/oauth-config.ts` — **stays**: Public oauth config MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/oauth-redirect.ts` — **stays**: Public oauth redirect MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/protocol.ts` — **stays**: Public protocol MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/reach-resource.ts` — **stays**: Public reach resource MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/reach.ts` — **stays**: Public reach MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/scope-manifest.ts` — **stays**: Public scope manifest MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/server.ts` — **stays**: Public server MCP transport/authority support is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/buzz.ts` — **stays**: Public buzz MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/connections.ts` — **stays**: Public connections MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/corpus.ts` — **stays**: Public corpus MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/cycle.ts` — **moves**: Ops tool definitions move to the registered app; retain only public kernel trust tools.
- `apps/kernel/src/lib/mcp/tools/discord.ts` — **stays**: Public discord MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/discovery.ts` — **stays**: Public discovery MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/github.ts` — **stays**: Public github MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/google-business-profile.ts` — **stays**: Public google business profile MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/google-calendar.ts` — **stays**: Public google calendar MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/google-drive.ts` — **stays**: Public google drive MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/google-gmail.ts` — **stays**: Public google gmail MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/google-meet.ts` — **stays**: Public google meet MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/google-reader-tool.ts` — **stays**: Public google reader tool MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/google-search-console.ts` — **stays**: Public google search console MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/index.ts` — **stays**: Shared tool lookup/connection wrapper stays; invert static ops-tool registration.
- `apps/kernel/src/lib/mcp/tools/inference.ts` — **stays**: Public inference MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/loops.ts` — **stays**: Scoped loop fact readers stay; horizon composition must leave the kernel response contract deliberately.
- `apps/kernel/src/lib/mcp/tools/media-share.ts` — **stays**: Public media share MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/media-transcribe.ts` — **stays**: Public media transcribe MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/media-write.ts` — **stays**: Public media write MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/media.ts` — **stays**: Public media MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/messages.ts` — **stays**: Public messages MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/ping.ts` — **stays**: Public ping MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/reach.ts` — **stays**: Public reach MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/utils.ts` — **stays**: Public utils MCP tool capability is not agent-ops ownership.
- `apps/kernel/src/lib/mcp/tools/warp.ts` — **moves**: Ops tool definitions move to the registered app; retain only public kernel trust tools.
- `apps/kernel/src/lib/mcp/types.ts` — **stays**: Public types MCP transport/authority support is not agent-ops ownership.

#### Tests/support

- `apps/kernel/src/lib/mcp/__tests__/agent-binding-authority.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/agent-gateway.integration.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/agent-usage-parity.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/authorize-consent-auto-publish.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/authorize-scope-handshake.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/connection-selector.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/corpus-tools.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/cycle-tools.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/disconnect-route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/discovery-tools.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/github-tools.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/inference-capture-brain-context.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/inference-tools.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/loops-tools.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/mcp-grant.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/mcp-route-surface.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/media-transcribe.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/media-write.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/media.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/messages.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/oauth-authorize-origin.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/oauth-config.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/oauth-redirect.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/protocol-2026-07-28.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/reach-status-transport.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/refresh-scope-reresolve.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/scope-gate.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/scope-manifest-route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/scope-manifest-widen.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/scope-manifest.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/__tests__/warp-tools.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/mcp/tools/__tests__/google-tools.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.

### `apps/kernel/src/lib/usage`

#### Production/styles

- `apps/kernel/src/lib/usage/billed/anthropic.ts` — **stays**: Generic anthropic billing ledger support stays; it is not a vendor-agent run adapter.
- `apps/kernel/src/lib/usage/billed/connection-status.ts` — **stays**: Generic connection status billing ledger support stays; it is not a vendor-agent run adapter.
- `apps/kernel/src/lib/usage/billed/http.ts` — **stays**: Generic http billing ledger support stays; it is not a vendor-agent run adapter.
- `apps/kernel/src/lib/usage/billed/ingest-job.ts` — **stays**: Mixed: generic billed ingestion stays; vendor-agent reader/credential registration moves.
- `apps/kernel/src/lib/usage/billed/ingest.ts` — **stays**: Generic ingest billing ledger support stays; it is not a vendor-agent run adapter.
- `apps/kernel/src/lib/usage/billed/kimi.ts` — **stays**: Generic kimi billing ledger support stays; it is not a vendor-agent run adapter.
- `apps/kernel/src/lib/usage/billed/manual.ts` — **stays**: Attested manual billed-line recording stays ledger-owned.
- `apps/kernel/src/lib/usage/billed/openai.ts` — **stays**: Generic openai billing ledger support stays; it is not a vendor-agent run adapter.
- `apps/kernel/src/lib/usage/billed/receipt-extract.ts` — **stays**: Authorized receipt-media extraction stays part of the billing ledger service.
- `apps/kernel/src/lib/usage/billed/receipt.ts` — **stays**: Authorized immutable billing receipt confirmation stays ledger-owned.
- `apps/kernel/src/lib/usage/billed/statement-connectors.ts` — **stays**: Mixed: generic and non-agent billing credential helpers stay; vendor-agent binding moves.
- `apps/kernel/src/lib/usage/billed/statement-periods.ts` — **stays**: Generic statement periods billing ledger support stays; it is not a vendor-agent run adapter.
- `apps/kernel/src/lib/usage/billed/types.ts` — **stays**: Generic types billing ledger support stays; it is not a vendor-agent run adapter.
- `apps/kernel/src/lib/usage/billed/warp.ts` — **moves**: Vendor agent billing reader moves; do not leave a credit-rate dependency in generic ingestion.
- `apps/kernel/src/lib/usage/budget.ts` — **stays**: Generic scoped budget/report parsing and projection stay ledger-owned.
- `apps/kernel/src/lib/usage/emitter-health.ts` — **stays**: Mixed: generic emitter health stays; invert run membership and move vendor activity/error interpretation.
- `apps/kernel/src/lib/usage/emitters-store.ts` — **stays**: Emitter registration, status and caller matching stay ledger-owned.
- `apps/kernel/src/lib/usage/incurred-ingest.ts` — **stays**: Emitter-neutral batch/row validation stays at the public incurred-write boundary.
- `apps/kernel/src/lib/usage/reconciliation.ts` — **stays**: Scoped incurred-versus-billed reconciliation stays ledger-owned.
- `apps/kernel/src/lib/usage/rollup.ts` — **stays**: Generic principal-attributed usage rollup and publication stay ledger-owned.
- `apps/kernel/src/lib/usage/summary.ts` — **stays**: Generic incurred/billed cost summary stays a public ledger read.
- `apps/kernel/src/lib/usage/warp-credit-rate.ts` — **moves**: Vendor credit-to-currency policy moves with its meter/statement adapter.
- `apps/kernel/src/lib/usage/warp-incurred.ts` — **moves**: Vendor-run credit metering moves; emit through the public incurred-write API.
- `apps/kernel/src/lib/usage/window.ts` — **stays**: Shared usage-window parsing stays with ledger APIs.

#### Tests/support

- `apps/kernel/src/lib/usage/__tests__/budget-ledger.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/__tests__/budget.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/__tests__/emitter-health.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/__tests__/emitters-store.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/__tests__/incurred-ingest.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/__tests__/reconciliation.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/__tests__/rollup.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/__tests__/summary.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/__tests__/warp-incurred.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/__tests__/window.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/anthropic.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/billing-seal-ingest.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/connection-status.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/ingest-job.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/ingest.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/manual.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/openai.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/receipt-extract.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/receipt-fx-aggregate.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/receipt-write-mocks.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/receipt.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/statement-routes.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/usage/billed/__tests__/statements.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.

### `apps/kernel/app/jin`

#### Production/styles

- `apps/kernel/app/jin/access-bearers-panel.tsx` — **stays**: Trust-console access bearers panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/act-as-banner.tsx` — **stays**: Trust-console act as banner support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/acting-projection.ts` — **stays**: Trust-console acting projection support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/agent-identity-card.tsx` — **stays**: Trust-console agent identity card support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/agent-identity-panel.tsx` — **stays**: Trust-console agent identity panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/alpha-submissions-panel.tsx` — **stays**: Trust-console alpha submissions panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/api/alpha-submissions/route.ts` — **stays**: Trust-console api/alpha-submissions endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/app-secrets/route.ts` — **stays**: Trust-console api/app-secrets endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/brief-settings/route.ts` — **moves**: Ops api/brief-settings endpoint moves; public authority/data rails replace kernel imports.
- `apps/kernel/app/jin/api/cloudflare-grants/route.ts` — **stays**: Trust-console api/cloudflare-grants endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/events/route.ts` — **moves**: Ops api/events endpoint moves; public authority/data rails replace kernel imports.
- `apps/kernel/app/jin/api/front-door/route.ts` — **stays**: Trust-console api/front-door endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/grants/route.ts` — **stays**: Trust-console api/grants endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/internal/ops-events/route.ts` — **moves**: Ops api/internal/ops-events endpoint moves; public authority/data rails replace kernel imports.
- `apps/kernel/app/jin/api/internal/session-events/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: authenticated signed command-outcome intake stays; this is not a public app delivery API.
- `apps/kernel/app/jin/api/operator-approvals/[proposalId]/archive/route.ts` — **stays**: Trust-console api/operator-approvals/[proposalId]/archive endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/operator-approvals/[proposalId]/decision/route.ts` — **stays**: Trust-console api/operator-approvals/[proposalId]/decision endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/operator-approvals/route.ts` — **stays**: Trust-console api/operator-approvals endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/orgs/[ownerDid]/mail-domains/[domain]/check/route.ts` — **stays**: Trust-console api/orgs/[ownerDid]/mail-domains/[domain]/check endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/orgs/[ownerDid]/mail-domains/route.ts` — **stays**: Trust-console api/orgs/[ownerDid]/mail-domains endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/orgs/[ownerDid]/mail-senders/route.ts` — **stays**: Trust-console api/orgs/[ownerDid]/mail-senders endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/push-subscriptions/route.ts` — **stays**: Trust-console api/push-subscriptions endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/reach/[reachId]/block/route.ts` — **stays**: Trust-console api/reach/[reachId]/block endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/reach/[reachId]/reply/route.ts` — **stays**: Trust-console api/reach/[reachId]/reply endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/reach/knocks/[requestId]/block/route.ts` — **stays**: Trust-console api/reach/knocks/[requestId]/block endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/reach/route.ts` — **stays**: Trust-console api/reach endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/registered-apps/route.ts` — **stays**: Trust-console api/registered-apps endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/runs/[loopId]/commands/route.ts` — **moves**: Ops api/runs/[loopId]/commands endpoint moves; public authority/data rails replace kernel imports.
- `apps/kernel/app/jin/api/runs/[loopId]/route.ts` — **moves**: Ops api/runs/[loopId] endpoint moves; public authority/data rails replace kernel imports.
- `apps/kernel/app/jin/api/runs/horizon-status/route.ts` — **moves**: Ops api/runs/horizon-status endpoint moves; public authority/data rails replace kernel imports.
- `apps/kernel/app/jin/api/runs/route.ts` — **moves**: Ops api/runs endpoint moves; public authority/data rails replace kernel imports.
- `apps/kernel/app/jin/api/spec/route.ts` — **stays**: Trust-console api/spec endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/api/spend/route.ts` — **moves**: Ops api/spend endpoint moves; public authority/data rails replace kernel imports.
- `apps/kernel/app/jin/api/spend/runs/route.ts` — **moves**: Ops api/spend/runs endpoint moves; public authority/data rails replace kernel imports.
- `apps/kernel/app/jin/api/vault-proposals/route.ts` — **stays**: Trust-console api/vault-proposals endpoint stays with verified acting-principal authority.
- `apps/kernel/app/jin/app-emittable-events.tsx` — **stays**: Trust-console app emittable events support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/app-secrets-panel.tsx` — **stays**: Trust-console app secrets panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/approval-anchor.ts` — **stays**: Trust-console approval anchor support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/approval-inbox.tsx` — **stays**: Trust-console approval inbox support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/audit-chain-view.tsx` — **stays**: Trust-console audit chain view support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/box-claim-control.tsx` — **stays**: Trust-console box claim control support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/box-provisioning-card.tsx` — **stays**: Trust-console box provisioning card support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/box-provisioning-panel.tsx` — **stays**: Trust-console box provisioning panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/box-tailnet-control.tsx` — **stays**: Trust-console box tailnet control support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/brief-settings/page.tsx` — **moves**: Trust-console shell stays; replace static runs/spend/Record rendering with registered-app extension data.
- `apps/kernel/app/jin/cloudflare-approval-detail.tsx` — **stays**: Trust-console cloudflare approval detail support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/cloudflare-classification-client.ts` — **stays**: Trust-console cloudflare classification client support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/cloudflare-classification.tsx` — **stays**: Trust-console cloudflare classification support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/cloudflare-client.ts` — **stays**: Trust-console cloudflare client support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/cloudflare-delegations.tsx` — **stays**: Trust-console cloudflare delegations support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/cloudflare-editors.tsx` — **stays**: Trust-console cloudflare editors support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/cloudflare-panel.tsx` — **stays**: Trust-console cloudflare panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/cloudflare-tabs.tsx` — **stays**: Trust-console cloudflare tabs support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/cloudflare.css` — **stays**: Trust-console cloudflare styles stay with retained panels.
- `apps/kernel/app/jin/decision-card-detail.tsx` — **stays**: Trust-console decision card detail support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/decisions-panel.tsx` — **stays**: Trust-console decisions panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/front-door-panel.tsx` — **stays**: Trust-console front door panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/grants-panel.module.css` — **stays**: Trust-console grants panel styles stay with retained panels.
- `apps/kernel/app/jin/grants-panel.tsx` — **stays**: Trust-console grants panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/group-key-custody-form.tsx` — **stays**: Trust-console group key custody form support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/jin-list.tsx` — **stays**: Trust-console jin list support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/layout.tsx` — **stays**: Trust-console layout support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/operator-approvals-panel.tsx` — **stays**: Approval authority UI stays; invert its dependency on the ops session-command client.
- `apps/kernel/app/jin/org-held-renewal-form.tsx` — **stays**: Trust-console org held renewal form support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/org-settings/mail-domains-panel.tsx` — **stays**: Trust-console mail domains panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/org-settings/page.tsx` — **stays**: Trust-console shell stays; replace static runs/spend/Record rendering with registered-app extension data.
- `apps/kernel/app/jin/org-settings/sender-form.tsx` — **stays**: Trust-console sender form support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/page.tsx` — **stays**: Trust-console shell stays; replace static runs/spend/Record rendering with registered-app extension data.
- `apps/kernel/app/jin/personal-approvals-notice.tsx` — **stays**: Trust-console personal approvals notice support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/provision-anchor.ts` — **stays**: Trust-console provision anchor support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/provision-app-panel.tsx` — **stays**: Trust-console provision app panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/provision-app-validation.ts` — **stays**: Trust-console provision app validation support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/provision-declarations-preview.tsx` — **stays**: Trust-console provision declarations preview support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/provision-reissue.ts` — **stays**: Trust-console provision reissue support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/provision-site-owners.ts` — **stays**: Trust-console provision site owners support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/provisioned-app-scopes.tsx` — **stays**: Trust-console provisioned app scopes support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/provisioned-apps-list.tsx` — **stays**: Trust-console provisioned apps list support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/provisioned-apps.ts` — **stays**: Trust-console provisioned apps support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/push-subscribe-button.tsx` — **stays**: Trust-console push subscribe button support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/reach-approval-card.tsx` — **stays**: Trust-console reach approval card support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/reach-inbox-panel.tsx` — **stays**: Trust-console reach inbox panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/reach-knock-card.tsx` — **stays**: Trust-console reach knock card support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/reach-reply-signing.ts` — **stays**: Trust-console reach reply signing support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/record-panel.tsx` — **moves**: Ops record panel component/client moves with its app-owned lane.
- `apps/kernel/app/jin/registered-app-scopes-panel.tsx` — **stays**: Trust-console registered app scopes panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/registered-apps-panel.tsx` — **stays**: Trust-console registered apps panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/restore-app.tsx` — **stays**: Trust-console restore app support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/run-brief.tsx` — **moves**: Ops run brief component/client moves with its app-owned lane.
- `apps/kernel/app/jin/run-composer.tsx` — **moves**: Ops run composer component/client moves with its app-owned lane.
- `apps/kernel/app/jin/run-output.tsx` — **moves**: Ops run output component/client moves with its app-owned lane.
- `apps/kernel/app/jin/run-session-controls.tsx` — **moves**: Ops run session controls component/client moves with its app-owned lane.
- `apps/kernel/app/jin/runs-approval-rows.tsx` — **moves**: Ops runs approval rows component/client moves with its app-owned lane.
- `apps/kernel/app/jin/runs-horizon.tsx` — **moves**: Ops runs horizon component/client moves with its app-owned lane.
- `apps/kernel/app/jin/runs-panel-detail.tsx` — **moves**: Ops runs panel detail component/client moves with its app-owned lane.
- `apps/kernel/app/jin/runs-panel.tsx` — **moves**: Ops runs panel component/client moves with its app-owned lane.
- `apps/kernel/app/jin/session-command-client.ts` — **moves**: Ops session command client component/client moves with its app-owned lane.
- `apps/kernel/app/jin/spend-panel.tsx` — **moves**: Ops spend panel component/client moves with its app-owned lane.
- `apps/kernel/app/jin/summary-attention.ts` — **stays**: Mixed: trust-card attention stays; runNeedsAction moves with the runs lane.
- `apps/kernel/app/jin/usage-feed-grouping.ts` — **stays**: Trust-console usage feed grouping support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/usage-feed-panel.tsx` — **stays**: Trust-console usage feed panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/use-cancellable-timeout.ts` — **stays**: Trust-console use cancellable timeout support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/use-cloudflare-classification.ts` — **stays**: Trust-console use cloudflare classification support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/use-cloudflare.ts` — **stays**: Trust-console use cloudflare support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/use-flash-notice.ts` — **stays**: Trust-console use flash notice support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/use-runs-horizon.ts` — **moves**: Ops use runs horizon component/client moves with its app-owned lane.
- `apps/kernel/app/jin/vault-import-approval.tsx` — **stays**: Trust-console vault import approval support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/vault-import-panel.tsx` — **stays**: Trust-console vault import panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/vault-keys-panel.tsx` — **stays**: Trust-console vault keys panel support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/vault-renewal-approval.tsx` — **stays**: Trust-console vault renewal approval support stays with approvals, identity, custody or registered-app surfaces.
- `apps/kernel/app/jin/vault/renew/page.tsx` — **stays**: Trust-console shell stays; replace static runs/spend/Record rendering with registered-app extension data.

#### Tests/support

- `apps/kernel/app/jin/__tests__/access-bearers-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/act-as-banner.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/agent-identity-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/alpha-submissions-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/app-emittable-events.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/app-secrets-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/approval-history.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/approve-claim-code.e2e.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/box-card-preview.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/box-claim-control.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/box-provisioning.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/box-tailnet-control.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/brief-ledger.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/cloudflare-approval-detail.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/cloudflare-classification.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/cloudflare-delegations.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/cloudflare-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/decision-card-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/decisions-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/front-door-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/grants-cleanup.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/grants-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/grants-usage.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/group-key-custody-form.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/jin-nav-entry.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/layout.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/operator-approvals-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/operator-signing-test-support.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/org-held-renewal-form.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/owner-box-preview.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/owner-box-tailnet-preview.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/page.render.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/page.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/panel-test-support.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/provision-app-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/provision-app-validation.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/provision-declarations-preview.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/provision-site-owners.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/provisioned-app-scopes.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/push-subscribe-button.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/reach-approval-card.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/reach-inbox-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/reach-reply-signing.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/record-panel.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/registered-app-scopes-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/registered-apps-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/restore-app.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/run-composer.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/run-output.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/run-session-controls.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/runs-horizon.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/runs-interactive.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/runs-panel.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/session-command-client.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/spend-panel.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/summary-attention.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/summary-card.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/usage-feed-grouping.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/usage-feed-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/use-cancellable-timeout.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/vault-import-approval.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/vault-import-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/__tests__/vault-keys-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/alpha-submissions/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/app-secrets/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/brief-settings/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/events/__tests__/org-record.integration.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/events/__tests__/record-spec.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/events/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/front-door/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/grants/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/internal/ops-events/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/internal/session-events/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/operator-approvals/[proposalId]/archive/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/operator-approvals/[proposalId]/decision/__tests__/route-mode-countersign.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/operator-approvals/[proposalId]/decision/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/operator-approvals/__tests__/connector-inbox.route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/operator-approvals/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/orgs/[ownerDid]/mail-domains/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/orgs/[ownerDid]/mail-senders/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/push-subscriptions/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/reach/__tests__/knocks.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/registered-apps/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/runs/[loopId]/commands/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/runs/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/runs/horizon-status/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/spend/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/spend/runs/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/api/vault-proposals/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/org-settings/__tests__/mail-domains-panel.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/jin/org-settings/__tests__/page.test.tsx` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.

### `apps/kernel/app/warp`

#### Production/styles

- `apps/kernel/app/warp/api/billing-key/route.ts` — **moves**: Vendor-agent HTTP billing-key surface moves to the registered app.
- `apps/kernel/app/warp/api/dispatch/route.ts` — **moves**: Vendor-agent HTTP dispatch surface moves to the registered app.
- `apps/kernel/app/warp/api/environment/route.ts` — **moves**: Vendor-agent HTTP environment surface moves to the registered app.
- `apps/kernel/app/warp/api/environments/[id]/route.ts` — **moves**: Vendor-agent HTTP environments/[id] surface moves to the registered app.
- `apps/kernel/app/warp/api/environments/route.ts` — **moves**: Vendor-agent HTTP environments surface moves to the registered app.
- `apps/kernel/app/warp/api/runs/[runId]/cancel/route.ts` — **moves**: Vendor-agent HTTP runs/[runId]/cancel surface moves to the registered app.
- `apps/kernel/app/warp/api/runs/[runId]/conversation/route.ts` — **moves**: Vendor-agent HTTP runs/[runId]/conversation surface moves to the registered app.
- `apps/kernel/app/warp/api/runs/[runId]/followups/route.ts` — **moves**: Vendor-agent HTTP runs/[runId]/followups surface moves to the registered app.
- `apps/kernel/app/warp/api/runs/[runId]/route.ts` — **moves**: Vendor-agent HTTP runs/[runId] surface moves to the registered app.
- `apps/kernel/app/warp/api/runs/[runId]/transcript/route.ts` — **moves**: Vendor-agent HTTP runs/[runId]/transcript surface moves to the registered app.
- `apps/kernel/app/warp/api/runs/route.ts` — **moves**: Vendor-agent HTTP runs surface moves to the registered app.
- `apps/kernel/app/warp/api/scope-manifest/route.ts` — **moves**: Vendor-agent HTTP scope-manifest surface moves to the registered app.
- `apps/kernel/app/warp/api/seal/route.ts` — **moves**: Vendor-agent HTTP seal surface moves to the registered app.
- `apps/kernel/app/warp/api/spec/route.ts` — **moves**: Vendor-agent HTTP spec surface moves to the registered app.

#### Tests/support

- `apps/kernel/app/warp/api/dispatch/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/warp/api/environment/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/warp/api/environments/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/warp/api/runs/[runId]/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/warp/api/runs/[runId]/cancel/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/warp/api/runs/[runId]/conversation/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/warp/api/runs/[runId]/followups/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/warp/api/runs/[runId]/transcript/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/warp/api/runs/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/warp/api/seal/__tests__/route-wiring.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.

### `apps/kernel/app/infer`

#### Production/styles

- `apps/kernel/app/infer/api/spec/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference infer/api/spec contract remains principal-authorized and metered/consent-governed.
- `apps/kernel/app/infer/v1/chat/completions/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference infer/v1/chat/completions contract remains principal-authorized and metered/consent-governed.
- `apps/kernel/app/infer/v1/embeddings/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference infer/v1/embeddings contract remains principal-authorized and metered/consent-governed.
- `apps/kernel/app/infer/v1/messages/count_tokens/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference infer/v1/messages/count_tokens contract remains principal-authorized and metered/consent-governed.
- `apps/kernel/app/infer/v1/messages/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference infer/v1/messages contract remains principal-authorized and metered/consent-governed.
- `apps/kernel/app/infer/v1/models/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference infer/v1/models contract remains principal-authorized and metered/consent-governed.
- `apps/kernel/app/infer/v1/models/usable/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference infer/v1/models/usable contract remains principal-authorized and metered/consent-governed.
- `apps/kernel/app/infer/v1/self/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference infer/v1/self contract remains principal-authorized and metered/consent-governed.

#### Tests/support

- `apps/kernel/app/infer/api/spec/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/__tests__/anthropic-post-routes-gating.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/__tests__/anthropic-route-test-support.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/chat/completions/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/embeddings/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/messages/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/messages/count_tokens/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/models/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/models/usable/__tests__/principal-isolation.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/models/usable/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/infer/v1/self/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.

### `apps/kernel/app/api/loops`

#### Production/styles

- `apps/kernel/app/api/loops/[loopId]/artifacts/[artifactId]/route.ts` — **stays**: Public principal-scoped loop [loopId]/artifacts/[artifactId] trust endpoint stays; remove ops projection coupling where present.
- `apps/kernel/app/api/loops/[loopId]/route.ts` — **stays**: Public principal-scoped loop [loopId] trust endpoint stays; remove ops projection coupling where present.
- `apps/kernel/app/api/loops/receipts/route.ts` — **stays**: Public principal-scoped loop receipts trust endpoint stays; remove ops projection coupling where present.
- `apps/kernel/app/api/loops/route.ts` — **stays**: Public principal-scoped loop route.ts trust endpoint stays; remove ops projection coupling where present.
- `apps/kernel/app/api/loops/spend/route.ts` — **moves**: Run/subject spend endpoint moves; replace private ledger joins with scoped public reads.
- `apps/kernel/app/api/loops/surfaces/route.ts` — **stays**: Public principal-scoped loop surfaces trust endpoint stays; remove ops projection coupling where present.

#### Tests/support

- `apps/kernel/app/api/loops/[loopId]/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/api/loops/[loopId]/artifacts/[artifactId]/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/api/loops/__tests__/output-roundtrip.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/api/loops/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/api/loops/receipts/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/api/loops/spend/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/api/loops/surfaces/__tests__/route.test.ts` — **stays**: Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.

### `apps/kernel/app/api/inference`

#### Production/styles

- `apps/kernel/app/api/inference/capture/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference api/inference/capture contract remains principal-authorized and metered/consent-governed.
- `apps/kernel/app/api/inference/confirm/[sessionId]/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference api/inference/confirm/[sessionId] contract remains principal-authorized and metered/consent-governed.
- `apps/kernel/app/api/inference/sessions/route.ts` — **stays** (recommended; awaiting Ryan): Recommended: public inference api/inference/sessions contract remains principal-authorized and metered/consent-governed.

#### Tests/support

- `apps/kernel/app/api/inference/capture/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/api/inference/confirm/[sessionId]/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/api/inference/sessions/__tests__/route.test.ts` — **stays** (recommended; awaiting Ryan): Trust-contract test/support remains with retained behavior; split any mixed ops cases at cutover.

## Additional epic move-set paths

- `apps/kernel/app/api/cron/warp-run-watch/__tests__/route.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/api/cron/warp-run-watch/route.ts` — **moves**: Ops lifecycle/watch/preview support moves with the registered app.
- `apps/kernel/app/dev/runs-preview/__tests__/blocked-fixture.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/dev/runs-preview/__tests__/preview.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/dev/runs-preview/__tests__/runs-flow.test.tsx` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/dev/runs-preview/__tests__/transport.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/app/dev/runs-preview/blocked-fixture.ts` — **moves**: Ops lifecycle/watch/preview support moves with the registered app.
- `apps/kernel/app/dev/runs-preview/horizon-fixture.ts` — **moves**: Ops lifecycle/watch/preview support moves with the registered app.
- `apps/kernel/app/dev/runs-preview/page.tsx` — **moves**: Ops lifecycle/watch/preview support moves with the registered app.
- `apps/kernel/app/dev/runs-preview/runs-preview.tsx` — **moves**: Ops lifecycle/watch/preview support moves with the registered app.
- `apps/kernel/app/dev/runs-preview/transport.ts` — **moves**: Ops lifecycle/watch/preview support moves with the registered app.
- `apps/kernel/src/lib/github/__tests__/loop-observe.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `apps/kernel/src/lib/github/loop-observe.ts` — **moves**: Ops lifecycle/watch/preview support moves with the registered app.
- `packages/openclaw-reflex-guard/README.md` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/config/sealed-terms.example.json` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/index.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/openclaw.plugin.json` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/package.json` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/audit-log.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/guard-config.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/guard-matcher.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/jsonl-writer.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/outbound-guard-hooks.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/reflex-finalize-hook.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/reflex-injection-check.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/reflex-log.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/reflex-stamp.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/reflex-types.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/src/reflex-warrant-gate.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/tests/audit-log.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tests/guard-config.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tests/guard-matcher.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tests/jsonl-writer.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tests/outbound-guard-hooks.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tests/reflex-finalize-hook.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tests/reflex-injection-check.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tests/reflex-log.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tests/reflex-stamp.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tests/reflex-warrant-gate.test.ts` — **moves**: Ops test/support follows the extracted behavior; split any mixed ops cases at cutover.
- `packages/openclaw-reflex-guard/tsconfig.json` — **moves**: Public integrator guard package moves to its own repository, not the private harness.
- `packages/openclaw-reflex-guard/types/openclaw-plugin-sdk.d.ts` — **moves**: Public integrator guard package moves to its own repository, not the private harness.

### Mixed callers outside the requested roots

- `apps/kernel/src/lib/github/connector.ts` — **stays**: generic connector remains; its dynamic loop-observation bridge moves with the app.
- `apps/kernel/src/lib/kernel/org-provider-management.ts` — **stays**: organization management remains; the vendor-agent settings branch moves.
- `scripts/backfill-warp-briefs.ts` — **moves**: vendor brief backfill entrypoint belongs to extracted ops.
- `apps/kernel/src/cron/schedule.ts` — **stays**: generic cron scheduling remains; the vendor run-watch registration moves with its route.

## Cutover review (not implemented here)

Verify the inventory against the anchored main tree, then apply the three import resolutions before removing the old harness in the single cutover PR. Remove stale ops route/spec/tool/cron/connector registrations, including data-only references in `apps/kernel/src/lib/kernel/api-specs.ts`, `apps/kernel/src/lib/kernel/connector-registry.ts` and `apps/kernel/src/cron/schedule.ts`; import analysis alone does not find these registrations. Preserve public scope/SDK/plugin contracts and historical evidence. Exercise both personal and acting-organization contexts without authority fallback. Prove external publishing and scoped read/write/command behavior after the corresponding seams land; no browser or live runtime verification is required for this documentation change.

## Reproduce the documentation coverage check

Run this from the repository root. It checks the anchored main tree, not an
assumed directory summary, and decodes the neutral vocabulary links for matching.
It checks enumeration and valid import locations, not the architectural judgment
in each reason/resolution; that still requires source review.

```python
import re
import subprocess
from collections import Counter
from pathlib import Path
from urllib.parse import unquote

base = "520d4d8d1928d627ab6d2764a01248c472636d41"
raw = Path("docs/architecture/KERNEL-BOUNDARY.md").read_text()
doc = unquote(raw)
roots = [
    *(f"apps/kernel/src/lib/{name}/" for name in
      ("warp", "loops", "jin", "inference", "mcp", "usage")),
    *(f"apps/kernel/app/{name}/" for name in
      ("jin", "warp", "infer", "api/loops", "api/inference")),
]
tree = set(subprocess.check_output(
    ["git", "ls-tree", "-r", "--name-only", base], text=True
).splitlines())
expected = {p for p in tree if p.startswith(tuple(roots))}
rows = re.findall(
    r"^- (?:`([^`]+)`|\[[^\]]+\]\(../../([^)]+)\))"
    r" — \*\*(stays|moves)\*\*[^:\n]*: (.+)$", doc, re.M
)
counts = Counter(a or b for a, b, status, reason in rows)
assert all(counts[p] == 1 for p in expected)
assert all(p in tree for p in counts)
edges = re.findall(r"^- `([^`]+)`:(\d+) → `([^`]+)`.*? — "
                   r"\*\*(moves with it|becomes an API call|is inverted)\*\*:",
                   doc, re.M)
for source, line, target, resolution in edges:
    assert source in tree and target in tree
    code = subprocess.check_output(
        ["git", "show", f"{base}:{source}"], text=True
    ).splitlines()
    assert 1 <= int(line) <= len(code)
assert not re.search(r"\b(?:\d{1,3}\.){3}\d{1,3}\b", raw)
assert not re.search(r"did:[a-z]+:", raw)
assert not re.search(r"https?://[^\s/]+:\d+", raw)
print(f"PASS: {len(expected)} classified files; {len(edges)} import entries")
```
