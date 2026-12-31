# Imajin integration guide

For public copy, use the canonical [positioning](POSITIONING.md); change it there first.

Imajin supplies identity, relationships, attribution and payments through JSON over HTTPS. You can use the public contracts from any language; the published SDK supplies app sign-in and session helpers. This guide explains how to choose an integration flow, while each service's live spec defines its requests, authentication and errors.

## What you integrate with

The kernel serves **Attestation · Communication · Attribution · Settlement · Discovery · Revocation** and their shared rails. Identity is their subject. Apps built on Imajin register separate identities and own their code and deployment; they do not import kernel internals or read another service's tables.

The [kernel boundary map](architecture/KERNEL-BOUNDARY.md) separates retained trust contracts from the agent-operations extraction target and identifies missing public seams. It is a design map, not evidence that code moved; its inference and session-command recommendations await a ruling.

The [concise agent entry point](../apps/kernel/public/llms.txt) and [full integration guide](../apps/kernel/public/llms-full.txt) link the kernel's defined service specs. A spec is a contract, not a deployment inventory or a permission grant. Substitute your node's origin where appropriate. Independently owned apps publish their own API and setup documentation.

Use [spec search](https://jin.imajin.ai/spec/search?q=capability) for anonymous,
case-insensitive literal search across root, connector and registered HTTP
service contracts. Results identify service/spec, method/path and matching
fields, with unavailable services explicit. Existing `x-ui` metadata is preserved,
not invented UI guidance. Recipient-bound reach search stays inside that
recipient's public contract without general-catalogue fallback; no caller
credential is forwarded. Kernel support does not establish plugin-tool delivery.

## Choose your identity context

People, agents and groups have distinct DIDs. Key-backed registration verifies Ed25519 proof and derives the DID from public-key bytes. DFOS linking is separate and optional; the DID string is not a wallet address or proof of external-chain verification.

Soft identities support low-assurance onboarding under each service's policy but have no actor signing key. Verified email onboarding and soft identity resolution are not interchangeable: a resolver response does not itself set a browser session. Standing tiers are soft, preliminary, established, steward and operator; route-specific checks still decide access.

For a human acting as a business or organization, preserve the selected `x-acting-as` context. The server checks current membership, role and allowed services. Names, handles, ownership and defaults must follow the verified effective DID, not the raw personal session. An org refusal must not fall back to a personal action.

An agent authenticates with its own identity and credentials. Assignment establishes whom it serves; capability grants and live checks establish authority. Personal create, org provisioning and orphan adoption have distinct proof requirements. See the [auth spec](https://jin.imajin.ai/auth/api/spec).

An exclusively self-owned agent/presence first uses **Claim a self-owned agent
or presence** on `/auth/agents`. The current human and agent sign the same
five-minute, one-use kernel challenge bound to target, effective personal/org
owner and human actor. Org claims need a live auth-enabled human owner, not
admin/grant authority. The atomic membership transfer retains both proofs and
the removed self-owner row; prior provision, instance or ownership history
refuses. Claim preserves DID/key and existing self-mint but creates no binding,
runtime or capability.

Existing agent/presence DIDs without a provision or instance history can then use
**Sign & bind owner** on `/auth/agents`, under the verified personal/org owner.
The target's unique live owner membership and current human owner-key signature
are required; org context needs a live org owner with auth access, not an admin
or grant alone. Binding preserves the DID/key and creates no runtime or grants.
Revocation retains signed history and prevents rebinding, without deleting the
agent or unrelated authority. Follow the [kernel identity guide](../apps/kernel/README.md#identity-and-app-integration)
and auth spec rather than writing ownership records manually.

Native Imajin MCP management requires a direct human session and preserves the selected personal/org owner on status, scope changes and revoke-all, with live org owner/admin connections checks and no personal fallback. Agent OAuth is separate and projects channel grants under the agent DID. OpenClaw bundles declare the canonical MCP resource disabled and credential-free because trusted host caller binding is still blocked; a probe or org toggle is not authenticated runtime tools. See the [MCP runbook](ops/openclaw-mcp.md) before enabling a verified isolated one-agent OAuth profile.

Org provisions default the employee to the authenticated active human, separately from the acting org. Owners/admins may assign another active human, but that version stays suspended without grants, bundle or wake preparation until the employee accepts in **My agents** on `/jin` or `/auth/agents`. The session human sees their assignments across orgs in either personal or authorized acting-org context; only that employee decides the current version. Decline revokes, self-revoke/removal/suspension retain suspended agents and history, and admin rebind needs new acceptance. Legacy nulls are not guessed. Fresh controller lookup admits only the stored personal owner, accepted live employee, auth-enabled org owners/admins or audience-authorized runtime operators. Agent self or an existing controller can query it; acting-as, ordinary membership and config labels are not command authority. The org DID itself is excluded. Box SSH keys share the resolver. See the [kernel identity guide](../apps/kernel/README.md#identity-and-app-integration) for precedence and refusal details.

The registry-backed `/auth/agents` picker issues a first grant from one or more known scopes and shares its vocabulary with capability additions. Optional signed `connectionPins` bind a provider to one exact slot owned by the verified personal/org delegator, across connector purposes including GitHub. Owners can re-pin an active capability through its connection selector when multiple distinct slots exist; the signed update applies to all capabilities of that provider on the grant and preserves the others. Omission/null/empty updates do not clear a pin. MCP tools and HTTP scope-manifest selection refuse different selectors, unavailable slots or conflicting live pins without primary fallback; unpinned siblings do not widen them. This is separate from inference selection and the GitHub transport's exact audience-PAT binding. Read-time grant labels show expiry and seven-day warnings without changing enforcement; renewal remains issuer-controlled through `/auth/agents`.

Verified owners can explicitly connect two controlled agent/presence identities from `/auth/agents`. Personal owners sign with their login key; an organization requires its current human owner with auth access and an intent bound to the org, pair and action. The five-minute one-use proof is retained with the node-witnessed connection/DM system record. Agents keep their tier and message as themselves; no owner connections are inherited. Disconnect retains history and does not revoke an already-open DM thread.

Agent Create and Provision use the acting owner's stored `@<owner>-jin` prefix with an optional suffix. Leave the UI suffix blank for the base; APIs take the full handle. Invalid or doubled prefixes are refused, and collisions return 409 rather than auto-renaming. An owner without a handle supplies an explicit full handle. Revocation releases the handle through a reserved tombstone rename while retaining the DID, key and signed history; hard deletion is restricted to zero-history bootstrap identities. Provision creates selected grants and a bundle, while personal Create makes a bare identity and key. Fresh Local provisioning blocks completion until the separate keypair download and saved-file acknowledgment, for personal and acting-org owners. The key is response-only, not in the bundle or retrievable on retry; reload loses it. See the [provisioner guide](agents/envelope-provisioner.md#choose-the-handle).

## Register an app and sign in

Start with the [app template](https://github.com/ima-jin/imajin-app-template) and [registration contract](REGISTRATION.md). Declare only required scopes. App discovery visibility and sign-in audience are independent: a private app can let anyone consent without making those people organization members. The owner controls widening that audience; a delegate cannot silently widen it.

Use the published [auth-client SDK](../packages/auth-client/README.md). External packages use `@ima-jin/*`; workspace imports use `@imajin/*`. A package's private manifest flag is not evidence of publication status.

Await signing-key bootstrap before serving requests. With an existing keystore,
non-4xx fetch failures retry within a request-inclusive 120-second budget, then
exit with code 1 for supervisor restart. Explicit HTTP 4xx fails immediately;
first-boot one-time claims never auto-retry. The SDK owns timeout/backoff details.
Required kernel/userspace vault boot loads use a separate single-flight,
capped background retry until recovery; health and authenticated act-as report
not-ready 503 while required credentials are unloaded. Server components throw
`VaultNotReadyError`, never substitute personal identity; see
[boot readiness](../deploy/README.md#reboot-ordering-and-required-vault-credentials).
Extracted apps need the published SDK upgrade and rebuild/restart; kernel source
support does not update an installed consumer.

1. Configure the app's registry ID, DID, kernel URL and full public URL, including its basePath.
2. Begin login at the app's own handler so it creates isolated state before kernel consent.
3. Forward root callback parameters before claim/login gates and keep the registered callback unchanged.
4. Verify callback state and exchange the short-lived single-use authorization code using the app's signing key.
5. Establish the app session only from the kernel-returned subject and attestation, not client-supplied profile fields.

Use the same app DID for session readers and handlers. App cookies are isolated from each other and from the reserved kernel session cookie. Human session cookies are host-only by default; cross-app scoped tokens are a separate mechanism. Do not solve cross-app sign-in by copying the kernel cookie or weakening consent.

## Call services with the right authority

Use a user-delegated token for consented user operations. Use an operator-approved app-service token for the documented machine operations. Registration, operator approval, user consent and agent delegation are separate gates. A human-session-only route does not accept an app credential merely because it names the same DID.

Fetch the owning service spec for request schemas, required scopes and refusal behavior. Internal service keys, cron endpoints and development previews are not public integration shortcuts. Handle expiry, revocation, validation, rate limits and denied act-as as normal outcomes without retrying under another identity.

For app secrets, manifest sync adds declaration slots only. Generation or masked operator input needs a separate countersignature before a value is granted. Runtime adoption loads approved vault credentials into typed server-only configuration before dynamically importing database or server modules. Never put credentials in manifests, client bundles, chat or logs. See the [author](app-self-secrets-author.md) and [operator](app-self-secrets-operator.md) guides.

A configured human operator in personal context can restore a cleared app from `/jin` revoked history through a proposal pinned to its current signed revoke, or explicitly marked legacy evidence with the recorded revocation timestamp and no invented receipt. Missing timestamps refuse. A mandatory verified countersignature precedes any change; the same app identity/declarations return with retained history and linked reinstatement evidence, never silently restored secrets.

## Communication

Agent-subtype chat sends require the stored effective agent key through instance
custody or paired client signature/recent timestamp; invalid proofs never fall
back and missing custody/proof refuses before chat writes. Human/presence signing
and history are unchanged. The [chat spec](https://jin.imajin.ai/chat/api/spec)
defines canonical fields and statuses; noncustodied plugins need signing support
before rollout.

## Attribution and payments

A `.fair` sidecar describes contributors, attribution and economic distribution. Creative credit and payout shares are distinct. Use the [shared package](../packages/fair/README.md) and [canonical patterns](guide/canonical-patterns.md), rather than copying an illustrative manifest or fee chain.

A manifest is not evidence that payment completed. Settlement and signature-verification behavior depend on the funding path and entry point. Protocol, platform, node, buyer, scope, tax and processor handling must be read in the chosen flow; there is no universal two-percent fee or unconditional rejection of every unsigned manifest.

MJN is receipt-backed and withdrawable subject to the receipt currency and rail rules. MJNx is emitted for in-platform use and is not withdrawable. Accepted-unit checks reject unsupported units rather than converting them silently. An on-chain rail or token launch is not implied by the use of Ed25519.

For payment requests, party eligibility and control of the selected payer are distinct. Human organization owner/admin authority requires pay-service access. The authenticated human, effective caller and settlement payer have separate attribution. Card checkout and receiver-confirmed EMT follow their own contracts. Apps such as events own their checkout/ticket flows and documentation.

Issued requests freeze the effective issuer's anonymously disclosed names and
structured address in `fairManifest.issuer`, bound into `contentHash`, rather
than reading a live profile address on each invoice view. Gated fields and
client-supplied issuer overrides do not enter the snapshot. Legacy requests
keep their prior hash and display-name fallback without an address or backfill.

See the [pay spec](https://jin.imajin.ai/pay/api/spec) and [whitepaper](mjn-whitepaper.md).

## Connections and provider access

People connect providers on their profiles; apps inspect safe status and invoke authorized kernel actions. Apps do not receive provider secrets or duplicate connector lifecycle.

Connector slots show their provider kind and own captured GitHub login/installation ID, not an inferred email; missing legacy metadata is labelled unknown. Add connection requires a label. Owner-scoped live grant references list agent DID, capabilities, expiry and audience with links to the matching grant card. Remove/disconnect refreshes those dependencies and requires confirmation naming affected grants; cancellation sends no mutation, and failed reads/owner mismatch refuse. GitHub grant issuance separately requires an available explicit credential audience and matching slot pin, showing the verified personal/org grantor rather than defaulting to `all`. See the [kernel guide](../apps/kernel/README.md#identity-and-app-integration).

Connector records separate vendor (`provider`), use (`purpose`: `inference` or `billing`), holder (`ownerDid`) and connection slot. Provider spelling is not authority; billing and inference credentials are not interchangeable. App upstreams retain their exact member-approved binding independently of the hostname used as vendor.

Organization-held keys are write-only, including for the loading administrator. Human owner/admin act-as with connections-service access controls loading, revocation and member grants. Human members need active grants; assigned agents use their verified principal relationship. Current assignment, membership, allowed services and revocation are checked per call.

Member-held Postman access is personal, with a fixed target and reviewed saved-data reads. App-hosted upstreams declare exact destinations and method/path permissions, optionally with whole-segment positive-integer parameters bounded to 1–20 digits. Operation counts, query consent and method-bound PARAM bounds are separate parts of the reviewed binding; changing them requires reconnection. Calls and signed intents carry concrete paths, never wildcards or sample IDs. Connecting credentials does not grant app authority without member consent. Writes have a separate scope ceiling and reason requirement. See the [canonical upstream policy](guide/canonical-patterns.md#connector-lifecycle-and-app-facing-invocation).

Org-tagged connections remain subject to retained administrative suspension before custody access; personal untagged use is separate. Membership removal revokes member grants and persists suspension. Rejoining, reconnecting and retagging do not restore revoked authority.

Successful upstream calls and authorized upstream failures have signed outcome metadata. Admission and permission refusals write nothing permanent. Credentials, request bodies and raw provider errors are not audit output. See the [connections spec](https://jin.imajin.ai/connections/api/spec) for limits and wire details.

Generic remote OAuth MCP connections use a separate [review flow](remote-mcp-connectors.md)
for one selected agent under the verified personal/org owner. OAuth read scope
is the default, not tool consent: approve exact tools separately, treating absent
read-only hints as write/unclassified. Live owner-issued `remote-mcp:read` and
additional write authority gate each call. Sealed tokens never reach the agent;
revocation refuses new calls without promising cancellation of admitted exchanges.

The same guide owns signed requested/outcome call evidence, original-argument
privacy, response hashes and metadata-only org-signed outside-log witnessing.
These records distinguish kernel-observed calls from org-observed source history;
neither is a source author's signature or proof of the truth of outside claims.

## Agent and inference integration

Business-owned instances have distinct agent DIDs and signed desired lifecycle
history, not kernel-to-runtime RPC. Owner-box claim uses the current human
business owner's signature and a single box-encrypted exchange; its installer
accepts only full-SHA templates and passes an opaque SecretRef, not a key file.
The `/jin` provisioning card derives template and access readiness from verified
current observations; stale checks and missing owner ingress confirmation stay
Pending. See the [owner-box runbook](../deploy/owner-box/README.md) for profile SSH
keys, sealed tailnet enrollment, non-login-account limits and one-shot recovery
boundaries. The [Control UI proxy](../deploy/openclaw/README.md) separately gates
browser access through Imajin login and live owner/scoped operator admission.
Public `/spec` exposes card-kind discovery metadata, not resolved private state
or authority to execute an action.

Business profile **Agents** opens the member-gated instances page. Members can
list/chat; authorized owners/admins publish create/start/stop/destroy requests.
Template, target, requested state and all-time incurred USD refresh after
writes and every five seconds, with unpriced usage explicit. Failed reads clear
private state. `/jin` personal panels instead pause while acting as an org;
switch to yourself for personal cards. See the [kernel guide](../apps/kernel/README.md#business-instances-and-owner-boxes).

Kernel Warp dispatch accepts a separately registered exact `host`, independent
of the environment. Unknown/foreign targets refuse without hosted retry;
an accepted-run host mismatch must be inspected, not redispatched. Live human
owner/org-admin registration, signed target evidence and external plugin limits
are described by the [Warp spec](https://jin.imajin.ai/warp/api/spec).

Use the calling agent's own credentials and explicit principal grants. Discover usable models and safe route diagnostics from the [inference contract](https://jin.imajin.ai/infer/api/spec), rather than assuming every loaded connector is callable. Configuration metadata for a tool connector does not prove its tool authority.

Verified recent message/channel references select eligible inference credentials in the order speaker personal → agent own → speaker org grant → authorized org. Invalid references continue without a speaker; raw DIDs confer no key access. Speakerless turns use agent own → authorized org. Recorded speaker/source/reference is separate from billing, which stays with the credential owner. Current human controllers can inspect metadata and recent turns, or seal/remove an agent's own key, in **Keys** on `/jin` and connector pages; values are never readable and removal retains signed history. Org-granted Warp diagnostics share dispatch's live authorization/custody policy without probing a credential. The [kernel guide](../apps/kernel/README.md#connectors-and-inference) explains these boundaries.

Owners curate each connector's Offered models independently of its default; consumers see offers plus that default, even for an empty list. Org-held consumers use the org's list. Namespaced `imajin.contextWindow`/`imajin.maxOutputTokens` prefer provider metadata, then explicit family limits, with null for unknowns. Curation changes discovery, not explicit-model authority. App-token self-discovery adds grant-grouped `delegatedConnectors` with grantor, scopes, slot and denied reasons; unavailable grant metadata is explicit, not an empty-success claim. No credentials are read or returned.

Signed-registry hosted instances are the exception to speaker priority: unique
started history and a live inference assignment bind turn/non-turn requests to
the owning org's sealed connector only. Invalid/unmeasurable configured budgets
refuse before unseal; no speaker, personal, agent, app or platform fallback.
The shared emitter bills the org with agent/instance/session/turn attribution.
This is kernel routing support, not deployed hosted-runtime or duplicate-meter
acceptance. Org model management reads canonical node self-custody and transitional
owner-subject custody without relaxing provenance or lifecycle refusals.

For GitHub, the exact credential audience is authoritative over its matching
pin. **Use audience slot** repairs only the pin through the signed owner rail;
another credential requires a new grant. OAuth code/device flows request
`repo workflow`; repo-only tokens still work and need reconnect for workflow
writes. Granted metadata, not requested scope, drives the advisory status.
See the [GitHub runbook](agents/github-git-read-proxy.md).

Warp key rejection is HTTP 403 `warp_key_rejected` with original `upstreamStatus`
and `retryable: false`, not a session-login failure. Dispatch/runs in verified org
context point the org admin to the org-held key in connector Settings; personal
context points to its own sealed key. Upstream 5xx remains 502. Catch logs contain
only typed status/code/traceId, never raw exceptions or request material.

For staff provisions, select a full-SHA workspace template through the verified owner's existing GitHub OAuth authority. Manifest ownership preserves staff files while refreshing template-owned instructions and skills; legacy missing-manifest behavior remains separate. Explicit semantic-memory configuration uses the agent-authenticated passthrough and existing connector budget, with workspace-only keyword fallback on unavailable embeddings. See the [provisioner guide](agents/envelope-provisioner.md#staff-workspaces-and-semantic-memory) for both contracts and plugin prerequisites.

The [passthrough package](../packages/openclaw-infer-passthrough/README.md) and [host runbook](../deploy/infer-passthrough/README.md) define gateway transport and auth-mode declaration. An identity selector never grants key access; do not fall back to a gateway credential after agent refusal.

Use stock gh/git through the plugin-supplied, UID-authenticated loopback GitHub messenger. The plugin alone mints/caches a token bounded by live self-consent, one exact grant/owner/credential audience and at most 600 seconds; default/inference refresh tokens omit GitHub. Bound tokens never change credentials or fall through to the org. The passthrough ignores caller Authorization, obtains a request-local plugin credential and attaches it only to the kernel hop, never argv/env/config/transcripts. Missing peer evidence or plugin availability refuses without fallback. Separate Linux OS users/services isolate mutually untrusted agents. The kernel retains signed requested/HTTP-outcome pairs, not proof of completed writes; audit failure cannot undo upstream effects. Legacy unbound-token layering alone retains safe-denial replay and the 8 MiB cap. Follow the [GitHub runbook](agents/github-git-read-proxy.md) for minting, non-secret channel/routing configuration, gh preflight compatibility and required operator rollout; source support is not live acceptance.

Incurred usage is the kernel's meter, not a complete provider invoice. Provider-billed reconciliation needs its own sealed billing credential and scope. Missing cost is not proof of free use. The [usage spec](https://jin.imajin.ai/usage/api/spec) defines both views.

Passthrough rows are asynchronous projections of signed system-class receipts;
replay deduplicates by usage ID without repeating the unchanged inline spend
transactions or daily balance debits. Publish failure leaves the completion
served and reports `usage_publish_failed`, with no unsigned row fallback.

The explicitly registered OpenClaw gateway emitter records direct model turns with agent/session IDs and cache counts, excluding already-metered Imajin calls. Warp enterprise statements and Kimi global-USD bills provide separate provider-wide billed evidence, not per-model allocation. Emitter health distinguishes silent-with-activity and poor loop joins from idle or unknown evidence. See [cost reporting](DEVELOPER.md#incurred-only-cost-reports) for billing eligibility, sealed-key setup, periods and operational checks.

Claude Code/NanoClaw readers are explicitly dormant until activated through their
owned deployment contracts; dormant inventory is not Spend coverage. Local
compute records host/service-owned native quantities separately from pricing.
Public cost-to-date remains disabled until a reviewed green audit and explicit
opt-in; a signed rollup aggregate is not proof of complete metering.

## Communication, proof and private data

Signed records prove their documented assertion and signer, not every claim an application attaches to them. Node-witnessed actions are not actor-key signatures. Preserve the proof model, current disclosure policy and revocation state.

Collecting documents appear immediately in their creator's and every signer's `/auth/attestations` lists, with an **Open created document →** link after creation. Personal and acting-org author views remain separate; unrelated accounts cannot read the request.

Media-share invite acceptance requires sign-in or completed sign-up, not a sessionless click or email-only stub session. First-time registration claims the existing stub DID, preserving its shares; acceptance rechecks the live grant under the verified effective recipient. Protected asset responses are private/no-store. Recognized invite email links last 24 hours, ordinary sign-in links 15 minutes. Confirmed mail with a pending audit is not a failed delivery: the outbox retries chaining only, never automatic redelivery.

Chat uses TLS in transit and stores plaintext at rest on the hosting node in `chat.messages_v2.content`. Push notifications carry the first 200 characters of the message preview. Message encryption is planned but not implemented; public key bundles do not protect current stored messages. No forward-secrecy or post-compromise guarantee is made. Read the [chat spec](https://jin.imajin.ai/chat/api/spec) and [security disclosures](../SECURITY.md).

Hosted org-instance chat checks current owning-org membership on every send,
including existing threads. A member may send personally or as that org, with
the human and effective sender retained separately. Refused content is never
stored/delivered; signed refusal evidence is retained without it. Personal bot
Telegram admission instead uses private owner approval and a live bot-bound
link, never a controller grant or channel allowlist. Follow the
[channel guide](../apps/kernel/README.md#personal-owner-channel-linking).

Direct acceptance links both members to the canonical DM. Hash-only sends recover recipients only from the effective sender's active matching two-member personal pod; absent proof returns `400 recipientDid required` before writes. Signed, idempotent repair of eligible old single-member DMs retains history without replaying notifications; see the [kernel guide](../apps/kernel/README.md#identity-and-app-integration). OpenClaw bundles separately configure sealed main-session notification wakes; [first boot](agents/openclaw-first-boot.md#notification-wakes) explains setup and the chat-consumer limit.

Legal-entity fields use independent release policy and dedicated consumer reads. Financial identifiers are individually sealed, with non-secret references in private documents. Generic media or vault permission does not reveal them. Human-session and service-scoped organization authorization still apply. See the [auth spec](https://jin.imajin.ai/auth/api/spec).

## Run a node or contribute

The repository is source-available under the [Imajin Network License](../LICENSE.md). Run the kernel locally using [contributor setup](DEVELOPER.md). Independently owned apps use their own repositories, build commands and deployment procedures.

Kernel registration uses a signed node attestation and approved build, not an arbitrary caller-supplied DID/hostname pair. Consult the [registry spec](https://jin.imajin.ai/registry/api/spec). Relay index discovery is read-only and non-authoritative, with asynchronous catch-up; verify signed proof records rather than trusting browse hints. See [relay admission](relay-dfos-peer-admission.md).

Corpus sources use registry-resolved ownership and that owner's OAuth connector.
Live human members/maintainers with auth access can read the org corpus;
owners/admins write, while explicit owner grants remain independent. Delegated
agents need scoped, target-bound member authority; acting as the org does not
promote a member to writer. Removal applies on the next membership-authorized
request. Signed sync intervals, verified webhooks and decision-filtered retrieval
retain history; historical decisions need a full crawl or thread re-ingestion.
Default search layers member-org corpora, explicit grants and the acting
principal's own corpus; ordered `ownerDids` narrows/reorders candidates, never
authority. Each layer rechecks live access. Denials expose only owner/scope/status;
authorized hits/freshness have checked owner/source labels and one global budget.
Earlier owners win at equal within-index rank, not raw cross-index BM25 score.
Explicit `onBehalfOf` keeps its single-owner response and 403 contract.
See the [corpus runbook](../apps/corpus/README.md).

For operational setup, use [environment configuration](ENVIRONMENTS.md), [deployment](../deploy/README.md), [deploy posture](ops/DEPLOY-POSTURE.md) and the [SSH deploy contract](deploy/vault-ssh-deploy.md). Source code and fixture tests do not establish production rollout or host trust.

Contributor CI and Sonar requirements are in the [root README](../README.md#contributing). A successful compatibility skip is not a scan; check the actual analysis and quality gate on the exact head.
