# @imajin/kernel

The kernel is the Next.js application implementing **Attestation · Communication · Attribution · Settlement · Discovery · Revocation** and the shared rails that serve them. It is what a node operator runs, not a registered third-party app.

Apps built on Imajin own their repositories, identities and deployment procedures: [coffee](https://github.com/ima-jin/coffee), [dykil](https://github.com/ima-jin/dykil), [events](https://github.com/ima-jin/events), [learn](https://github.com/ima-jin/learn), [links](https://github.com/ima-jin/links) and [market](https://github.com/ima-jin/market). They use the [registered-app contract](../../docs/REGISTRATION.md), published SDKs and public APIs, never kernel-internal imports or another service's tables. Broker-agent and corpus are internal services.

## Run it

```bash
pnpm --filter @imajin/kernel dev
```

The local kernel listens on port 3000 and has no basePath. Follow [contributor setup](../../docs/DEVELOPER.md) for prerequisites, environment configuration and migrations. [Environment configuration](../../docs/ENVIRONMENTS.md) and [deployment](../../deploy/README.md) describe operator procedures; source support is not proof that a host is configured.

## Identity and app integration

People, agents and groups have distinct DIDs. Human organization act-as requires live membership, role and allowed-service checks. Use the verified effective identity for ownership, names, handles and labels; a refused org action must not fall back to the personal DID.

Registered apps use user-delegated tokens or operator-approved app-service credentials. App visibility and sign-in audience are independent: a private app can admit anyone to consent without making them an organization member. Registration, operator approval and user consent do not replace one another.

Owner-filtered registry reads use the verified effective DID, including an agent's
live delegation-based org act-as authority without membership. Missing credentials,
denied act-as and unavailable auth remain distinct 401/403/503 outcomes, never a
personal fallback. Hidden-app detail refusals remain 404; this read support does
not broaden registration, update or revoke authority.

App sign-in starts in the app's login handler, preserves callback state and exchanges a short-lived single-use code with proof of the app's signing key. The app session uses only the kernel-returned subject and attestation, with its own isolated cookie. See the [SDK](../../packages/auth-client/README.md).

Await `loadAppSigningKey()` before serving. Existing-keystore bootstrap retries
every non-4xx fetch failure, including aborts and unreadable/malformed responses,
within the default request-inclusive 120-second budget, then exits with code 1
for supervisor restart. Explicit HTTP 4xx fails fast; first-boot claims never
auto-retry. The [SDK failure policy](../../packages/auth-client/README.md)
owns backoff and timeout options. Extracted apps need a published dependency
upgrade and rebuild/restart; kernel source support alone does not update them.

An agent has its own DID and credentials. Organization agents use provisioning rather than the personal create flow. Orphan adoption checks live human administrator authority and original-key proof without changing the agent DID or key. Assignment describes whom an agent serves; current grants and per-operation checks determine its authority.

If an existing agent or presence identity owns itself, first select the intended
personal or organization owner on `/auth/agents` and use **Claim a self-owned
agent or presence**. Request a challenge, have the agent review its target DID,
new owner and signing human, and sign the exact UTF-8 challenge using its current
key without an added newline. Paste only the agent's Ed25519 hex countersignature,
then **Sign & claim ownership** with the current human login key before the
five-minute challenge expires. The kernel verifies both current keys, the
authenticated human and effective owner; org context requires a live auth-enabled
org owner, not an admin or grantee. No private key is sent.
The claim atomically consumes the one-use challenge, retains the self-owner row
as removed, establishes the selected owner's membership and records both proofs
in node-signed `identity.owner.transferred` history. Prior provisions, instance
chains, adoption/ownership history and non-exclusive self-ownership are refused.
The DID, keys, credentials and unrelated grants are unchanged. Existing app
registration/self-consent remains usable; an unregistered claimed presence
without a provision can register and mint as itself under its new membership
owner. This membership
transfer does not create an instance binding or grant inference authority;
continue with the explicit binding below and retain the bot's live infer assignment.

For an existing agent or presence DID without a provision or any instance history,
use **Bind an existing agent or presence DID** on `/auth/agents`. Select the
verified personal owner or owning org, enter the full DID, choose OpenClaw or
NanoClaw, then **Sign & bind owner** with the current human login key. The target
must have exactly one live owner membership matching that effective owner;
org context additionally requires a live human org owner with auth access,
not merely an admin, employee, controller or grantee. The human proof is retained
inside node-signed `instance.created` history. This records ownership only:
the DID and keypair stay unchanged, and no runtime, bundle or grants are created.
Any prior provision or instance history, including retired history, refuses
binding with 409. **Sign & revoke binding** appends owner-countersigned
`instance.destroyed` history; it does not destroy the agent or revoke unrelated
credentials/grants, and that DID cannot be rebound. Binding-only records are
excluded from business runtime management. The [auth spec](https://jin.imajin.ai/auth/api/spec)
owns the request and refusal contract; live bot approval and message delivery
still need separate operator verification.

New organization provisions default `employeeDid` to the authenticated active human member, never the serving org. Owners/admins may assign another active human member: that binding starts pending, with a suspended identity and no grants, bundle or wake preparation. On `/jin` or `/auth/agents`, **My agents** lists the session human's bindings across orgs regardless of selected acting context. Only that employee may accept/decline the current assignment version or revoke their accepted binding. Each decision commits with a node-signed witness record, not an employee-device signature; signing failure rolls back activation and grants. Decline revokes the provision; self-revoke, member removal and account suspension retain and suspend the agent, without releasing its handle or deleting history. An org owner/admin can rebind on the existing agent page, always requiring new acceptance. Restoring membership/account never auto-resumes agents. Personal provisions may leave the binding null; legacy bindings are not guessed or backfilled, and idempotent retries cannot rebind them. See the auth spec for `/api/agents/mine` and `/api/agents/provision/{id}/binding`.

Agent controller lookup uses fresh stored provision ownership, or a unique signed live instance binding only when no provision exists. It admits the personal owner, bound live human employee, auth-enabled org owners/admins and audience-authorized `runtime:operate` grantees, in that precedence order. The serving org DID itself is never a controller. Only the agent itself without acting selectors, or a current controller, can query the metadata-only `{controller, via}` result. Verified acting-for must name a controller; acting-as, chat membership and config owner metadata confer no command authority. Removal, suspension, demotion and grant revocation/expiry take effect on the next read. The same resolver supplies sorted, deduplicated box SSH keys, including org admins and bound employees but excluding the org DID's own keys. The [auth spec](https://jin.imajin.ai/auth/api/spec) owns the wire contract; lookup support does not prove a runtime consumes it.

An authenticated agent can inspect its own delegation grants without already holding a capability. The metadata-only self read includes personal and organization issuers, capabilities, audience and expiry; an explicit history option includes expired and revoked grants. Acting selectors cannot change the grantee, and human or app-service credentials are refused. No credentials are returned and no grant is renewed; renewal remains issuer-controlled. See the [auth spec](https://jin.imajin.ai/auth/api/spec) for the wire contract.

On `/auth/agents`, zero-grant cards use the same registry-backed scope picker as capability additions: choose one or more known scopes, not free-form text. Personal and authorized organization grants use the verified acting delegator's live, non-secret connection choices across all connector purposes, including GitHub. Optional `connectionPins` bind a provider to an exact slot. The owner can set or change an active capability's pin through the existing capability update: multiple distinct slots show a connection selector, one slot shows its label, and an unavailable pin never silently falls back. A signed, atomic update affects every capability of that provider on the grant while preserving other providers and capabilities; omission, null or empty updates do not clear pins. MCP connector tools and HTTP scope-manifest selection enforce all applicable live provider pins: a different selector, unavailable slot or conflicting pins refuses without primary fallback. An unpinned sibling cannot widen a pinned grant. This does not change inference selection or the separate audience-bound GitHub PAT transport.

Grant reads and both grant UIs derive expiry from `expiresAt`, even if storage still says active; revoked takes precedence. `/jin` and `/auth/agents` flag expired or within-seven-day grants and link to the existing issuer-controlled renewal flow. These presentation labels do not rewrite stored authority or alter enforcement.

GitHub pins must match the grant's single exact OAuth, PAT or installation audience;
the audience is authoritative. Conflicting or unbound pin writes return 400 without
changing the audience, credential kind, scopes or lease. Existing mismatches show
**Use audience slot** on `/auth/agents`; the owner repairs only the pin through the
signed update rail, with that slot connected under the same owner. Another
credential requires a newly issued credential-bound grant, never silent retargeting.


Personal OAuth, native and credential-paste cards share one selected connection
slot with add/rename/remove controls. Missing or removed selections never mount
Primary silently; org service-key sections and pending/special cards retain their
separate behavior. Slot controls do not imply that every credential/settings form
has completed multi-slot adoption. New removals tombstone the old name and retain
its immutable ID and signed original-slot history; explicit name reuse creates
a fresh connection without copied custody or scopes. Old already-removed names
remain spent, stale writes cannot revive them, and `~` names are reserved.

On `/auth/connectors/github`, a direct human in personal or authorized org context
can **Seal PAT** with a label and masked fine-grained token. The field clears on
submission and every outcome; reads show labels/audience DIDs only. The existing
agent grant picker discovers those labels without typing a DID. **Remove**
confirms a slot-wide withdrawal of credentials and grants: use a separate named
slot to avoid sharing OAuth's disconnect lifecycle. Primary disconnects rather
than being removed. Agent/delegated custody callers and unauthorized org members
are refused. The [GitHub spec](https://jin.imajin.ai/github/api/spec) owns the contract.
GitHub grant issuance requires an explicitly selected, available credential audience and matching `connectionPins.github`, never an implicit `all` audience. The picker shows the verified acting grantor: personal employee OAuth/PAT connections and organization App installations belong to different owners. Installation grants provide the read baseline; employee connections provide the write path. Collapsed cards show the audience and slot. Slot cards identify connector/provider kind and the slot's own captured GitHub login or installation ID; missing legacy metadata is unknown, not disconnected. New slots require a label. Slots list only their owner's live grant references, with agent DID, capabilities, expiry and grant links. Remove/disconnect re-reads those dependencies before confirmation, names affected grants and refuses on metadata failure or owner mismatch; cancellation makes no mutation. This warning is not grant renewal or reassignment. See the [GitHub runbook](../../docs/agents/github-git-read-proxy.md).

GitHub authorization-code and device connections request `repo workflow`.
Existing repo-only tokens remain usable; reconnect to approve workflow-file
writes. The slot's `oauthWorkflowPermission` is GitHub-recorded granted scope
metadata (`granted`, `missing`, `unknown`, or null without a usable OAuth bundle),
not an Imajin capability or a permission inferred from the request. PAT and App
installation permissions remain separate.

The **Connections** control on `/auth/agents` lets a verified personal owner or current organization owner with auth-service access explicitly connect two identities they control, including presence agents without grants. The human signs a five-minute, single-use intent bound to the acting owner, agent pair and connect/disconnect action; a cookie without the login signing key is insufficient. Connection, node-witnessed owner proof, DM membership and the broker-labelled system message commit atomically. Agents retain their tier and send as themselves; the broker is not added to the DM. Disconnect timestamps the retained connection, preserves history and does not promise to revoke an existing DM thread; reconnect reuses the row. Other human invite and DM gates are unchanged.

Direct-invite acceptance creates or reuses the canonical DM, inserts both members and links the personal pod in the signed transaction. A send opened by DM hash without `recipientDid` recovers the pair only from the effective sender's active, exactly-two-member personal pod with the matching canonical hash; otherwise it returns `400 recipientDid required` before chat writes. Existing access/consent gates remain. Notification and mention labels follow the effective personal/org sender. For eligible historical single-member DMs, an operator can run `pnpm exec tsx --tsconfig apps/kernel/tsconfig.json scripts/repair-single-member-dms.ts` with the normal kernel database/signing environment. The idempotent repair retains conversations, messages and existing members, fills missing membership/NULL pod links with signed evidence, and sends no historical notifications. Source support is not evidence that this repair ran.

Agent-subtype chat sends require the stored effective agent's own Ed25519
signature. The kernel uses existing purpose-bound instance custody when
available; otherwise clients supply paired `signature` and `createdAt` over
`canonicalize({conversationDid, content, fromDid, createdAt})`, using the resolved
conversation and effective sender. The timestamp must be exact ISO within five
minutes. Reply/media metadata is outside this proof. Malformed proofs return 400,
invalid proofs 403 and missing custody/proof 503 before conversation, membership
or message writes; supplied invalid proofs never fall back. Human/presence sends
retain best-effort node signing, and historical messages are not backfilled.
Noncustodied plugins need compatible signing support before rollout; see the
[chat spec](https://jin.imajin.ai/chat/api/spec).

Create and Provision show the stored acting owner's `@<owner>-jin` prefix and an optional suffix. Leave the suffix blank for the base handle; enter only the suffix for another agent. API clients send the full composed handle. Minting checks the stored serving principal, not a client-supplied owner name. Invalid or doubled prefixes are rejected; a collision returns 409 and requires a chosen suffix, never a random rename. An owner without a handle must supply an explicit full handle. Active agents are not renamed by this defaulting rule.

**Provision agent** creates an identity, selected grants and a harness bundle; **Create Agent** creates a bare identity and keypair in personal context only. A fresh Local provision returns `{provision, keypair}` once, including when a later grant/render step fails. For personal and acting-org owners, a blocking dialog requires **Download Keypair JSON**, then the saved-file acknowledgment, before **Finish provisioning** clears the in-memory key and refreshes the page. Escape, backdrop and background actions cannot dismiss it. Save `.agent-<handle>.json` in mode-0600 storage; OpenClaw uses sealed map-mode plugin custody and retains the source file for the separate passthrough updater. The bundle remains keyless and downloads separately from the provision card. Reload still loses the key: reads and idempotent retries cannot recover it. The browser acknowledgment is not proof of safe storage. Hosted custody and direct Create downloads are unchanged. See the [provisioner guide](../../docs/agents/envelope-provisioner.md).

Owner-authorized revocation releases the handle by renaming the identity to reserved `~revoked-<full SHA-256 of DID>`. The DID, key and signed history remain; public identity resolution reports it revoked. Both direct and provisioned agents use the verified acting owner, with the human retained as audit actor. Permanent deletion is a narrow bootstrap-only exception: the owner-only eligibility check and locked write recheck require absence of authentication history and of signed history beyond genesis, otherwise return 409. New agents already have signed app-registration/consent history and are not eligible merely because they have never booted. A successful deletion retains the provision attempt and signed `agent.deleted` record; never delete history manually.

OpenClaw staff provisions can select a workspace repository/path at a full commit SHA through the verified owner's existing GitHub OAuth connector, live read grant and repository disclosure allowlist, never node credentials or personal fallback. The template owns policy; the kernel substitutes provision data and fresh live grant IDs and records both DIDs and the source pin in a receipt. `WORKSPACE-MANIFEST.json` explicitly lists template-owned files to refresh and staff-owned files to seed once and preserve, including nested skills/support files; unlisted continuity files remain untouched. Only a missing manifest selects the legacy eight-file behavior, preserving USER's human section and MEMORY/memory. Workspace-only re-apply verifies the receipt, never replaces runtime config/keys or starts the runtime, and retains first-run completion. Follow the [staff workspace contract](../../deploy/openclaw/README.md#staff-workspace-pinned-artifact-owned-templates) for bounds, refusal rules and dry-run/apply.

OpenClaw bundles configure `wsNotifications` at both plugin top level and `agents.main`, injecting connection-request and chat-message scopes into `agent:main:main` with `sessionPerWake: false`. Plugin hook tokens use the same DID-derived store SecretRef; core `hooks.token` uses its whole `${NAME}` env template, not a SecretRef object. The generated `gateway-with-wake.mjs` resolves that exact entry through OpenClaw's SDK into the child gateway/validation environment only, never argv, config or a temporary file. The kernel seals the wake credential for the effective owner and grants it only to the agent; existing-provision preparation reuses that grant without replacing the identity. Run `openclaw imajin seal-wake --agent main` as the gateway OS user/profile, then validate and supervise the gateway through the wrapper; missing/mismatched custody fails closed without an ambient-token fallback. Workspace-only apply does not install runtime config. Follow [first boot](../../docs/agents/openclaw-first-boot.md#notification-wakes) for plugin compatibility and consumer limits. A rendered scope is not evidence of a live wake or chat consumer rollout.

Keep `hooks.defaultSessionKey: "agent:main:main"` aligned with both notification targets. `allowedSessionKeyPrefixes` contains exactly `agent:main:main` and `agent:main:imajin-peer:`; the latter admits controller-routed peer DM sessions, not new controller authority. Missing, narrowed, duplicate, wrong-agent or broader lists fail verification, and stale main-only pinned bundles refuse before apply. Without the default, OpenClaw generates a `hook:` session rejected at startup. Config validation alone is insufficient: confirm sustained launcher startup and actual default/peer wakes with a compatible plugin before claiming delivery. Workspace-only apply does not change runtime hooks.

New OpenClaw renders enable `plugins.entries.tokenjuice.enabled` by default.
The renderer caller can opt out with `renderOpenClaw(envelope, { tokenjuice: false })`;
this is not a persisted provisioning preference. Install `@openclaw/tokenjuice`
if absent and merge the generated entry on deliberate bundle apply. Rendering
alone changes no running agent; see the [envelope package](../../packages/claw-envelope/README.md).

## Business instances and owner boxes

The business instance registry mints a distinct agent DID and seals its key in
business-subject Tier 0 vault custody, never in a creation response or bundle.
Verified human owner/admin business context controls desired lifecycle transitions;
personal, ordinary-member and delegated-agent contexts cannot substitute. Signed,
sequence-linked created/started/stopped/destroyed history is replayable; `serviceOf`
describes a binding, not membership authority. Destroy hides the instance from the
active list while retaining its DID, encrypted key and history. A requested start
is not evidence that a runtime deployed.

Business profiles and their **Agents** tab open
`/auth/agents/instances?orgDid=<business DID>`. Live human members can list
instances and open chat; owners/admins with the existing auth-service authority
can create, start, stop and destroy through signed lifecycle routes. The page
shows template, target, requested state and all-time incurred USD spend, with
unpriced usage disclosed separately. It refreshes after writes and every five
seconds; failed reads clear private data and controls. Personal context is not
business membership, and removed/non-members or agent delegates cannot use the
page as a bypass. Requested status is not runtime health or proof a provisioner ran.

For `owner-box` OpenClaw instances, the [owner-box runbook](../../deploy/owner-box/README.md)
defines cloud-init, claim, installation and access. The current human business
owner approves the ten-minute console code on `/jin`; owner/admin install authority
does not confer claim-key export authority. Only the bound box can decrypt the
one-time exchange. The runner commits the agent to OpenClaw's local SecretRef store
before install polling; template context contains only `{source, provider, id}`,
never a private key or `keypairPath`. The local store API is write-only but its
SQLite value is not cryptographically encrypted at rest. Protect disk and backups.
Loss before custody commit fails closed without a second export.

### Remote box vault recipients

A remote box can also register its **own** signing DID through that same claim.
It generates a separate Ed25519 keypair locally and keeps the private key there;
only `recipient: {did, publicKey, proof}` accompanies the existing instance ID
and X25519 delivery public key. The DID uses base58 of the full public key.
The proof signs the canonical `owner-box.recipient` intent binding both public
keys and the instance. The [auth spec](https://jin.imajin.ai/auth/api/spec)
defines its exact bytes and validation rules.

The human owner's approval on `/jin` is the signing event. In the same
transaction the kernel registers an `actor/box` identity and retains the
recipient binding and box proof in signed claim history. `serviceOf` names the
verified acting business, not the human's personal DID; it grants no membership,
agent capability or vault access by itself. Existing identities cannot be
adopted through this flow. Clients omitting `recipient` retain the existing
agent-signer and optional Tailscale exchange, without a box recipient.
The supplied owner-box runner currently uses that legacy exchange; a recipient
client must retain its separately generated signing key locally.

After the one-time claim exchange commits, the box uses
`authenticateBootstrapIdentity(authServiceUrl, {did, privateKey})` with its own
key. A grant's `recipientDid` is this DID (`consumerDid` at import,
`grantedTo` in the vault). Import requires that box's live signed owner and
matching human acting context. Discovery and fetch use the existing purpose-bound
vault routes and `loadFromVault`; grant expiry, withdrawal and private-custody
exclusions still apply. Authentication and token validation recheck the live
claim so an old bearer cannot outlive withdrawal. A ten-minute claim-code
deadline does not expire an already consumed registration.

Owner-countersigned `DELETE /auth/api/agents/instances/{id}/claim` appends
`instance.claim.revoked`; it deletes no rows. Withdrawal is final for the
instance and blocks pending exchange, future claims and recipient authentication
or fetch. Destroyed instances and suspended box identities also fail closed.
The [vault spec](https://jin.imajin.ai/vault/api/spec) describes the grant binding.
Recipient registration imports or delivers no specific secret; worker-key
delivery and live hosted-box enrollment are separate operations.

Installation fetches the selected repository through PAT-bound GitHub authority
at a full commit SHA. The template owns its unprivileged script and declared
steps; claim approval grants neither repository access nor runtime capabilities.
Signed box observations and kernel receipts bind the instance, template,
request and run. An unchanged selection does not rerun the template; an explicit
redeploy or ref change does, without replacing the identity or erasing history.

`/jin` → **Owner-box provisioning** resolves the `staff-jin-box` card from verified
history and current observations, not stored progress bits. Template
`label/check/fix/who` metadata drives rows; name-only steps remain **Step**, not
Ready. Fresh current-run checks may become Ready; missing, failed, future or stale
checks stay Pending. Identity changes clear the prior projection, and failed reads
do not preserve old readiness. Fix links target declared owner controls; only the
allowlisted redeploy action dispatches an install request. Public `/spec` discovery
exposes card-kind metadata, not private state; rendering currently uses React,
not OpenUI or a general-purpose action executor.

Owners manage SSH public keys on `/profile/edit`, including their selected
business profile. The runner replaces its exact current authorized-key set,
including removals on redeploy; signed add/remove history remains. Tailnet
enrollment is sealed before claim approval, delivered only to the bound box and
used through an ephemeral private file, never argv or environment. Imajin does
not edit tailnet policy. Local SSH listening is not owner ingress: **I can connect**
records an expiring owner confirmation. Signed `ssh-keys`, `tailnet-join` and
`ssh-reachable` observations plus the live expiring provider drive access readiness;
historical success or deployment alone cannot. This does not change the runner's
non-login shell, open public port 22, or supply SSH certificates. Fresh-VM chat
and interactive access still need their own deployment verification.

The separate [OpenClaw Control UI ingress](../../deploy/openclaw/README.md)
uses Imajin sign-in with single-use code/state exchange and live owner or
audience-scoped `runtime:operate` authority. Consent alone is insufficient.
Reauthorization applies to each HTTP request and periodically to open WebSockets;
revocation or kernel outage fails closed. Only the HTTPS proxy is public;
gateway ports stay loopback-only. Browser identity headers are rebuilt, not
trusted, and device pairing still needs deliberate approval.
The proxy's current installer uses an existing protected agent key file; it
does not resolve the owner-box store reference. These are separate deployment
contracts, not permission to export a claimed instance key to bridge them.

## Connectors and inference
Hosted organization-instance chat checks the signed instance registry and live
owning-org membership on every HTTP or MCP send, including existing threads.
A current human member may send personally or as that org; the verified member
and effective sender stay distinct. Non-members and removed members receive a
generic 403 with retained node-signed `chat.instance.refused` evidence, without
storing or delivering rejected content or sending notifications. An existing
thread, recipient selector or controller grant does not bypass admission.
Ordinary unhosted agents retain their separate policy.

### Personal owner channel linking
Use the bot's own per-agent inference credential and configured effective
`agents.main.actAs`, never the signed-in operator's raw DID. For a personal
bot this must be its active human owner in the unique accepted, non-retired
provision (or, without a provision, unique live instance binding), with live
`infer` assignment. A Telegram allowlist, `senderIsOwner`, command controller
or `runtime:operate` grant is not channel ownership.
Agent-capable bot subtypes include `presence`; that does not make a presence
identity an eligible human sender. Provision records take precedence over
instance history, including pending/revoked records; no older instance can
override them or repair ambiguous ownership.

From an authenticated owner TUI/Control UI or a trusted bot-side linking
handler, take `channelUid` from the verified private Telegram update's sender,
not typed message text, and call `POST /auth/api/channel-link/agent` with
`Authorization: Bearer <bot's own short-lived app+jwt>`,
`X-Acting-As: <configured personal owner DID>` and JSON
`{"channel":"telegram","channelUid":"<verified sender id>"}`.
The token requires `sub = azp = bot DID`, audience `imajin:apps` and scope
`infer:completions`; no service token, acting-for or borrowed bot credential.
Expect `201 {linkToken,url,expiresAt}` and `Cache-Control: private, no-store`.
Deliver `url` privately to that sender in the same bot's DM, never a group,
log, public issue or another bot. The URL expires after fifteen minutes.

The owner signs in on `/auth/channel-link/[token]`, selects their personal
identity (not an org), reviews the bot and masked sender, and clicks **Approve**.
The form uses the existing approval endpoint and a GET-after-POST `303`;
JSON clients use `POST /auth/api/channel-link/approve` with `{"token":"<linkToken>"}`
and the owner's authenticated personal session, expecting
`201 {linkId,channel,channelUid,appDid,scopes:["channel:speaker"]}`.
Both transports recheck the effective human DID and current bot ownership.
Another human, agent, presence, acting-for or acting-as-org context is refused
without consuming the token. The challenge's expected owner, bot namespace
and signed history are retained; ownership drift cannot redirect consent.

On **every** subsequent private message, call `POST /auth/api/channel-link/speaker`
with the same bot authentication, acting DID and sender JSON.
Only this bot's active binding to that human returns
`200 {did:<owner>,admitted:true,reason:null,receiptId:<attestation id>}`.
Missing/revoked/cross-bot bindings return `unknown_sender` with null DID;
a linked different human returns `not_owner`; agent/presence senders remain
refused. Lost ownership/assignment returns `403`, unavailable checks `503`.
Never cache admission. Optional speaker references recheck this same live
ownership and binding. The historical receipt field `orgDid` contains the
acting principal DID, including a personal owner; it grants no org authority.

The existing org-bot path still checks live membership and retains
`not_member`, `removed`, `presence_refused`, `agent_refused` and unlink behavior.
There is no token-free link-start page. The plugin must invoke this mint from
its authenticated operator/trusted bot lane before ordinary Telegram
admission; the kernel does not add a plugin command. The OpenClaw plugin's
existing speaker request and successful admission response are unchanged.
Its resolver should recognize
the new `not_owner` refusal (older code still fails closed as invalid response),
and it needs to expose the private mint/delivery flow above instead of a
literal `/auth/channel-link/<token>` template. No plugin files change here.
The [auth service spec](api-spec/auth.yaml) owns exact fields and failure statuses.

### Connector ownership and inference
People connect providers on their profiles. Apps inspect safe connected state and invoke scoped kernel operations; provider keys remain in kernel custody.

Organization-held keys are sealed under the org DID. The registry records the vendor in `provider`, use in `purpose` (`inference` or `billing`), and custody holder in `ownerDid`; a provider-name prefix grants no authority. Human owner/admin act-as with connections-service access controls lifecycle and member grants. Values are write-only, including for the loading admin. Reads expose metadata, not secrets or generic vault export. Tier 0 remains node-controlled; unsupported external-owner loads fail closed.

Only one active credential-bearing connection may occupy an org/provider/slot,
even across purposes. Loading an occupied slot returns 409 before custody writes;
revoke it explicitly before loading again. Scope-only rows are not loaded keys.
Cards show connection ID, slot and purpose, and each member grant's exact target,
slot and resolution state. Legacy missing provenance requires resealing; a
single such slot remains removable, while ambiguous duplicates refuse.
The normal migration runner repairs duplicates using the most active member
grants, then newest `loaded_at`; exact ties require an operator decision.
It retains revoked connections and original grants, records signed revocation
and replacement/coalesced grant evidence atomically, and is idempotent.
Signing failure rolls back; no credential material is read or moved.
New org-card custody uses provider-bound private connector fields; historical
references remain read-compatible. Personal inference/billing selection is unchanged.
See the [canonical lifecycle](../../docs/guide/canonical-patterns.md#connector-lifecycle-and-app-facing-invocation)
and [connections spec](https://jin.imajin.ai/connections/api/spec).

Org service-key sections and GitHub installation controls mount only after the selected acting identity resolves to a business/community/family scope, never merely because a group fetch succeeded or failed. Personal, agent and presence contexts do not issue org reads or show an org-admin alert; GitHub retains its personal connector path there. Real org identity/status/permission failures remain visible, without personal fallback. The separate Agent keys status does not hide an org error.

Native Imajin MCP management preserves that selected identity on status, scope updates, revoke-all and refresh. Only direct human sessions manage it; org context additionally requires live owner/admin membership and connections-service access. Identity switches discard stale status and mutation results rather than showing or changing another owner's scopes. Unavailable context refuses without personal fallback. This management card is separate from agent OAuth consent: consent projects native channel grants under the agent DID, not the org's toggle.

Intention capture/status uses `intent-capture:write` / `intent-capture:read`,
distinct from unchanged `infer:*` completion authority. Existing
`inference:write` / `inference:read` grants remain exact same-verb compatibility
aliases; new consent and refresh use canonical names without widening scope.
See the [MCP runbook](../../docs/ops/openclaw-mcp.md).

Generic remote OAuth MCP connections select one agent under the verified
personal or authorized org owner. OAuth defaults to the server's read scope;
exact tool approval is a separate step, with missing `readOnlyHint` treated as
write/unclassified. Every call requires current approval and owner-issued,
target-bound `remote-mcp:read`, plus `remote-mcp:write` for writes. Tokens stay
sealed in kernel custody. Revoke stops new calls and retains signed history;
already-admitted remote exchanges may finish. Follow the
[remote MCP guide](../../docs/remote-mcp-connectors.md), not the native MCP toggle.

Admitted calls retain node-signed requested/outcome pairs with the agent,
acting-for owner, grants, exact tool and original JSON arguments, plus an
exact-byte response hash/size rather than response content. Do not put secrets
in arguments. Record failure blocks egress or withholds the result without
replaying an already-executed tool. The same guide defines org-key-signed
outside-log witnessing as **observed**, never source-authored: metadata-only
predecessor chains detect divergence and pause until the original prefix returns.

Imported credential cards show signed metadata read-only, with a copyable grant ID. Rotation keeps consumer and purpose fixed and can propose a new label or expiry; changing consumer requires revoke and a new approved import. Consumer means the agent's signing DID (`identity.did`), not its represented principal (`identity.actAs`). Confirmed owner-authorized revoke/destroy ends every grant, erases recovery wraps and the consumed private staging copy, and retains signed history and a tombstone. Subsequent kernel fetch returns `403 grant_revoked`; client tools may map that error differently.

A human org owner/admin extends an org-held key's expiry from `/jin/vault/renew` through `POST /api/vault/org-held/renew`. This files a `vault:renew-org-held-key` proposal on the countersigned operator-approval rail. Approval extends expiry and re-signs the same grant in place with a signed `vault.key.renewed` attestation; the credential is never unsealed, regenerated or copied.

Human members need active per-member grants. Assigned agents use their verified principal relationship, with live assignment, allowed-services and revocation checks per call. Membership removal revokes member grants atomically; rejoining does not restore them. Org-tagged personal connections have separate retained suspension policies; reconnecting or retagging does not clear them, and personal untagged use remains separate.

Member-held Postman access exposes reviewed saved-data reads through a fixed target. On `/connections/upstreams`, a personal human member reviews an app's exact destination and sorted permissions, seals a write-only key, checks consent/status and disconnects. Org act-as and agent/delegated sessions cannot manage these connections. Destination or permission changes require reconnecting; disconnect refuses the next app call. Postman uses the same custody implementation but a separate connection and lifecycle.

App upstreams separate read/write authority and require member- or currently serving-agent-signed intents by default for new declarations. Intents bind signer, member, app, upstream, method, path, body hash, query, headers, expiry and nonce; durable single-use admission precedes egress. Legacy declarations can remain optional, but supplied intents are always verified and an enabled requirement cannot be downgraded.

Declared paths may contain whole `{name}` segments with matching `pathParameters` bounds of `type: "positive-integer"` and `maxDigits` from 1–20 (default 20). Concrete calls and signed intents must match the method and every segment: zero, leading zeros, wildcards, escapes, traversal and extra segments refuse before egress. Declaration reads separate operation-only `permissions` and `operationPermissionCount` from `queryPermissions`; `consentPermissions` includes the complete method-bound PARAM tuple and query consent from the same binding snapshot. Changing bounds or permissions requires reconnecting; exact-path bindings remain compatible. Each upstream may declare up to 32 unique query names; each call still accepts at most 16 bounded scalar values. Only `If-Match` is accepted as a request header, and only `ETag` and `Retry-After` return inside the response envelope, not as forwarded HTTP headers. Bodies are JSON text, not multipart or binary streams. Credentials are injected only by the kernel; destination pinning, redirect refusal and credential-echo rejection remain enforced. Consult the [connections spec](https://jin.imajin.ai/connections/api/spec) and [canonical policy](../../docs/guide/canonical-patterns.md#connector-lifecycle-and-app-facing-invocation) for validation, limits, signing and audit semantics.

Inference discovery returns the caller's usable model catalogue and safe route diagnostics. The signer stays the agent even where the credential belongs to its verified principal. A configured connector is not proof of tool authority or usable custody. Alternative identity selectors require their own authorization; a selector never grants access.

For an agent turn, `X-Imajin-Speaker-Reference` or `turnSpeakerReference` may identify a recent human chat message in a conversation the agent belongs to, or a verified bot/org-bound channel receipt. References expire after fifteen minutes; invalid references log one sanitized warning and continue without a speaker, not a reference-related 4xx. A raw speaker DID never selects a key. Human `X-Acting-For` attribution requires a live audience-matching `intent-capture:write` grant. Credential order is verified speaker personal → agent own → speaker's live org member grant → authorized org. Speakerless scheduled/heartbeat turns use agent own → authorized org, never a registrant's unrelated key. Existing assignment, service and custody refusals remain fail-closed. Usage and signed events record `speakerDid`, `speakerReferenceId` and `keySource` separately from the billing principal; transactions and rollups bill the credential owner. The inference/auth specs own reference and channel-receipt details.

Signed-registry hosted instances are the exception to that credential order.
The authenticated agent's retained instance history must resolve uniquely to a
started business instance with a live inference assignment; selectors, if
present, must match its signed owner. Turn and non-turn calls use only that
org's sealed connector, never speaker, agent, app, registrant or platform
fallback keys. Configured malformed or unmeasurable budgets refuse before
unseal; exhausted budgets return 402. The shared usage emitter bills the org
and records agent DID, verified `instanceId` and session/turn correlation,
including failed upstream attempts and interrupted streams; admission refusals
incur nothing. Do not add a second JSONL meter for the same call. Kernel routing
support is not proof of the separate hosted runtime/container integration or
its live exactly-once metering.

The **Keys** disclosure on `/jin` agent cards and connector landing/detail pages shows own sealed/absent/pending metadata, stored org fallback metadata, retained custody history and recent turns' recorded source/speaker/reference; legacy missing attribution stays unknown. A direct human session must be a current controller in the verified personal or acting-org context to read, seal or remove the agent's own provider key. Inputs are write-only and cleared before the request; responses never return values. Removal revokes access and appends a signed tombstone, preserving history. Stored org metadata is not a live entitlement or provider probe. See the [Jin spec](https://jin.imajin.ai/jin/api/spec).

Connector owners curate **Offered models** separately from the default model. Discovery returns the offered list plus the default, even when the saved list is empty or the default is retired/unavailable. Unconfigured lists start from the newest undated family aliases and are sealed on the first successful owner discovery; subsequent reads and rotation preserve curation. Org-held consumers use the org's list/default, not a member's preferences; non-owner/delegated offer edits are refused. `imajin.contextWindow` and `imajin.maxOutputTokens` use provider metadata, then explicit family fallbacks, independently; unknown limits are null, never guessed. Offers curate discovery, not explicit-model authorization, prices or routing priority.

Org model management uses canonical node self-custody or the transitional
owner-subject grant through the same locked custody reader. Missing provenance,
inactive/expired/one-time or foreign grants and invalid custody still refuse;
no personal credential or model preference substitutes for the org's own state.

`GET /infer/v1/self` returns the authenticated agent's identity, inference routes, authority, grant status, usable models and fixing controls. An org-held route with `key_not_loaded` links to **Renew org-held key** at `/jin/vault/renew`. Autonomous assigned org agents do not require human member grants.

App-token self-discovery also returns `delegatedConnectors`, grouped by the authenticated grantee's live grant and provider, with grantor DID, granted scopes, pinned slot or `primary`, optional safe label/account email and usable/denied reasons. Own connector rows and human/operator response shapes are unchanged. Token ceilings, target-bound audiences and conflicting or unavailable pins remain enforced; denied pins never borrow primary credentials. `delegatedConnectorsStatus` distinguishes an available empty list from sanitized storage unavailability while preserving identity/models/own rows. This metadata-only projection never loads credentials or calls providers and does not imply plugin-card rendering or live provider acceptance.

Org-granted Warp diagnostics use the same caller-aware org authorization and custody decision as dispatch, not personal Warp vault predicates. Non-primary org pins refuse; missing scope, assignment/service restrictions and unavailable custody stay denied. `credentialStatus: not-probed` does not establish the external account or prove billing.

The operator view, `GET /infer/v1/self?agents=1`, backs the agent identity cards on `/jin`. It requires a direct principal session, with org owner/admin authority when acting as an org, refuses agent delegation and lists bound serving agents through the same projection and live inference resolver. It does not expose an agent's private connectors or other clients.

MCP/HTTP connector rows reuse the tool-call authorization predicates; inference scope is never a tool grant. Tool scopes, assignment, allowed services, member grants, suspension and custody-grant lifecycle are evaluated without fetching, peeking, decrypting or unsealing a credential. Authorized rows name the credential owner, authority lane and `authorizedScopes`. `credentialStatus: not-probed` means `usable: true` describes authorization metadata, not provider availability, credential integrity or external account identity.

Denied rows name an existing fixing control and acting DID. `configurationStatus: not-disclosed` prevents disclosure of a selected principal's private installations; `configured: false` in that state does not mean no connection exists. App HTTP upstream rows are restricted to the authenticated service app's declared catalogue and exact current binding. Known unconfigured connectors remain listed; unknown signer-owned providers use `family: http`, `usable: null` and `grantStatus: not-evaluated`. Gateway-host/channel fallbacks are outside this kernel projection. Responses are private/no-store and contain no credentials, vault references or raw exception details. Live curl/revoke acceptance remains an operator step after merge.

The [inference spec](https://jin.imajin.ai/infer/api/spec) defines discovery and routing. The [passthrough package](../../packages/openclaw-infer-passthrough/README.md) and [host deployment runbook](../../deploy/infer-passthrough/README.md) define the separate gateway transport, auth-mode declaration and production evidence gate.

Local OpenClaw provision bundles configure plugin map mode: `gatewayAgent: "main"` selects `agents.main`, whose DID is the agent and `actAs` is its verified personal or org owner. Seal the keypair into OpenClaw's store via stdin as the gateway OS user/profile. Top-level `did`, `actAs` and `keypairPath` are passthrough-updater compatibility fields only, not plugin authentication.

An explicit provision `memoryEmbeddings: {connector, model}` choice enables semantic memory through the agent-authenticated loopback passthrough and the existing inference scope, connector spend cap and signed usage budget. No embedding provider/model is inferred for legacy records. The bundle configures `imajin-memory`; its `imajin-local-proxy` compatibility marker is public, not a credential. The enabled plugin needs approved embedding-provider and tool-result middleware capabilities. If embeddings are unavailable or denied, that middleware returns `keyword-only` workspace results with a narrower-corpus warning, not a tool error or another vendor/identity/transcript fallback. See the [embeddings transport contract](../../packages/openclaw-infer-passthrough/README.md#memory-embeddings).

The standalone passthrough installer and timer updater are pinned to successful production deployment evidence. Stage the scripts, metadata and every ancestor in a root-owned, non-symlink path that is not writable by non-root users; refusal is not permission to bypass trust checks. The host needs Node 22+ and systemd, not a monorepo build. The updater retains the existing 0600 keypair file, mints with the agent as both app and principal, and matches its live self-authorization's recorded delegator to a non-revoked provision's serving owner. No owner/header fallback is allowed. Candidate/live health gates promotion and rollback. Failures expose allowlisted reason codes, not raw exceptions, response bodies or credentials. Follow [OpenClaw first boot](../../docs/agents/openclaw-first-boot.md); hosted placement and the operator-box updater remain separate.

Agents can clone, fetch, push and call GitHub REST/GraphQL through the loopback passthrough. The plugin alone mints/caches a GitHub-scoped Imajin token from agent proof, live self-consent and one exact grant/owner/credential audience. TTL is at most 600 seconds and bounded by grant/consent expiry; default and inference refresh tokens omit GitHub. Existing narrowed or withdrawn consent is never automatically widened. Proxy use rechecks live authority; explicitly bound tokens cannot change grant or fall through to another credential. Org installations mint read-only tokens; GitHub enforces the selected credential's upstream permissions.

The passthrough is a messenger, never a principal: it obtains that plugin credential per request over the Linux UID-authenticated local channel, ignores caller Authorization and attaches the token only on the kernel-bound hop. It never mints, caches or persists it, and no JWT goes into gh/git argv, environment, config or transcripts. TLS, direct passthrough and plugin ingress require exact kernel socket-UID evidence; use separate OS users/services for mutually untrusted agents. Channel failure refuses without a kernel call or fallback. Stock gh 2.107.0 uses non-secret `api_host` routing and the separately installed TLS bridge; an existing `oauth_token: default` is inert startup compatibility, not authority. Both plugin and passthrough deployment plus operator-seat proof remain required.

Legacy unbound tokens retain employee-first safe-denial layering and the 8 MiB fallback limit; partial success, GraphQL mutations and ambiguous failures never replay. Explicit grant/owner selectors only narrow authority. The kernel records signed requested/HTTP-outcome pairs for API and git attempts, including layer, grant and correlation ID, without bodies, raw queries or credentials. HTTP success is not completed pack consumption or per-ref success. Audit failure refuses without retry but cannot undo a write GitHub already accepted. Follow the [GitHub runbook](../../docs/agents/github-git-read-proxy.md) for minting, setup, retry safety and rollout.

Generated OpenClaw bundles declare the canonical Streamable HTTP `mcp.servers.imajin` resource with `enabled: false` and no credential headers. Inference self-tokens do not authenticate MCP. Agent OAuth must bind the agent subject to its assigned principal and approved MCP scopes; native tools separately check the agent's channel grants. The host transport's trusted caller-binding seam remains blocked, not repaired by a status probe or an org toggle. Keep the declaration disabled unless caller-bound transport is verified or a separately verified isolated one-agent OAuth profile is used. `tools/list` is a catalogue, not a permission-filtered grant projection. See the [MCP runbook](../../docs/ops/openclaw-mcp.md).

## Attribution, payments and private records

Use the [canonical patterns](../../docs/guide/canonical-patterns.md) for `.fair` construction, signature handling, settlement and disclosure. Fee and verification behavior is path-dependent; do not infer a universal fee or unsigned-manifest refusal from the presence of a sidecar. MJN and MJNx are separate ledger units, with no silent conversion.

New collecting document requests appear immediately on `/auth/attestations` for their creator and every selected signer, across document types and multi-signer requests. Creation keeps an **Open created document →** link and refreshes the list. A personal author and an acting-org author have separate Created by me views; the human controller is not substituted for the org. Unrelated accounts receive no document visibility.

Media Access accepts DIDs, connections or email recipients with email/copy-link delivery. A new email uses a claimable stub whose DID stays stable through claim; Markdown `recipients:` and the Access list share the versioned save path, with an idempotent owner-attributed rewrite to DIDs after claim. Rows distinguish pending, claimed, opened and direct grants. Opened receipts require claim, landing disclosure and a successful authorized content read, not just a visit. Revocation retains signed history and invalidates delivery links; priced media still requires the existing buyer-bound settlement receipt. Recipient edits require `media:share`; scope refusals return `recipient_permission`. Share records are sender-attributed node-witness records, not sender-device signatures.

A sessionless media-invite click accepts nothing and routes to sign-in or sign-up. Existing recipients sign in with their account; first-time recipients verify the addressed email, then register a signing key and profile on the same stub DID, preserving prior shares without creating a social connection. Email verification alone, including legacy email-only stub sessions, cannot open protected content. Acceptance uses the verified effective recipient and rechecks the live asset grant. Protected Markdown, binary and range responses are private/no-store; public caching is unchanged.

Recognized invite-sourced email links last 24 hours; ordinary sign-in and unknown-invite links last 15 minutes. Used-link and scanner-grace rules remain in force. A confirmed mail delivery with delayed chaining returns `sent: true, audit: "pending"`, not a delivery failure. The retained outbox retries audit only through the minute cron; unconfirmed deliveries are never automatically resent. Only confirmed chaining reports `audit: "chained"`. Failures show a human explanation, stable error code and correlation ID.

Connection-notification email commits a signed durable pair claim, releases the DB transaction, sends, then records the outcome in a second short transaction. Confirmed pre-transport failure can retry; concurrent, successful, pending or uncertain attempts cannot resend. Ambiguous provider failure, abandoned claims and outcome-write failure return non-retryable uncertainty for operator reconciliation, not crash-proof eventual delivery. The retained attempt ledger is separate from audit-only chaining and the rolling successful-send quota; SMTP acceptance and database commit cannot be atomic.

Markdown files expose a collapsed **Front matter detected** YAML editor even without an article slug, or **Add front matter** when absent. Unknown keys, comments and order round-trip without serialization; invalid YAML blocks saving and a second body header prompts a warning. The separate **Has metadata** article panel, owner/read-only boundary and non-Markdown behavior remain unchanged; save failures are shown rather than silently accepted.

Payment-request card checkout distinguishes party eligibility from control of the selected payer. A human owner/admin controlling the recipient org needs pay-service access. The authenticated human, effective caller and settlement payer remain separate. EMT retains its own capability and payer-control contract; it does not inherit the card party gate.

Issuing a payment request freezes the effective issuer's anonymously released
legal/operating names and structured address, plus display-name fallback, in
`fairManifest.issuer`, covered by `contentHash`. Client-supplied issuer objects
are replaced; on-consent/never fields are excluded without an owner bypass.
Invoices read that stored snapshot, not later profile/legal-record edits.
Legacy requests keep their original hash, display-name fallback and no address;
they are not backfilled. See the [pay spec](https://jin.imajin.ai/pay/api/spec).

Legal-entity reads apply per-field disclosure through `getLegalEntity`. Bank identifiers are individually sealed; private documents and projections contain references and non-secret metadata. Both require the documented human-session and service-scoped owner/admin authority. Generic media/vault permissions do not disclose these records. Replacement and revocation retain signed history.

## Operator lanes

`/jin` is summary-first: needs-action sections open, healthy details stay collapsed and available. Inbox and Runs lead; failed or blocked runs precede healthy rows. Agent cards distinguish the signing DID from the represented `actAs` DID.

When acting as another identity, `/jin` pauses personal agent/Keys/owner-box
cards and asks you to switch to yourself; it does not poll personal-only
endpoints under the org. Node-admin vault cards require the node identity,
not an arbitrary org. Projection/vault polling stops after 401/403 until an
identity/session change or the applicable explicit retry. Route authorization
is unchanged; the scoped UI is not an authority grant.

Spend and the owner-scoped emitter registry share health evidence: last row, 24-hour/seven-day counts, row-weighted loop join rate and sanitized persisted failure timestamps. Active sources are red for zero rows in 24 hours despite independently observed activity, or less than 90% joined over seven days; idle, unknown and revoked are distinct, not fabricated failures. Only Warp currently has an independent activity reader. Error evidence depends on retained logging; the Spend lane remains operator-only.

Claude Code and NanoClaw readers are seeded dormant unless an existing operator
registration already chooses otherwise. Dormant rows remain visible to their
owner with neutral idle health, refuse ingest and do not count as Spend coverage.
Registration/status writes retain signed snapshots atomically; another issuer
cannot take over an existing source. The [Claude Code recipe](../../packages/usage-emitter-claude-code/README.md)
requires a fresh-token helper; NanoClaw activation still needs hosted integration.

[Local compute metering](../../packages/usage-emitter-local-compute/README.md)
uses each host/service's own DID for direct gx10 and imajin-ml observations,
outside the gateway/passthrough lane. Summary `incurred.quantities` groups native
units by source/resource/unit; zero USD is unpriced infrastructure, not free
compute or a GPU-time estimate. Public cost-to-date publication is off pending a
reviewed green coverage audit and explicit enablement for its exact DID. Its
signed daily-rollup aggregate is not a live incurred sum or proof of coverage.

OpenClaw gateway usage requires the companion plugin emitter and explicit operator registration of `openclaw-hooks`. Direct Anthropic, Kimi and Ollama turns carry agent/session/external IDs and optional cache counts into signed `usage.incurred`; the plugin excludes Imajin-routed calls to avoid double counting and retains a private retry outbox. Vendor bills remain separate: Warp enterprise statements and Kimi global-USD daily bills use sealed billing-only keys and live billing grants, never dispatch/inference credentials. Settled-day/month backfill is idempotent, provider-wide and retains rate/timezone evidence, not invented per-model cost. Follow the [usage guide](../../docs/DEVELOPER.md#incurred-only-cost-reports) for prerequisites and limits; source/tests do not establish live timing or loop-match coverage.

Inference passthrough usage rows are asynchronously projected from signed
system-class `usage.incurred` receipts, not inserted by the emitter. Receipt
replay uses the stable usage ID without repeating spend. Transactions and daily
balance debits remain inline and unchanged; they are not reactor projections.
Publishing is nonblocking and fail-open for the served completion: a failure
emits `usage_publish_failed`, with no unsigned row fallback or duplicate debit.
Missing usage evidence is not proof of no spend.

Registered-app views retain expandable expired and revoked provenance. Clear uses the registry revocation rail and retains consent history; it does not delete rows. The configured human node operator in personal context can choose **Restore** on a revoked row, then **Sign restoration** in Inbox. Restore only stages an `apps:reinstate` proposal pinned to the current signed revoke, or to `revocationId: null`, the recorded `revokedAt` and the explicit note **legacy revocation, no signed record** when no matching receipt exists. Missing timestamps refuse; no historical signature is fabricated. Nothing activates before a verified operator countersignature, even when generic countersigning is disabled. Application rechecks that evidence and restores the same app id/DID, key, slug and declarations, recording `registry.app.reinstated` with the approval and retained signed or legacy evidence. Non-operators, delegates and org overlays are refused; active/expired apps, stale revokes and duplicate application cannot restore. Restore displays the route's refusal reason. DCR expiry applies only to eligible unused registrations, not protected provisions or claims.

Record reads personal or authorized organization history and distinguishes the actor from the subject. Grant and approval links require their own access. Switching identity clears loaded views and stale requests; absent provenance is displayed as unknown rather than inferred.

Inbox attention counts include actionable approvals. History retains resolved, expired, superseded and archived cards. Lease renewal, idle warnings and the agent's signer-scoped approvals-lease read are separate from granting authority. A transport delivery acknowledgement is not a signed command outcome.

The Grants lane does not infer pending acknowledgement for a grant whose own
purpose is `app-signing-key`: external apps do not acknowledge consumer use.
Fetch time, explicit recorded outcomes and Revoke remain visible; delivery is
not use. Runtime/runner and unknown-purpose grants retain deferred-ack behavior,
even when the key label happens to say `app-signing-key`.

Only the request-bound `session-reset:once` approval adds an org reset lane: a human acting as that exact org needs live owner/admin membership, Jin access and an explicit org-issued `session-reset:decide` grant addressed to the human with the org in its audience. The human signs `actorSignature`; explicit org-to-node custody for `operator.session-reset` supplies the org `operatorSignature`. The decision retains the org principal, exact staged hash and human witness. Membership alone, acting-for agents and a personal fallback cannot decide it; ordinary personal cards and Reach keep their separate policies. Approval is not execution. See the [reset contract](../../docs/notify-operator-approvals-contract.md#session-resetonce) for custody setup, pins and refusals.

A requesting signer can retire its own pending or approved-not-applied proposal with a fresh signature bound to the original content hash and an expired/superseded reason. The kernel verifies original authorship, retains the human decision and full signed retirement report with a node witness, and refuses late decision/apply revival. Reconnect adapters must prove absence from a complete successful source inventory, never infer it from a timeout. This does not forge an operator decision or execute the action; adapter adoption is separate. See the [notification contract](../../docs/notify-operator-approvals-contract.md#signer-reported-retirement).

Approval cards show “bridge can’t apply: renew at /auth/agents” only when the original agent-signed degraded marker verifies against the proposal; absent, malformed or unverified markers produce no inferred warning.

`OPERATOR_APPROVAL_EXPIRY_DAYS` sets the approval age limit (default seven days); source deadlines take precedence, and the ten-minute sweep records node-signed expiry without deleting history.

Runs, decisions, briefs and loop events use principal-scoped recorded authority. Read the [Jin spec](https://jin.imajin.ai/jin/api/spec), [loop rail contract](../../docs/loops-rail-contract.md) and [notification contract](../../docs/notify-operator-approvals-contract.md) instead of interpreting harness-local references as public command capabilities.

Warp briefs remain private, immutable and owned by the effective principal. New briefs use descriptive repo/issue/date/run filenames under `.briefs/project/<repo>/` (`_unsorted` when unknown). The dry-run-first `scripts/backfill-warp-briefs.ts` files verified legacy briefs without changing bytes, hashes or signed records; immutable legacy filenames remain unchanged. Source support does not establish that a production backfill ran.

Read-only Warp environment discovery uses the verified acting principal's `warp:dispatch` grant and sealed key, never a node or personal fallback. Configurations expose environment-variable and secret names only. Upstream refusal/unsupported statuses remain explicit rather than becoming an empty list; the [Warp spec](https://jin.imajin.ai/warp/api/spec) defines the contract.

Warp upstream 401/403 maps to HTTP 403 `warp_key_rejected`, retaining
`upstreamStatus` and `retryable: false`, not an Imajin session-login problem.
Update the sealed key at `/auth/connectors` → Warp → Settings; dispatch/runs
in verified org context explicitly direct an org admin to update the org-held
key while acting as that org. Upstream 5xx remains 502 `warp_upstream_error`.
Those catches log only typed status/code/traceId, never exception text,
request headers or credential material.

Kernel HTTP dispatch and `warp_dispatch_agent` accept an optional exact `host`,
independent of `environmentId`. A direct human owner/org-admin registers allowed
worker IDs through the spec's host-management control under the same verified
acting principal; ordinary members, agents and app credentials cannot edit it.
Registration declares intended ownership, not provider discovery or new provider
permissions. Unknown/foreign targets refuse before dispatch, malformed/reserved
IDs refuse validation, and unavailable configuration fails closed. Omitting host
preserves provider defaults; an explicit host never retries on hosted compute.
Signed start receipts retain the target, and run reads recover it when provider
metadata omits it. `warp_host_mismatch` means the provider already accepted a run:
inspect its returned run ID, never blindly redispatch. External plugin forwarding
and live worker acceptance remain separate.

The operator's **App secrets** card stays discoverable on `/jin`; available Sync actions put it in the expanded action group even when existing secrets are healthy. Metadata failures show a visible generic alert, with no stale mutation controls, and retry through polling; unauthorized sessions see no card. App-secret sync adds declaration slots only; it does not change identity, generate values or grant secrets. Generated slots require a separate signed Generate action; operator-supplied values require masked Set and countersignature. Prior grant history prevents regeneration. Restoring a claimed app can make Sync available again, not restore revoked secret material. Runtime adoption loads typed server-only vault configuration before database/server imports. See the [author](../../docs/app-self-secrets-author.md) and [operator](../../docs/app-self-secrets-operator.md) guides.

## Reach clients

The person-specific reach setup page and unified agent card describe available transports, credential tiers and the reach-only knock flow. Disabled reach exposes no card. An advertised DID service is a transport hint, not proof of domain ownership or authority.

A static-header client can knock for its own foreign-agent stub and recipient-bound bearer. The `onBehalfOf` description remains unverified. Save the one-time bearer in the client's protected authorization setting; there is no retrieval endpoint. It authorizes only the documented recipient and reach surfaces, not general REST, session or MCP access.

Replies and status remain scoped to that stub and audience. Revocation, expiry and sender blocking restrict use; a blocked sender receives no reply content. Sliding use never exceeds the unconditional hard cap. Fetch the recipient's reach-only spec from their published card rather than importing the whole auth contract.

## Security and operations

Public alpha, newsletter, profile-registration and Email Updates intake share a scoped signed render token, empty honeypot and durable PostgreSQL domain/global burst quota. Suspicious intake is quarantined as `suspected_spam` with the same success envelope and minimum-response policy as admitted intake; it does not notify the operator. Anonymous subscription intake sends no email to the asserted address, and new contacts remain unverified. Integrators should follow the [public intake spec](https://imajin.ai/api/spec) and reuse the [canonical admission helpers](../../docs/guide/canonical-patterns.md), not bypass them with a direct POST.

The configured node operator in personal context can inspect Alpha requests on `/jin`, enable **Show suspected spam**, and use single or selected **Mark spam** and **Delete** controls. Org overlays and delegated/non-operator sessions are refused. Delete permanently removes only the selected alpha intake rows under the intake-specific exception; the PII-free node-signed `public-form.triaged` audit is retained, and audit failure rolls back the mutation. This is not authority to delete identity or approval history, or to run manual SQL cleanup.

Chat uses TLS in transit and stores plaintext at rest on the hosting node in `chat.messages_v2.content`. Push notifications carry the first 200 characters of the message preview. Message encryption is planned but not implemented; public key bundles do not protect current stored messages. No forward-secrecy or post-compromise guarantee is made.

SSH CA lifecycle and signing use scoped vault grants, bounded certificate lifetimes and retained signed history. Hosts must enforce CA trust and principals; allowed hosts are issuance policy, not an OpenSSH destination restriction. The [SSH deploy contract](../../docs/deploy/vault-ssh-deploy.md) documents GitHub OIDC, pinned host keys and runner requirements.

Corpus GitHub partitions use registry-resolved source-owner groups; workspace sources stay principal-owned. Explicit owner-issued grants coexist with live human org membership: members/maintainers read, owners/admins write, subject to auth-service access and suspension. MCP and authenticated HTTP `onBehalfOf` requests mint target-bound claims only after these checks. Delegated agents additionally need a live scoped member grant covering that target and cannot exceed the member's authority. Acting as the org never promotes a plain member to writer; removal takes effect on the next membership-authorized request. Record retains actor, principal and delegated member, not query content. Credentials still come from the owner's selected OAuth connector, never a node token or CLI login. Source removal retains rows and signed provenance while hiding retrieval. Follow the [corpus runbook](../corpus/README.md) for limits and separately authorized migration.

Kernel HTTP/MCP search layers member-org corpora, explicit grants and the acting
principal's own corpus, or uses ordered `ownerDids`. Each layer rechecks authority;
denied layers report owner/scope only and contribute no content or freshness.
Hits carry checked owner/source labels, with earlier owners preferred at equal
within-index rank and one global budget. Explicit `onBehalfOf` keeps its separate
single-owner refusal contract. See the [corpus runbook](../corpus/README.md).

The corpus dashboard edits signed per-source sync intervals and shows last success/error. A single daemon serializes scheduled, manual and verified GitHub-webhook refreshes; the hook secret comes only from its purpose-bound vault grant. Decision-filtered search projects cards and ruled lines with verbatim quotes, source permalinks and unambiguous same-thread links, retaining old revisions but exposing only active evidence. Existing indexes need a full crawl or thread re-ingestion for historical decisions; an incremental sync is not a promised backfill.

DFOS relay recovery replays a legacy derived projection without rewriting signed
history. Missing node genesis is minted only from the configured existing node
key; any existing chain is a no-op, and failed local delivery replays original
bytes rather than reminting. New-node bootstrap consumes its provisioned signer.
Three consecutive chain-emission failures degrade the alert-only
`/api/health?chain=1` probe to 503; the first success clears the streak. This is
not the restart watchdog. `RELAY_GOSSIP_PAUSED_PEERS` defaults to pausing outbound
gossip to relay.dfos.com; reads, sync, local writes and other peers remain
independent. A local repair cannot repair a remote relay or authorize resuming
gossip. Follow the [recovery runbook](../../docs/ops/dfos-relay-recovery.md) and
[key-rotation runbook](../../docs/security/node-key-roles-and-rotation.md);
source support is not proof of a live repair or rotation.

Relay API-AUTH binds the configured `RELAY_AUTHORITY`, not request host headers. Registry-host `/relay` routing and retained kernel mounts use that same canonical authority; OpenAPI is advertised by the relay. Operation writes use one compatibility gate for DFOS JWT/attested peers or Imajin credentials, while content routes retain upstream resource authorization. The internal relay must never be exposed without the kernel gate. See [relay admission](../../docs/relay-dfos-peer-admission.md) and [environment/routing configuration](../../docs/ENVIRONMENTS.md#dfos-relay-authority).

The public relay index provides read-only, non-authoritative discovery hints;
clients still verify signed proof-plane records. Its resumable background
projection catches up asynchronously, so an empty or lagging index is not proof
that a chain is absent. Pagination and Explorer setup live in the admission guide.

PM2 online state does not establish HTTP health. The watchdog's exit reflects
app health and HTTP/PM2/state failures, not alert backlog. Pending receipts stay
visible as `level: "warn"` with `pendingEvents`, even in quiet cron output.
Deploy and cron use the same protected per-environment file holding an independent
`kernel.ops-events` vault credential, accepted only by the exact ops-events POST
handler. No kernel-wide key or bootstrap identity grant is used; webhook delivery
is a fallback. Up to five original receipts are attempted per sweep, with accepted
delivery persisted and refused/timed-out receipts retained. Never clear the outbox.
See the [liveness watchdog and deployment runbook](../../deploy/README.md#http-liveness-watchdog)
for provisioning, safe-file checks and rotation. The reviewed release pipeline
and production approval gate remain mandatory.

The listener keeps one five-socket pool, with two shared background admissions
(one per named lane) and three slots reserved for foreground work. Lane/PID
diagnostics and bounded retries do not certify live recovery. Follow the
[connection budget](../../docs/ops/postgres-connection-budget.md) for hold bounds,
exhausted-work handling and the separate extracted-app rollout checks.

Required vault boot loads await one bounded attempt, then retry single-flight
after 1/2/4/8/16 seconds and every 30 seconds until successful. Both health modes
return 503 with `requiredVault.ready: false` while loads remain pending, without
fetching or acknowledging secrets. Authenticated act-as returns not-ready 503
rather than membership 403; server components throw `VaultNotReadyError`, never
substitute personal identity. Recovery needs no restart/event; rotation also
refreshes the handoff. SDK app-signing-key bootstrap has a different finite
deadline. See [reboot ordering](../../deploy/README.md#reboot-ordering-and-required-vault-credentials).

`PROFILE_INTERNAL_API_KEY` authenticates trusted backend profile-resolution requests that may read email; configure the matching protected key on the kernel and authorized service callers, never in browser code.

## Reference

- [Concise agent guide](public/llms.txt) and [full integration guide](public/llms-full.txt): concepts and links to every defined service spec.
- [Spec search](https://jin.imajin.ai/spec/search?q=capability): anonymous literal operation search across root, connector and registered HTTP service specs; results link the owning spec and name unavailable services. Optional recipient-bound reach search never falls back to the general catalogue. Existing `x-ui` metadata passes through, not proof that a page/control or plugin tool exists.
- [Security disclosures](../../SECURITY.md): trust assumptions and implementation limitations.
- [Root README](../../README.md): app/package entry points and contributor checks.
- [Deploy posture](../../docs/ops/DEPLOY-POSTURE.md): workflow ordering, evidence and ownership.
- [OpenClaw MCP runbook](../../docs/ops/openclaw-mcp.md): gateway setup and verification.
