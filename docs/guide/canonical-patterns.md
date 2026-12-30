# Canonical Patterns

> **Read this before writing code in a seam between primitives** (auth, settlement,
> attribution, identity, checkout). Each row is a primitive that already exists and is
> the *one* correct way to do that thing. **Do not re-implement these inline.** If the
> canonical primitive doesn't cover your case, *extend it with an option* — don't fork it.
>
> Why this file exists: the system stays coherent when every change routes through the
> canonical pattern. Inline re-implementations drift, diverge on money/identity, and show
> up as cognitive-complexity hotspots. This index is the map of foundations to copy from.

## How to use this (humans and coding agents)

1. Before writing logic at a primitive boundary, check this table for an existing primitive.
2. Import and call it. Do not paste an equivalent inline.
3. If it doesn't fit, add a parameter/option to the canonical function and document it here.
4. New canonical primitive? Add a row.

## The primitives
Remote box vault recipients use the optional `recipient` binding on the existing
box claim, `requireBoxRecipient` for live signed claim/owner checks and
`requireVaultBoxRecipient` before import and execution. The owner signs on `/jin`;
the box retains its own Ed25519 key. `serviceOf` describes the owner, not authority.
Do not borrow a human/node credential, register a recipient through generic
identity updates, or widen the instance-signer/Tailscale exchange.

Inference turns use `inferenceBrainContext(context, inferenceTurnReference(request, body))`
and `resolveBrain` for speaker-aware credential priority. `resolveTurnSpeaker`
verifies kernel chat references or bot/org-bound channel receipts; a raw speaker
DID is never authority. Usage bills `brain.credentialDid` and separately projects
speaker/source/reference through `turnUsageAttribution`.
Usage emitter registration and summary opt into `resolveEffectiveDid`'s
`allowServiceIdentity: true` only where an app may act as its own subject. The
normal required scope still gates the call; personal/org delegated subjects are
unchanged. Do not infer a human from an app-service token's empty `userDid`.

Signed-registry hosted instances are the org-only exception to speaker priority:
`hostedInferenceInstance` verifies the retained lifecycle fold and started state,
then `resolveTurnBrain` rechecks the existing live inference assignment before
resolving the owning org's sealed connector. Speaker, agent, app and registrant
keys are never fallback candidates. The shared usage emitter bills the org,
records the authenticated agent DID, and signs the registry `instanceId` in
metadata alongside the existing session/turn correlation fields.

