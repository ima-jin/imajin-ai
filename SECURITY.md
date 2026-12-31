# Security Policy

Imajin (the MJN Protocol and its reference services) is pre-1.0, single-operator software under
active development. Think of it as sovereign plumbing — public infrastructure for running a
community, an event, an identity, a settlement layer — not a finished, hardened product.

We keep the repository public and publish a detailed technical reference (`llms-full.txt`), which
means our attack surface is documented in the open. That's deliberate. We are not claiming to be
unhackable; we are claiming to be honest about where we are. Publishing our limitations alongside
our design makes us a less interesting target than a project that overstates its guarantees, and it
lets the people who depend on us tell us where to focus our energy and spend as we scale.

This policy explains how to report issues responsibly and what guarantees do — and do not — exist
today.

Agent GitHub access follows the credential-bound employee/org authority described below.

## Reporting a Vulnerability

**Email:** ryan@imajin.ai
Please include "SECURITY" in the subject line.

If you need to share sensitive details, request a PGP key in your first message and we will provide
one before you send specifics.

**Please do:**
- Give us a reasonable description and, where possible, a proof of concept or reproduction steps.
- Allow time to investigate and remediate before any public disclosure.

**Please do not:**
- Run automated scanners against the production hosts (`*.imajin.ai`) in a way that degrades service.
- Access, modify, or exfiltrate data that is not your own.
- Disclose the issue publicly before we have had a chance to respond.

### Response targets (best effort)

This is currently maintained by a single operator, so these are goals, not contractual SLAs:

| Stage | Target |
|-------|--------|
| Acknowledge receipt | within 3 business days |
| Initial assessment | within 10 business days |
| Fix or mitigation plan | depends on severity; critical issues prioritized immediately |

We are happy to credit reporters in release notes unless you prefer to remain anonymous.

## Scope

**In scope:**
- The kernel services and reference apps in this repository (`apps/*`, `packages/*`).
- The public endpoints under `*.imajin.ai`.
- Authentication, session handling, identity/DID signing, settlement, and `.fair` attribution logic.

**Out of scope:**
- Third-party services we depend on (Stripe, hosting providers, etc.) — report those to the vendor.
- Social engineering of the operator or community members.
- Denial of service via volumetric traffic.
- Findings that require a compromised device or physical access the attacker already controls.

## Known Limitations (read before assuming a guarantee)

We would rather be honest about maturity than overstate it. We track these openly as issues and
close them as the work lands. As of this writing:

- **Not independently audited.** No external security audit or formal verification has been
  performed. Treat cryptographic and settlement claims as "implemented and self-reviewed," not
  "third-party certified."
- **Not fully federated yet.** Imajin can run your community — or, in principle, your country — but
  it runs as a single operator's node today. Federation (multiple independent nodes) is a roadmap
  milestone; cross-node trust and DID resolution guarantees are not yet proven at scale. There are
  real gaps here, and we name them rather than paper over them.