| Concern | Canonical primitive | Location | Do NOT |
|---------|--------------------|----------|--------|
| **Hosted-instance chat admission** | `admitInstanceMessage` through `resolveDmConversationTarget` | `apps/kernel/src/lib/chat/instance-admission.ts` | Exempt existing threads, trust a recipient selector instead of stored participants, or cache membership across sends. Reuses signed `instanceBindings` and live `isActiveGroupMember`; session act-as preserves the authenticated member separately. Refusals are signed `chat.instance.refused` attestations, never delivered messages. |
| **App/agent auth + scope** | `requireAppAuth(request, { scope })` | `packages/auth/src/require-app-auth.ts` | Read `x-app-did` / validate scopes inline. Use the dual-path: app-DID header → `requireAppAuth`; else `requireAuth`. Accepts both user-delegated (`app+jwt`) and session-less service (`app-service+jwt`) tokens — see the next row for the latter. |
| **Session-less service credential (machine-to-machine reads)** | `POST /auth/api/apps/token/service` to mint, `requireAppAuth(request, { scope })` to gate | `apps/kernel/app/auth/api/apps/token/service/route.ts`, [service-credentials.md](./service-credentials.md) | Borrow a human's attestation/session for a webhook, cron, or other automated caller. A registered app proves possession of its own keypair and gets a token attributed to its own DID (`userDid: ''`, `isServiceToken: true`) — never a borrowed human identity. |
| **Session auth** | `requireAuth(request)` / `optionalAuth(request)` | `@imajin/auth` | Parse the session cookie or call `/api/session` by hand. |
| **Agent command controllers and box SSH access** | `controllersOf(agentDid)` | `apps/kernel/src/lib/auth/agent-controllers.ts`, `/auth/api/agents/{agentDid}/controllers/{did}` | Infer command authority from chat membership, actAs, or a config owner DID. Resolves the stored personal owner or active org-member employee binding, live auth-enabled org owners/admins and audience-bound runtime operators on every call; the serving org itself is never a controller. `boxAccessKeys` uses the same set. New org provisions bind the authenticated human employee, never infer/backfill a legacy employee or provision for someone else without acceptance. |
| **Personal bot channel owner** | `requirePersonalChannelOwner(botDid, ownerDid)` plus `resolveStoredAgentOwner` | `apps/kernel/src/lib/auth/channel-speaker.ts`, `agent-owner.ts`, `personal-channel-link.ts` | Treat command controllers, Telegram allowlists or an acting selector as ownership. Requires an active human stored owner and live infer assignment; approval checks `resolveActingDid`, locks the owner-bound challenge and commits signed history atomically. Org membership admission is a separate unchanged lane. |
| **Self-owned agent/presence claim** | `claimSelfOwnedAgent` through `requireGrantPrincipal` and `resolveActingDid` | `apps/kernel/src/lib/auth/agent-owner-claim.ts`, [identity guide](../../apps/kernel/README.md#identity-and-app-integration) | Infer ownership from a grant or act-as selector, omit either party's current-key signature, or mutate rows manually. Both parties sign the same kernel-issued one-use principal/target-bound challenge. Retained membership transfer and `identity.owner.transferred` evidence commit together; prior provisions/ownership history refuse claiming. Claim creates no instance binding, capability or runtime. |
| **Existing agent/presence owner binding** | `bindExistingAgentOwner` through `requireGrantPrincipal` and `resolveActingDid` | `apps/kernel/src/lib/auth/agent-owner-binding.ts`, [identity guide](../../apps/kernel/README.md#identity-and-app-integration) | Insert ownership or instance rows manually, infer ownership from grants/controllers/actAs, or rebind any DID with prior provision/instance history. Requires unique live owner membership and current human-key proof; self-owned targets must first use the audited claim action. Org context requires a live auth-enabled owner, not admin-only authority. Reuses `prepareInstanceEvent` for retained genesis/retirement; no new identity, runtime or unrelated grant revocation. |
| **Owner-box Control UI admission** | `controlAccess(appAuth)` after `requireAppAuth` with `identity:read` and `service: auth` | `apps/kernel/src/lib/auth/control-access.ts`, `/auth/api/agents/control-access` | Trust browser identity headers, infer the owner from a caller selector, cache revoked operator grants, or publish the loopback gateway port. Login reuses `exchangeAppSignInCode` from `@imajin/auth-client/sign-in`. |
| **Legal name / postal address disclosure** | `getLegalEntity(did, viewerDid)` | `apps/kernel/src/lib/profile/legal-entity.ts` | Copy fields into identities, profiles or article metadata, or read the private source through broad media scopes. This verifies the signed `legal-entity:v1` source and gates each field at read time. Owner editing uses `/auth/legal-entity`; invoice snapshots/PDFs have separate custody. |
| **Corpus source ownership** | `resolveCorpusDid(source, principalDid)` + `authorizeCorpusOwner` | `apps/kernel/src/lib/kernel/corpus-owner.ts`; source parser in `@imajin/auth` | Use the caller as a GitHub index owner, hardcode an org DID, or mint per-member grants. Check self, explicit owner grant, or live org membership (read; owner/admin write) before minting a claim. Delegated members additionally require a live corpus-scoped, audience-bound grant; membership is never cached. |
| **App consent / surplus revoke** | `upsertAppAuthorization(consent)` / `revokeAppAuthorization(params)` | `apps/kernel/src/lib/auth/upsert-app-authorization.ts` | Select an arbitrary live grant or mint inline. Both consent paths and explicit revoke share a per-(principal, app) transaction advisory lock; signed revocations, refresh invalidation and the surviving app-channel projection commit together. |
| **Effective DID (app or session)** | `resolveEffectiveDid(request, { scope, service })` | `packages/auth/src/resolve-effective-did.ts` | Omit the owning service or infer it from the app scope. Restricted controllers require an explicitly allowed service; an act-as refusal is a 403, never a personal-DID fallback. |
| **Group ownership transfer** | `ownershipTransfer(groupDid, actor, operation, input)` | `apps/kernel/src/lib/auth/ownership-transfer.ts` | Write owner roles or `identities.metadata['pending-owner-transfer']` directly. The primitive checks the node-selected `identity.ownership.policy`, shared delegation gate and explicit human recipient acceptance, locks the group identity, and commits the signed transfer attestation atomically with role/profile changes. Configure the policy id through the existing operator `PUT /api/admin/config` with `{ "key": "identity.ownership.policy", "value": "owner-only" }`; a replacement policy must be registered in `ownership-policy.ts`, and unknown ids fail closed. |
| **Principal ↔ agent binding (`serviceOf`) + live connection** | `resolveServingAgents(principalDid)`, `listServiceOf(agentDid)` | `apps/kernel/src/lib/auth/agent-service.ts`, [agent-service-binding.md](../agents/agent-service-binding.md) | Query `identity_members` for agents inline, address a gateway instead of the agent DID, or treat `subtype='agent'` / a `serviceOf` entry as authority — authority is only `resolveAgentAuthority()`. |
| **Settlement (fee split → ledger/balances)** | `settlePayment()`, called by `POST /pay/api/settle` (and `settleReactor` via the bus) | `apps/kernel/src/lib/pay/settle-core.ts`, `apps/kernel/app/pay/api/settle/route.ts`, `packages/bus/src/reactors/settle.ts` | Write `feeLedger` / `balances` rows inline. **Known debt:** the Stripe webhook's consumer still credits `feeLedger`/`balanceRollups` inline (`apps/kernel/src/lib/pay/stripe-bus-consumer.ts` — the `pay-stripe` reactor on `stripe.*` bus events; the webhook routes are ingress only) via a different manifest shape — it shares `settlePayment()`'s signature-verification primitive (non-blocking), but not its crediting mechanics. See "Known divergences" below. |
| **.fair manifest build** | `buildFairManifest(...)` | `packages/fair` | Hand-assemble fee/chain objects. |
| **.fair manifest validate / verify / sign** | `validateManifest`, `verifyManifest`, `signManifest` | `packages/fair` | Re-implement chain validation or signature checks. |
| **.fair settlement field disclosure** | `composeEffectivePolicy(communityOverlay, subjectGates)` + `applyDisclosureGates(manifest, policy, grantedFields)` | `apps/kernel/src/lib/media/fair-disclosure-policy.ts` | Hard-code which `.fair` fields to include/exclude in a route. Use the three-layer model (floor → community overlay → subject gates) and query `kernel.consent_grants` for `on-consent` fields. Overlay is data: set `fair.disclosure.overlay` in `nodeConfig`. See [fair-settlement-disclosure.md](./fair-settlement-disclosure.md). |
| **Public form admission** | `issueFormToken`, `verifyFormGuard`, `settleFormResponse` | `@imajin/config`; kernel `public-form-guard.ts` quota adapter and `PublicFormFields` | Use per-process/IP quotas alone, reject honeypots visibly, send mail to anonymous submitters, or notify for quarantined intake. |
| **Rate limiting** | `rateLimit(key, limit, windowMs)`, `getClientIP` | `@imajin/config` | Hand-roll a limiter. Key by IP *and* (for abuse-sensitive flows) by email/subject. |
| **Verified domain ownership and routing** | `addDomain`, `verifyDomain`, `removeDomain`, `listDomains`, `resolveVerifiedDomain`, `issueImajinDomain`, `resolveRoutableDomain` | `apps/kernel/src/lib/domains/service.ts` | Accept a caller-supplied site owner, invent verified evidence, route pending claims, or use the node identity as the Imajin organization. Mutating routes must enforce shared delegation policy and owner/admin authorization. |
| **Domain-scoped vault credentials** | `resolveDomainCredential(domain, granteeDid, purpose)` | `apps/kernel/src/lib/vault/domain-credential.ts` | Fall back to node environment credentials or raw unseal. Resolve verified binding → zone owner → active subject/purpose/grantee-bound grant → existing grant fetch. |
| **Sealed bank-details record** | `saveBankDetails(actor, input)`, `readBankDetails(ownerDid)`, `deleteBankDetails(actor)` | `apps/kernel/src/lib/vault/bank-details.ts`, `/auth/api/bank-details` | Store identifiers in document/metadata, use generic vault fetch/renewal, or add identity columns. The trusted kernel read returns non-secret fields, their visibility and `hasRail` without unseal; external disclosure must apply visibility. Saves are full immutable replacements. Existing node-delegated Tier 0 custody only (not zero-custody); Tier 1 saves fail closed. |
| **Server-held group signing-key custody** | `vault:custody-group-key` / `vault:revoke-group-key` on the existing `/jin` vault proposal rail | `apps/kernel/src/lib/vault/group-key.ts` | Decrypt in a shell, generate replacement secrets, export custody fields, or grant to caller-selected nodes. The current owner/admin operator countersigns identifiers only; the kernel authenticates the stored seed, matches its public key and reuses static-secret sealing and purpose fetch. |
| **Node DFOS genesis and bootstrap** | `repairNodeGenesis`, `bootstrapNodeIdentity`, `nodeDfosSigningKey` | `apps/kernel/src/lib/auth/node-genesis.ts`, `bootstrap-node.ts`, `node-dfos-key.ts` | Generate another node key/DID, overwrite an existing chain, borrow a human session, or use the relay DID. Reuse the configured node seed through private vault custody; retain genesis before verified local ingestion and replay only the retained bytes after delivery failure. See [recovery](../ops/dfos-relay-recovery.md). |
| **SSH CA lifecycle and public trust** | `mintSshCa`, `revokeSshCa`, `trustedSshCaKeys`, `lockSshCaPurpose` | `apps/kernel/src/lib/vault/ssh-ca.ts` | Generate another keypair path, export the CA seed, or mutate its grant through generic vault tools. Lifecycle uses `mintKeypair` and retained mint records with atomic signed attestations. Certificate issuance must import the max-TTL cap from `ssh-ca-policy.ts` and hold the purpose lock through active lookup and signing; never cache a signer. |

### SSH certificate signing

SSH certificate issuance uses `signSshCert` in `apps/kernel/src/lib/vault/ssh-cert.ts`
and the `/api/vault/ssh-ca/sign` contract. Create/revoke SSH operation grants on
`/api/vault/ssh-ca/grants` and `/api/vault/ssh-ca/grants/revoke` with CA-mint authority.
These reuse vault delegation rows, with signed principal/forced-command/host scope
and **no wrapped CA key**. The CA's separate custody grant remains node-only.
Signing holds the purpose lock and grant row locks through the signed issuance
commit. Never expose an unseal API or let a caller supply certificate options.
Public trust is a lock-free, non-mutating deadline projection; mutations and
successful signing reconcile retirement attestations. Allowed hosts gate issuance;
OpenSSH user certificates do not constrain the destination host by themselves.
### App-owned checkout patterns

For onboarding email after an app-owned hosted checkout, call
`POST /auth/api/onboard/send` with `{ transactionId }` and the app's own
operator-approved `onboard:send` service token. The kernel enforces
app binding plus the recorded seller's ownership/live authorization, resolves
the buyer from kernel credentials or the seller's recorded Stripe session,
and emails the existing magic link privately. Only send status leaves the
kernel; apps must never mint, receive, embed, log or redeem its verification
bearer. A node-signed `onboard.link.sent` record binds the app and order.
Free/EMT resources without a kernel-bound transaction fail closed; see the
auth API spec for the supported hosted-checkout contract and failure semantics.

The former events checkout-identity, ticket reconciliation, contact-email and
order-creation helpers are no longer kernel primitives or import targets.
`apps/events` is outside this workspace; consult [ima-jin/events](https://github.com/ima-jin/events)
for its current implementation. External apps use published SDKs and the
[public registered-app API](../REGISTRATION.md), never removed app internals
or direct SQL against another service's tables.

## Connector lifecycle and app-facing invocation
Org-held service-key loading refuses an occupied `(org, provider, slot)` before
custody writes. Scope-only projections with no credential are not loaded keys.
The metadata-only migration hook in `scripts/lib/org-connector-slot-repair.mjs`
keeps the most-granted active connection, then newest `loaded_at`; an exact tie
fails closed. Revocations and replacement member grants commit with signed
evidence, without reading or moving credential material. New org-card loads use
`connectorCredentialField` in `vault/field-grammar.ts`; historical fields remain
read-compatible. The org card exposes connection IDs/slots and each grant's
target and runtime resolution state. Personal connector selection is unchanged.

Removed connector names and revoked agent handles use `tombstoneName` in
`apps/kernel/src/lib/tombstone-name.ts`. Public selectors forbid `~`; removal
retains the row ID and signs the original name before replacing it with the
reserved tombstone. `createConnectorConnection` alone permits a fresh connector
generation after removal; legacy removed rows are not backfilled. Resolve
existing installations through `readConnectorRegistration` rather than deriving
their IDs again: `connectorRegistryId` without a generation denotes the original
installation, not a replacement. Lifecycle writes target the resolved immutable
ID and refuse removed rows, including operations resumed after removal.

Token-paste, static-secret and OAuth factory grant gates share
`resolveConnectorRegistryGrant` in
`apps/kernel/src/lib/kernel/connector-grant-store.ts`. It reads the active
registry installation pinned to owner, provider, purpose, channel, connector
DID and slot, never falling back to legacy links on absence or storage error.
Scope-manifest apply/remove reconciles that snapshot, including empty manifests;
authority-write failure propagates. The data-only cutover migration preserves
credentials, leases, provenance and revoked/removed history. Other legacy
readers and channel-link uses still exist; this is not authority to retire
the table or delete rows.

`node scripts/ci-guard-connector-encodings.mjs` warns on new hand-built credential
field expressions against its frozen reviewed baseline. It emits fixed
namespace categories and path/line, not values. It is bounded syntax analysis,
not an authority proof or completed connector-grammar convergence; tool failures
remain visible and the CI step is advisory.

Generic remote OAuth MCP connections use `remote-mcp.ts` and
`remote-mcp-protocol.ts` in `apps/kernel/src/lib/kernel/`, exposed on
`/connections/api/upstreams/mcp`. Reuse native connector owner management,
private external-MCP custody and live delegation introspection; never release
the bearer to an agent or reuse read-only Postman allowlists for dynamic tools.
See [remote MCP operators](../remote-mcp-connectors.md) for scope/tool consent.

Native MCP connector management uses `resolveNativeConnectorOwner` in
`apps/kernel/src/lib/kernel/native-connector-owner.ts` for both scope-manifest
status/updates and revoke-all. It requires a direct human session and, when
acting as an org, the shared live `connections` service gate plus owner/admin
role. The native detail pins `X-Acting-As` to its selected identity; unavailable
or denied org context never falls back to personal grants. This management
surface is separate from agent OAuth consent: consent binds the agent subject
to its assigned principal and projects the agent's own MCP channel grants,
without requiring an org connector toggle.

Delegation grants may constrain a provider to one connection with `connectionPins`
(provider id → exact slot id). Validate through `validateConnectionPins` and resolve
through `resolveGrantConnectionPin` in `apps/kernel/src/lib/kernel/grant-connection-pins.ts`
before binding `withConnectorConnection`; do not enforce pins in individual providers.
The HTTP scope-manifest and MCP tool selectors share this seam. Missing/inactive slots,
different explicit selectors and conflicting live provider pins fail closed without
primary fallback. Unpinned grants retain their existing selection behavior. Grant
issuance/capability-add signs the pin with the lifecycle event; bootstrap authority
is unchanged. The `/auth/agents` shared scope picker reads only non-secret choices
from `/auth/api/grants/connections` under the verified acting grant principal.
For GitHub token grants, the exact credential audience is the source of truth:
`githubGrantPinError` in `github/grant-pin.ts` refuses a conflicting pin on
issuance and capability updates, without rewriting the audience or credential kind.
The first-grant picker submits a matching audience/pin pair. Existing mismatches
are visible on `/auth/agents`; **Use audience slot** repairs the pin through the
same owner-authenticated, signed update rail. To target another slot, issue a new
credential-bound grant instead. Unbound or ambiguous audiences require reissuance;
they are never converted into a guessed OAuth, PAT or installation authority.

For app-hosted connectors, use `/connections/api/upstreams` to declare targets on
the existing app registration, `/connections/api/upstreams/connection` for personal
member custody, and `/connections/api/upstreams/call` for app-service invocation.
Never grant the app a raw upstream credential. Both this path and personal MCP use
`authorizeMemberConnection` in `apps/kernel/src/lib/kernel/member-connection-gate.ts`
for live member consent, connection state, org standing and org-admin suspension;
do not fork checks into routes. Org admins manage suspension on `/auth/members`
via session-only `/auth/api/org-connections`. `removeGroupController` persists
and signs suspension in its existing removal transaction. Retained org/member/
provider/slot policies prevent reconnect/retag bypass; service-wide policies also
cover future connections. Personal use is unaffected. Resume each policy explicitly.
The outbound transport shares credential injection and echo refusal with MCP.
Admission limits run before any database read. Successful calls are recorded with
signed member/app/org metadata, as are authorized upstream failures; refusals
make no upstream call and write nothing permanent. Never audit an app-selected
member until the call has passed authorization and reached the upstream transport.
Member bindings include the canonical set of declared path/method pairs, typed
path parameter bounds and query parameter names: additions, changes and removals require reconnecting, while
reordering does not. Earlier
destination-only bindings require one reconnect. Members review and seal on
`/connections/upstreams?appDid=...&upstreamId=...`. The page submits the reviewed
declaration's `binding` hash so a changed permission list is refused before sealing.
Declaration GET returns sorted unique operation-only `permissions` (for example
`GET /me`), an explicit `operationPermissionCount` equal to its length, and separate
`queryPermissions` (`QUERY name`). A declaration with 41 operations and 18 query
names therefore returns 41 operation permissions, not 59.
It also returns `consentPermissions`, the complete METHOD/QUERY/PARAM review list
from the same declaration snapshot as `binding`; the member page renders this
list rather than mixing the review hash with a later connection-status snapshot.
Connect/status responses retain a complete sorted plain-text `permissions` list,
including `QUERY name` and `PARAM METHOD /template {name} positive-integer maxDigits=N`;
with `connected: false` it is the current review list, not previously granted consent.
`consentedPermissions` separately returns the last recorded approval list, and
`reconnectNeeded` identifies a live old binding rather than a disconnected row.
Earlier connections without recorded permission metadata show an empty historical
list when changed; a current matching binding proves the current list.
Postman MCP shares the registry table and custody machinery, but uses the separate
`external-mcp-postman` / `primary` connection, not an app-bound slot. The app
upstream page does not change or disconnect that separate connection.
Declared paths may use whole `{name}` segments, with a corresponding
`pathParameters: { name: { type: "positive-integer", maxDigits: 20 } }` on that
path entry. `maxDigits` defaults to 20 and may be narrowed to 1–20. These bounds
accept decimal digits starting 1–9 only: no zero, leading zeroes, signs or coercion.
Each name is unique per path, matches `^[a-z][a-z0-9_]{0,63}$`, and has exactly one
bound; unused bounds and more than 16 parameters are refused. The matcher checks
method, literal segments, every parameter and exact segment count; trailing slashes
remain significant. Calls and signed intents always carry the concrete path, never
the template. No wildcards, URL decoding, traversal or separator escapes are allowed.
For example, `/campaigns/{campaign_id}` with a positive-integer bound accepts
`/campaigns/42`, but refuses `/campaigns/0`, `/campaigns/abc`, or an extra segment.
Exact-path declarations (including those with queries) keep their existing binding
hashes; adding or changing a template bound requires fresh member review and sealing.
Each PARAM line binds the method, template and entire name-sorted bound tuple,
separating multiple parameter bounds with `; `. Swapping bounds between methods
or changing their correlations across repeated entries also requires reconnecting;
equivalent grouping and ordering do not.
Query grants appear as `QUERY name`. Query values are bounded scalar selectors,
not URLs. The kernel serializes them, accepts only `If-Match` from the caller,
and returns only `ETag` and `Retry-After` in the JSON envelope's `headers` object.
Multipart upload is excluded; request bodies remain JSON text only.
When relaying a signed upstream intent, include the call's bounded `query` and
`headers` maps in its signed payload alongside method, path and body hash.
Canonical comparison binds the actual query string and `If-Match` value before
vault access; changing selectors or conditional headers invalidates the intent.
No-query intents remain compatible with no-query calls. Signer, freshness,
serving-agent, nonce admission and rollout checks remain on the shared intent rail.
See `/connections/api/spec` for exact declarations, destination binding and separate
read/write grants; neither app registration nor org membership is member consent.

Apps witness and invoke; profiles own connector lifecycle. A vertical app must not implement connector selection, OAuth, token-paste, token storage, or credential refresh. The user connects a provider on their Imajin profile once, then apps call kernel app-auth routes with the user's consent.

Use `GET /connections/api/connectors/status` with the `connectors:read-status` app scope to render live connected-service state. The response is only `{ id, connected, scopes }[]`; it never includes token, config, or secret fields. For actions, call the connector/domain route with the existing connector scope, such as `quickbooks:write`; the route resolves app-auth `userDid`, unseals the user's profile-owned token server-side, and returns only action output.

## The rule of thumb

> If you find yourself writing logic that *feels* like it belongs to a primitive
> (money movement, identity, attribution, auth), stop and look here first. The cost
> of one more inline re-implementation isn't this function — it's the next three that
> copy it, and the day two of them disagree on a payout.

## Known divergences (tracked, not yet converged)

- **Settlement:** `POST /pay/api/settle` delegates to the shared `settlePayment()` primitive (`apps/kernel/src/lib/pay/settle-core.ts`). The Stripe webhook consumer (`stripe-bus-consumer.ts` — `pay/api/webhook/route.ts` only verifies the signature and republishes the delivery as a `stripe.*` bus event) still settles Stripe payments inline via a structurally different `.fair` manifest shape (fractional shares of a checkout total, with fees recorded as signed `fee.*` receipts that the awaited fee-ledger reactor (`apps/kernel/src/lib/pay/fee-ledger-reactor.ts`) projects into `feeLedger` (one row per `receipt_id`) and whose wallet/`balanceRollups` credits are claimed idempotently by `applyFeeCredit()` (`fee-credits.ts`) — vs. canonical's absolute-dollar chain credited to `balances`/`transactions`), including processing-fee reconciliation that `/pay/api/settle` lacks. That ledger/crediting split is intentional, not an oversight: `feeLedger`/`balanceRollups` are read by other systems (e.g. QuickBooks export, transaction history), so rerouting the webhook's money-crediting through the canonical dollar-chain primitive would be an uncontrolled behavior change, not a refactor.
  **Tax:** the webhook honors a `.fair` `taxes[]` on the generic checkout. `processChainDistribution` computes every chain share on the pre-tax basis only (Stripe total minus Σ`taxes[].amount`; the processor-fee estimate stays on gross, the seller absorbing Stripe's fee on the tax) and books each tax row as a trust liability — a `feeLedger` row (`role: 'tax'`, `status: 'held_in_trust'`) plus a `transactions` row tagged `{ tax: true, trustLiability: true, remitted: null, … }` that `getTaxRemittanceOwed` reads. No internal balance is credited: the checkout is a Stripe destination charge, so the tax is already in the seller's connected account (`validateCheckoutBody` requires `taxes[].collectorDid` to be the seller).
  Both paths share `settlePayment()`'s manifest-signature-verification primitive (`verifySettlementSignature`). The webhook gates on it non-blockingly — an absent/invalid signature never stops settlement (Stripe already collected the money) and emits a durable `settlement.manifest.unverified` attestation. Full monetary-mechanics unification remains explicit follow-up work.