- **Chat uses TLS in transit, with plaintext at rest on the hosting node.** Message content is
  stored in `chat.messages_v2.content`; push notifications carry the first 200 characters of the
  message preview. End-to-end encryption (MLS with mandatory hybrid post-quantum encryption) is
  planned under [#1070](https://github.com/ima-jin/imajin-ai/issues/1070), not implemented.
  There is no forward secrecy or post-compromise security guarantee yet. Do not treat chat as
  equivalent to Signal-class messaging.
  Agent-subtype sends require the effective agent's own key through existing
  instance custody or a verified client signature and recent timestamp, before
  chat writes. Invalid proofs never fall back to node signing. Human/presence
  sends retain best-effort node signatures; history is not backfilled.
  Noncustodied plugins need compatible signing support before rollout.
  The proof excludes reply/media metadata; see the [chat spec](https://jin.imajin.ai/chat/api/spec).
- **Soft DIDs are low-assurance.** Email-backed soft identities exist for low-friction onboarding.
  They are rate-limited and require email verification before a session is issued, but they are not
  a substitute for key-based (hard) DIDs for high-value actions.
  Media invites require a canonical authenticated recipient: a sessionless click
  or email-only stub session cannot accept or read protected assets. First-time
  registration claims the existing stub DID with signed key/profile proof.
  Acceptance rechecks the live grant under the verified effective recipient;
  protected asset responses use private/no-store caching.
- **Local agent keys are a one-time handoff.** Fresh Local provisioning returns
  the agent keypair only in the no-store creation response, including later
  grant/render partial failures. It is absent from stored provisions, bundles,
  steps and events, and cannot be recovered by read or idempotent replay.
  A blocking dialog requires download and saved-file acknowledgment before
  finishing, for personal and acting-org owners; Escape and outside clicks
  cannot dismiss it. Reload still loses the key. The UI keeps it only in memory,
  not browser storage, and a download click is not proof of safe file storage.
  Save the download immediately in protected mode-0600 storage. Hosted custody
  is separate. Revocation frees the handle through a reserved tombstone while
  retaining DID, key and signed history; permanent deletion is limited to
  bootstrap identities without authentication or signed history beyond genesis.
  Registration/consent history makes even an unbooted agent ineligible.
- **OpenClaw plugin and updater custody are separate.** The plugin uses an
  `agents.main` sealed-store identity selected by `gatewayAgent`; top-level
  `keypairPath` is only updater compatibility. Seal through stdin as the gateway
  OS user/profile, never argv or rendered key material. The updater still reads
  the retained 0600 file, not the store. Privileged installer scripts, metadata
  and all ancestors must be root-owned, non-symlink and non-root-nonwritable.
  Installed updater/config/units normalize to root:root 0644, directories 0755.
  Self-principal minting requires a live exact self-authorization whose delegator
  matches the retained non-revoked provision's serving owner. There is no
  owner/header fallback. Fixed allowlisted diagnostics do not expose arbitrary
  response bodies or exception/journal text. See [first boot](docs/agents/openclaw-first-boot.md).
- **Owner-box custody is a separate, one-shot lane.** Business instance creation
  seals an agent key under its owner, not in a downloadable Local bundle.
  The current human business owner signs the box-bound claim; only that box
  receives encrypted key delivery. The runner pipes the key into OpenClaw's
  local secret store and passes templates only a source-neutral SecretRef.
  That store's SQLite value is not cryptographically encrypted at rest:
  protect the state directory, disk and backups. Loss before the first store
  commit has no recovery export. Desired lifecycle, install success and a
  signed observation are different from deployment or owner ingress evidence.
  Tailnet enrollment is immutable sealed custody delivered with the claim,
  not a policy credential; Imajin never edits ACLs. Access readiness requires
  fresh local observations and expiring owner confirmation, not just a local
  SSH banner or historical receipt. Profile-key removal takes effect on
  redeploy; it does not end an already-open session. See the
  [owner-box contract](deploy/owner-box/README.md).
  Optional box recipients hold a separate locally generated signing key.
  Owner approval binds the public recipient to the verified acting business;
  consumed, unrevoked signed history gates authentication and owner-bound vault
  grants, including previously issued bearers. Claim withdrawal retains history
  and is final for the instance. Registration delivers no worker key or grant.
  The current legacy runner does not opt in; see the
  [recipient guide](apps/kernel/README.md#remote-box-vault-recipients).
- **Control UI proxy trust includes local processes.** Only HTTPS ingress may
  be public; gateway and auth proxy bind loopback. The ingress must overwrite
  attribution headers, and the auth proxy rebuilds identity from live kernel
  admission, never browser headers. Owner or scoped `runtime:operate` authority,
  active app consent and explicit device pairing remain required.
  HTTP requests reauthorize; WebSockets recheck every fifteen seconds with
  a ten-second timeout, failing closed on revocation/outage. Do not run
  untrusted local/shared-host-network workloads or bypass the proxy with a
  public gateway/Funnel. See the [Control UI runbook](deploy/openclaw/README.md).
- **Connection pins constrain selection, not grant authority.** Optional signed
  provider-to-slot pins on delegation grants can be re-pinned only by their
  verified personal/org owner through a signed atomic capability update.
  The change applies to all capabilities of that provider on the grant;
  unrelated pins/capabilities remain, and omission/null/empty updates cannot
  clear a pin. All-purpose slot metadata is not credential access. MCP connector tools
  and HTTP scope-manifest resolution enforce applicable live pins without
  primary fallback on mismatch, unavailable slots or conflict; an unpinned
  sibling cannot widen a pin. Personal and org choices belong to the verified
  acting delegator. This does not alter inference selection or the GitHub
  proxy's separate audience-PAT binding. Expiry labels are derived on reads;
  they do not change stored grants or enforcement.
  GitHub pins must agree with the single exact credential audience. Conflicting
  writes refuse without retargeting it; **Use audience slot** repairs only a
  connected same-owner pin through the signed update rail. Another credential
  requires reissuance, not a changed pin.
- **Agent connections require owner-key proof.** Connecting or disconnecting
  two controlled agent/presence identities needs a fresh five-minute single-use
  human signature bound to the acting owner, pair and action. Org brokering
  requires its current human owner with auth access, not an ordinary member,
  admin-only role or agent delegate. The node witnesses that proof; agents
  remain distinct signers and are not promoted. Disconnect retains history and
  does not guarantee revocation of an existing DM thread.
- **Discovery is not provider verification.** App-token `delegatedConnectors`
  exposes only the authenticated grantee's live authority metadata, not keys,
  tokens or vault references. Denied/conflicting/missing pins fail closed;
  target-bound audiences are not blanket authority. Optional grant-store
  failure is explicit and does not erase identity/own connector/model results.
  Offered models curate discovery, not explicit-model authorization; only
  connector owners edit the list, including authorized org owner/admin context.
- **Agent controller metadata is live authority, not acting context.** Lookup
  requires agent self without selectors or a current controller. Stored provision
  ownership (or a unique signed instance binding only without a provision),
  live employee membership, auth-enabled org owner/admin roles and audience-bound
  runtime grants determine the result; org DIDs themselves are excluded.
  Org provisions default to the authenticated human; owner/admin assignment to
  another active human is held pending and suspended, without grants, bundle
  or wake preparation until that employee accepts the current version.
  My agents lists only the session human's bindings across orgs, independently
  of acting context. Decisions are node-witnessed, not employee-device signatures.
  Decline revokes; self-revoke/removal/suspension retain agents, handles and
  history. Rebind needs fresh acceptance and restored membership cannot resume
  them. Legacy null employees are never guessed. Box SSH key selection reuses
  accepted live controller authority, including admins/employees, not org keys.
- **Notification wake hooks have separate custody.** The kernel seals the
  effective owner's bearer and grants it only to the provisioned agent.
  Bundles carry store references, not values; `openclaw imajin seal-wake --agent main`
  authenticates as the agent and seals through stdin as the gateway user/profile.
  Plugin tokens use matching SecretRefs, while core `hooks.token` is a whole
  env template. The generated wrapper resolves the exact store entry through
  OpenClaw's SDK into only the child gateway/validation environment, never argv,
  config or a temporary file; no ambient-token fallback. Matching map-mode/Gateway config
  is required before materialization, but is not proof of delivery or rollout.
  Existing unavailable custody refuses rather than silently rotating a secret.
  See [notification wakes](docs/agents/openclaw-first-boot.md#notification-wakes).
- **Staff templates and semantic memory retain custody boundaries.** Pinned
  staff source uses the verified owner's existing GitHub OAuth grant and repo
  disclosure allowlist, with no node or personal fallback. Manifest paths,
  source Git tree modes, tokens, sizes and local symlinks are validated;
  apply preserves staff-owned continuity and does not replace runtime keys.
  Memory embeddings require an explicit existing connector/model and fresh
  agent auth through the passthrough; the rendered compatibility marker is
  public, not a credential. Approved plugin middleware degrades only to
  workspace keyword search, never another vendor/identity or transcript corpus.
  See the [provisioner guide](docs/agents/envelope-provisioner.md#staff-workspaces-and-semantic-memory).
- **`.fair` manifests are machine-readable commercial instructions, not legal instruments.** They
  do not by themselves establish copyright ownership, resolve disputes, or carry tax/jurisdiction
  semantics.
- **Vault custody is not universally zero-custody.** V1 node-sealed entries and
  v2 delegation-grant entries coexist. Tier 0 self-grants remain node-controlled;
  optional Tier 1 uses an external owner agent, but an active grant still permits
  node access. Implementation is not evidence of completed production migration.
  The sealed `bank-details:v1` API is explicitly Tier 0: fields are individually
  sealed, saves create immutable replacements, and revocation retains signed
  history. Tier 1 saves fail closed; generic media/vault access cannot disclose
  the protected fields. See the [custody runbook](docs/vault-custody-migration-runbook.md).
- **SSH certificates depend on host enforcement.** The independent in-vault CA
  never exports its private key. Operation grants bind principal, forced command,
  allowed hosts and expiry; issuance is capped at 900 seconds and grant expiry.
  Grant/CA revocation stops new issuance, not certificates already accepted by a
  host. Hosts must distribute current public trust and restrict principals.
  The GitHub deploy action binds verified OIDC to repository + environment, not
  a workflow-name allowlist. Its private job key requires non-swappable tmpfs and
  ephemeral runner teardown; pinned host keys are mandatory. See the
  [deploy contract](docs/deploy/vault-ssh-deploy.md).
- **Corpus source resolution is not authority.** Registry-resolved GitHub owner
  groups admit explicit owner grants or live human membership with auth-service
  access: members/maintainers read and owners/admins write. Stub creation grants
  neither. Delegated agents need a live scoped, target-bound member grant and
  cannot exceed that member; an acting-org selector cannot promote a member.
  Membership removal/suspension applies on the next membership-authorized call,
  while independent explicit grants retain their own lifecycle. Record retains
  actor/principal/member authorization evidence, not queries or documents.
  Layered search checks each owner before transport. Denied layers disclose only
  owner/scope/status, never hits or freshness; another member's personal corpus
  is not a membership discovery candidate. Labels come from the authorized
  partition, not document metadata. Source filters and ordering confer no access.
  The source owner's granted OAuth connector
  is resolved server-side per operation; no node-wide token, CLI credential or
  personal-connector fallback exists. The private kernel-to-corpus credential
  transport must remain on a trusted network or TLS. See the
  [owner migration and credential runbook](apps/corpus/README.md).
  Background sync uses corpus's registered bootstrap DID and the source owner's
  live write/connector grants, never a human session. GitHub deliveries require
  raw-body HMAC-SHA256 verification before parsing, with a 2 MiB cap and a
  purpose-bound vault secret; missing/revoked secret grants fail closed.
  Run one daemon writer per store, not a multi-process scheduler.
- **GitHub proxy authority is credential-bound.** Agents use their own Imajin JWT
  and live scoped consent/grants through the loopback passthrough. Accepted org
  employee bindings can use that employee's explicitly granted OAuth/PAT connection,
  then the org's explicitly granted App installation when absent or safely denied.
  Personal PAT grants still bind one label, never an unrelated primary credential.
  Installation custody needs a direct human owner/admin acting as the org with
  GitHub-service access. Agent/presence/personal contexts do not mount org-only
  controls; genuine org permission/status failures remain errors.
  GitHub enforces each credential's repositories and operations, not a parallel
  proxy allowlist. A pinned `X-Imajin-Grant-Id` never falls through; `X-Acting-For`
  only narrows authority. Neither selector grants access.
  A directly authenticated human seals the fine-grained PAT under the verified
  personal or acting-as-org owner DID via `POST /github/api/pats`, completing
  required custody approval. The human-issued `POST /auth/api/grants` delegation
  names the agent, a GitHub capability and exactly one
  `did:imajin:github-pat:<label>` audience. The agent JWT and live `app.authorized`
  consent must intersect that grant on `github:read` or `github:write`.
  For this explicit PAT lane, both scopes use the same lookup for reads and writes; a scope name is
  not a proxy-side write ceiling. An agent can push only where the bound PAT
  and GitHub repository protections permit it, never beyond that authority.
  Different PAT permissions require a separate PAT. Selectors cannot override a
  consent-bound owner, and agent git rejects inference's `x-acting-as` header.
  Only the kernel accesses the owner's GitHub credential. Host-static mode
  does not serve this transport; there is no proxy mint or direct GitHub fallback.
  Grants are rechecked per protocol request. Revocation denies the next call,
  not an already in-flight transfer, and cannot retract bytes already transferred.
  GitHub self-token minting requires agent proof and one explicit live
  grant/owner/credential audience intersected with live self-consent. Tokens bind
  that selection, expire within 600 seconds or the earlier grant/consent expiry,
  and cannot fall through to another credential. Installation mints are read-only;
  default and inference refresh tokens omit GitHub. Automatic declaration upgrades
  never widen existing narrowed or withdrawn consent.
  The plugin alone owns mint/cache/refresh. Its opt-in Linux socket-UID channel
  supplies a request-local credential to the messenger-only passthrough, which
  ignores caller Authorization and never mints, caches or persists the token.
  TLS, direct passthrough and plugin channel ingress require exact kernel socket
  evidence and fail closed when missing, ambiguous or unreadable. Root or control
  of the trusted service UID is outside this boundary; mutually untrusted agents
  need separate OS users/services in the shared Linux host network namespace.
  No token enters command argv/env, tool transcripts or config. A legacy gh
  `oauth_token: default` is inert preflight compatibility. Channel failure makes
  no kernel request; kernel denial never triggers messenger credential retry.
  Signed requested/HTTP-outcome pairs describe transport attempts, not completed
  pack consumption or per-ref success. Outcome-audit failure refuses without retry
  but cannot undo a write already accepted upstream.
  Signing/storage failure blocks the operation; GitHub's production environment
  reviewer remains the production gate. See the
  [GitHub contract](docs/agents/github-git-read-proxy.md).
  Automatic org replay requires a side-effect-free denial: REST 401/403/404,
  or a read-only GraphQL response with only permission-shaped errors and no
  returned top-level data. Partial success, GraphQL mutations/subscriptions,
  ambiguity, 429 and network/server failures never replay. Bodies above 8 MiB
  stay employee-only with `X-Imajin-Fallback: skipped-size`; each attempt signs
  its layer/fallback. Live withdrawal is checked before cached installation-token
  use. The stock-gh TLS bridge holds no GitHub credential and has a fixed
  loopback destination; routing is not a host firewall.
- **Native MCP management is not agent runtime authority.** Personal/org status,
  scope updates and revoke-all retain the selected verified owner. Only direct
  human sessions manage it, with live owner/admin and connections-service checks
  for org context; stale responses cannot change a new context and refusal never
  selects personal state. Agent OAuth and agent-subject channel grants remain
  separate from the org toggle. Generated OpenClaw MCP declarations are disabled:
  trusted host caller binding is still blocked, and a status probe or catalogue
  listing does not prove authorized runtime tools. See the
  [MCP runbook](docs/ops/openclaw-mcp.md).
- **Remote MCP OAuth is not tool approval.** A verified personal/org owner selects
  one agent, then separately approves exact tools and scopes. Missing read-only
  hints are treated as write/unclassified, not trusted safety evidence. Current
  approval and live owner-issued `remote-mcp:read`/`remote-mcp:write` grants gate
  calls; provider tokens remain sealed in kernel-only custody. Public DNS-pinned
  HTTPS egress refuses redirects and private addresses. Local revocation commits
  before optional provider revocation; new calls refuse, but an already-admitted
  exchange may finish. See [remote MCP](docs/remote-mcp-connectors.md).
  Admitted calls sign requested/outcome metadata with original JSON arguments:
  never send secrets as tool arguments. Responses retain exact-byte hash/size,
  not content. Failed recording blocks egress or withholds the result without
  retrying; outcome failure cannot undo remote execution. These are node-observed
  records, not remote-server signatures. Outside-log witnessing instead requires
  the observing org's purpose-bound key and asserts observed, never authored.
  Metadata-only chains pause on changed/missing/reordered history until the
  original prefix returns; no historical record is overwritten.
- **Worker selection and business status are not runtime proof.** Explicit Warp
  hosts must be registered for the effective principal and never fall back to
  hosted compute. Registration is an owner declaration, not provider permission.
  A host mismatch can accompany an already-accepted run; inspect it without
  retrying dispatch. Business Agents members can read/chat, while live authorized
  owners/admins publish lifecycle requests. Requested state and incurred spend
  are not runtime health or a complete bill; unpriced usage is disclosed.
- **Hosted chat admission is live, not inherited from a thread.** Each send to an
  org-owned registered instance checks current owning-org membership, preserving
  the human member separately from the effective sender. Non-members/removals
  refuse before message storage, delivery or notifications, with signed,
  content-free refusal history. Personal Telegram bots instead require a private
  bot-bound link approved as the stored personal human owner and recheck that
  ownership/binding per message; org/acting-for approval cannot substitute the
  raw session human. Controller grants and channel allowlists are not ownership.
  A presence-subtype bot may link to its stored human owner under the same
  checks; presence identities are still refused as human senders. Provision
  history takes precedence over fallback signed instance bindings.
  Exclusively self-owned agent/presence claims require both the current human
  signature and agent countersignature over the same five-minute, one-use,
  purpose-separated target/effective-owner/human-bound kernel challenge.
  Org claims require a live auth-enabled human owner, not admin/grant authority.
  The atomic membership transfer retains the removed self-owner row and both
  proofs in node-signed history; prior provision, instance or ownership history
  refuses. Claim preserves the DID/key and existing self-mint, but does not create
  an instance binding, infer grant or bot link. Explicit binding and live infer
  assignment remain necessary for personal channel admission.
  Existing agent/presence owner binding requires the target's unique live owner
  membership, verified effective personal/org owner and current human-key
  countersignature. Org contexts additionally require a live human owner with
  auth access, not an admin, employee, runtime grantee or acting label alone.
  A node-signed genesis retains that human proof without replacing the DID/key.
  Any provision or prior instance history blocks binding, including retired
  history. Binding revocation appends signed retirement, prevents rebinding and
  does not destroy the agent or revoke unrelated grants/credentials.
  See the [kernel channel guide](apps/kernel/README.md#personal-owner-channel-linking).
- **Speaker attribution is not key authority or billing ownership.** Inference
  verifies recent human message/channel references or live audience-bound
  human delegation. Raw DIDs cannot select credentials; invalid references
  continue speakerless. Strict eligible-key order is speaker personal → agent own
  → speaker org grant → authorized org; scheduled speakerless turns omit human
  lanes. All existing live authority checks remain. Recorded speaker/source/reference
  does not move billing away from the credential owner. Keys read/seal/remove is
  session-only and current-controller-gated in verified personal/org context;
  values are write-only, metadata never unseals, and removal retains tombstones.
  Org fallback metadata and Warp `not-probed` status are not credential tests.
  Signed-registry hosted instances instead use only the owning org's sealed
  connector after started-state and live assignment checks, for turn and
  non-turn calls. No speaker/personal/agent/app/platform fallback is permitted.
  Configured malformed or unmeasurable budgets refuse before unseal, as do
  exhausted caps. Signed usage bills the org with agent/instance attribution;
  separate hosted-runtime integration is not established by kernel tests.
- **Connection mail has an SMTP crash window.** A signed durable claim commits
  before sending, with no DB transaction held during SMTP. Only confirmed
  pre-transport failures retry. Pending/uncertain/abandoned claims and outcome
  failures suppress resend for operator reconciliation, retaining attempt history.
  SMTP acceptance and DB commit cannot be atomic; duplicate suppression does not
  guarantee eventual delivery. Audit-only outbox retries are separate.
- **The node key is a server secret.** `AUTH_PRIVATE_KEY` sits in the kernel's process
  environment and plays every node role at once: signing identity, vault sealing and
  delegation keys, session-token key. A kernel compromise can forge anything the node
  signs. Ordinary operator approvals can rely only on the kernel's witness
  until the operator's own countersignature is required
  (`OPERATOR_COUNTERSIGN_REQUIRED=true`, #2082 — shipped, off by default).
  App reinstatement always requires a verified operator countersignature,
  regardless of that flag. Only the configured human operator in personal
  context may propose it; org overlays, delegates and non-operators are refused.
  The proposal pins the current signed revoke, or explicitly binds a legacy
  missing receipt (`revocationId: null`), its revocation timestamp and the note
  `legacy revocation, no signed record`. Missing timestamps refuse; legacy
  history is never given a fabricated signature. Execution rechecks that
  evidence and atomically restores the retained app row with a node-signed receipt,
  never deleting the revoke or reactivating secret material.
  Requiring a client-held personal key prevents the node from forging that
  countersignature, not from withholding records. Session resets always require
  their separate signatures; node-held org custody has the limits below.
  Hardware custody is tracked in
  #1979. Role inventory and the key rotation runbook:
  [`docs/security/node-key-roles-and-rotation.md`](docs/security/node-key-roles-and-rotation.md).
- **Org reset signatures still depend on explicit node custody.** The narrow
  `session-reset:once` lane requires a live human owner/admin acting as the exact
  org with Jin access and an org-issued `session-reset:decide` grant to that human,
  audience-bound to the org. The human's current key signs `actorSignature`;
  purpose-bound `operator.session-reset` custody supplies the org `operatorSignature`.
  The org remains the decision principal and the human wish is retained separately.
  This Tier-0 org signature is not independent of the node holding its key.
  Acting-for agents, membership-only authority, personal substitution and node-key
  fallback are refused; ordinary approvals and Reach are not broadened.
  See the [reset contract](docs/notify-operator-approvals-contract.md#session-resetonce).
- **Public-form admission is durable, not a bot-proof identity check.** Anonymous
  alpha, subscription, profile registration and Email Updates intake use a scoped
  HMAC render token (two-second minimum, two-hour expiry), an empty honeypot and
  PostgreSQL quotas shared across processes: ten attempts per email domain and
  one hundred globally per ten-minute window. Counter keys contain neither
  email addresses nor IPs. Suspicious input is quarantined with the same public
  success envelope/minimum-response policy and no operator notification;
  anonymous subscribe sends no mail and leaves new contacts unverified.
  Node-key rotation invalidates outstanding form tokens; reload the form.
  Personal-operator Alpha triage can permanently delete selected intake rows,
  but retains a PII-free node-signed audit atomically; org/delegated sessions
  cannot use it. This intake-specific exception does not erase signed history.
- **Watchdog delivery has route-only custody.** An independent vault-generated
  `kernel.ops-events` credential is accepted through `x-ops-events-key` only by
  the exact loopback ops-events POST handler, never other internal routes.
  Approved per-environment provisioning writes its protected owner-only file;
  cron receives no additional grant or kernel-wide key. Unsafe files or stale
  custody refuse delivery and retain receipts. Pending alerts warn, not fail
  healthy apps; HTTP/PM2/state failures still fail. Rotation needs the next
  approved deploy to refresh the file. See the [delivery runbook](deploy/README.md#http-liveness-watchdog).
- **Other in-memory rate limiting is per-process.** In multi-worker deployments, in-memory limits apply per worker.
  Route/limiter namespaces separate quotas for the same IP; existing windows
  and limits are unchanged. The durable public-form quota does not make these
  other limiters shared across workers.

## Supported Versions

Pre-1.0: only the latest `main` and the current production deployment receive security fixes. There
are no long-term-support branches yet.
