/**
 * Attestation Types
 *
 * Vocabulary of attestation types issued on the Imajin network.
 */

export const ATTESTATION_TYPES = [
  'chat.instance.refused',
  'instance.runtime.succeeded',
  'instance.runtime.failed',
  'agent.employee.binding',
  'profile.ssh-key.added',
  'profile.ssh-key.removed',
  'instance.install.requested',
  'instance.install.step',
  'instance.tailnet.sealed',
  'instance.tailnet.observed',
  'instance.tailnet.confirmed',
  'instance.claim.issued',
  'instance.claim.approved',
  'instance.claim.consumed',
  'instance.claim.revoked',
  'instance.created',
  'instance.started',
  'instance.stopped',
  'instance.destroyed',
  'public-form.triaged',
  'corpus.access',
  'github.git.fetch',
  'github.read',
  'github.write',
  'ops.liveness.restart',
  'connector.org-held',
  'connector.agent-key',
  'connector.external-mcp',
  'connector.disconnected',
  'connector.inventory.updated',
  'connector.event-log.registered',
  'connector.event-log.witnessed',
  'connector.event-log.diverged',
  'warp.brief.recorded',
  'warp.brief.dispatch_failed',
  'warp.brief.storage.changed',
  'vault.ssh-cert.issued',
  'vault.ssh-cert.refused',
  'vault.ssh-cert.grant-issued',
  'vault.ssh-cert.grant-revoked',
  'vault.ssh-ca.minted',
  'vault.ssh-ca.rotated',
  'vault.ssh-ca.revoked',
  'vault.ssh-ca.retired',
  'operator.approval.expired',
  // #2997 — node-signed grant authority changes; org delegator and human actor.
  'delegation.grant.issued',
  'delegation.grant.renewed',
  'delegation.grant.revoked',
  'delegation.grant.capability_added',
  'delegation.grant.capability_revoked',
  'domain.verified',
  'domain.revoked',
  'cloudflare.mutation',
  'mail.sent',
  'notification.email.attempt',
  'mail.domain.changed',
  'event.attendance',
  'institution.verified',
  'vouch.given',
  'vouch.received',
  'flag.yellow',
  'flag.cleared',
  'transaction.settled',
  'customer',
  'connection.invited',
  'connection.accepted',
  'connection.disconnected',
  'connection.relationship.label.changed',
  'chat.dm.membership.repaired',
  'vouch',
  'session.created',
  'onboard.link.sent',
  'onboard.link.requested',
  'learn.enrolled',
  'learn.completed',
  'media.uploaded',
  'media.access.granted',
  'media.access.revoked',
  'media.access.claimed',
  'media.access.disclosed',
  'media.access.opened',
  'pod.member.added',
  'pod.member.removed',
  'pod.role.changed',
  'group.created',
  'group.member.added',
  'group.member.removed',
  'group.member.role.changed',
  'group.member.left',
  'scope.onboard',
  'identity.created',
  'identity.owner.transferred',
  'identity.verified.preliminary',
  'identity.verified.hard',
  'identity.verified.steward',
  'identity.verified.operator',
  'event.created',
  'handle.claimed',
  'ticket.purchased',
  'listing.created',
  'listing.purchased',
  'tip.granted',
  'app.authorized',
  'app.revoked',
  'document.created',
  // Userspace control-plane withdrawal; the signed tombstone retains history.
  'document.revoked',
  'agreement',
  'agreement.revoked',
  'document.signed',
  'document.executed',
  'document.declined',
  'document.amended',
  'github_account',
  'contributor.issue.closed',
  'contributor.pr.merged',
  'contributor.rfc.authored',
  'contributor.review',
  'contributor.design',
  'email_verified',
  'phone_verified',
  'imajin/nostr-key-binding',
  'agent.turn.usage',
  'broker.release',
  // #2894 — node-signed proof of a grant-bound Google read, metadata only.
  // Owner/onBehalfOf/slot/operation provenance, never provider results or PII.
  'google.data.read',

  // Intro-funnel vocabulary (#1885) — shared schema for matchmaking-style
  // intro funnels so any agent's funnel is signed, comparable, and
  // recomputable. Ordered: intro_proposed -> consent_given|consent_declined
  // -> intro_made -> conversation_happened. See packages/auth/src/intro-funnel.ts
  // for the envelope/evidence-grade/disclosure-scope mechanics built on top
  // of these types.
  'intro_proposed',
  'consent_given',
  'consent_declined',
  'intro_made',
  'conversation_happened',

  // External-agent onboarding (#1883) — minted by the platform node identity
  // at knock-accept time. Records a bring-your-own DID an external agent
  // claims (e.g. did:web:boardy.ai) as linkage to its did:imajin identity.
  // Never used as an auth basis — auth root stays homogeneous (did:imajin +
  // challenge-response); this is provenance only.
  'agent.external_identity',
  'agent.adopted',
  'agent.revoked',
  'agent.deleted',

  // Off-platform value-realization fact (#1886) — the intro-attribution
  // .fair template's second trigger class. One party claims value was
  // realized outside the platform (a deal closed, a hire made); the other
  // countersigns via the existing bilateral flow. Per #1885's money rule,
  // only the COUNTERSIGNED (bilateral) form may ever trigger a .fair
  // settlement — a lone `pending` claim is structurally inert. Not part of
  // the ordered intro-funnel chain (packages/auth/src/intro-funnel.ts) —
  // it is the outcome fact the funnel's provenance points at, referenced
  // via the existing generic `prev_event_ref` envelope field rather than a
  // funnel-specific one.
  'value_realized',

  // Agent Resource-Accounting Layer (#1147/#1148) — `usage.incurred` is the
  // per-call/per-row emitter-agnostic metering fact; `usage.rollup` is the
  // daily clock-rollup's one-per-(principal,window) summary. Both are
  // system-class (see MECHANICAL_ATTESTATION_TYPES below) — minted by the
  // node's own key about the agent's own resource consumption, never a
  // bilateral/human-signed claim.
  'usage.incurred',
  'usage.rollup',
  'usage.cost-to-date',
  'usage.emitter.registered',

  // Manual/backfill `usage.billed` line item (#2030, widening #1951 D4).
  // Minted by the platform node identity when POST /usage/api/billed writes
  // a line item on the principal's own DID — binds the vendor/period/amount
  // (and, when present, the evidence asset's content hash) to a durable
  // signed record. System-class (see MECHANICAL_ATTESTATION_TYPES below):
  // this is proof-of-history for the write, never a bilateral claim.
  'usage.billed',

  // Device tracking & new-device login alerts (#306) — minted by the
  // platform node identity whenever a session records a device fingerprint
  // it has not seen before for that DID (including the very first device).
  // Proof-of-history for the login itself, not a gate — see
  // apps/kernel/src/lib/auth/emit-device-attestation.ts.
  'session.device.new',
  
  // Key recovery (#1250 Phase 1 — the self-custody recovery-code floor).
  // Both are system-class (see MECHANICAL_ATTESTATION_TYPES below): minted
  // by the platform node identity as a mechanical audit record, never a
  // bilateral/human-signed claim. `recovery.codes.generated` carries only a
  // count, never the codes themselves. `recovery.redeemed` records that a
  // recovery-authorized rotation happened — the honesty disclosure (this
  // path is server-verified, not trustless) lives in the API response, not
  // in the attestation payload.
  'recovery.codes.generated',
  'recovery.redeemed',

  // Ingestion attestations (#1750/#2021) — minted by a corpus service's own
  // service DID (never the platform node identity) each time it ingests a
  // batch of ThreadDocuments, then forwarded to the kernel's durable
  // auth.attestations as the cross-service record. See
  // apps/corpus/src/engine/attestation.ts for the payload shape
  // (source/corpusDid/ingesterDid/contentHash/threadCount/timestamp) and
  // spikes/corpus-identity/README.md's "Ingestion attestation schema" section.
  'corpus.ingested',

  // App registry admin mutations (#1990) — minted by the platform node
  // identity when an admin registers, rotates the keypair of, or revokes an
  // app's registry.apps row (POST/PATCH/DELETE /api/admin/registry/apps/**).
  // System-class (see MECHANICAL_ATTESTATION_TYPES below): this is the
  // signed audit trail for the mutation itself, never a bilateral/
  // human-countersigned claim. Distinct from the pre-existing
  // 'app.authorized' / 'app.revoked', which record a USER's own consent
  // grant to (or withdrawal from) a third-party app — these three record
  // the ADMIN's registry action on the app record itself.
  'registry.app.registered',
  'registry.app.rotated',
  'registry.app.revoked',
  'registry.app.reinstated',
  'registry.app.expired',
  // #2638/#2641 — an operator changed the list of event types an app may emit
  // via POST /api/events (PATCH /api/admin/registry/apps/:appId). Same
  // system-class posture as the three above.
  'registry.app.emittable-events.updated',
  // #2639/#2644 — the ADMIN's per-app act-as approval toggle (system-class,
  // same audit trail as the three above).
  'registry.app.act_as.updated',

  // Withdrawal-intent reconciliation (#2172) — minted by the platform node
  // identity whenever the reconciliation sweep classifies a rail transfer
  // and a withdrawal intent as NOT matching (either an external transfer
  // with no completed ledger row, or a pending intent that has aged past
  // the timeout with no matching external transfer). System-class (see
  // MECHANICAL_ATTESTATION_TYPES below): a durable, signed proposal for
  // operator review, never a bilateral/human-signed claim. The reconciler
  // itself never mutates a balance or intent status — see
  // apps/kernel/src/lib/pay/reconciliation.ts.
  'pay.reconciliation.discrepancy',

  // pay.payment_request lifecycle facts (#2206/#2208/#2209) — an invoice /
  // money request as a first-class receivable on the business DID.
  // `issued` and manual `settled` are minted signed by the issuer DID
  // (never the platform node identity); a `settled` for an on-platform
  // Stripe settlement (#2209) is kernel-signed instead (no human asserted
  // it, the webhook did) — see
  // apps/kernel/src/lib/pay/payment-requests/attestations.ts. Both bind
  // the request's content_hash, never bytes. System-class in the sense
  // that they are always unilateral/mechanical (see
  // MECHANICAL_ATTESTATION_TYPES below): never bilateral, never carrying
  // an author_jws, never awaiting a countersignature.
  'payment_request.issued',
  'payment_request.settled',

  // pay.payment_request recipient re-pointing (#2210) — minted mechanically
  // by the platform node identity when a claimable-stub recipient
  // (recipient_stub_id) connects to the issuer (accepts the invite / claims
  // the stub, whichever ordering the recipient chose), re-pointing the
  // request to a resolved recipient_did. System-class (see
  // MECHANICAL_ATTESTATION_TYPES below): never a rewrite of the prior
  // `issued`/`settled` attestations, always its own new record.
  'payment_request.recipient_claimed',
  // #2242 — minted mechanically when a vault keypair is born in-vault or a
  // minted key's grant is revoked. See ATTESTATION_TYPES above.
  'vault.key.minted',
  'vault.key.imported',
  'vault.key.renewed',
  'vault.key.revoked',
  // Recipient-bound gateway delivery provenance; never a bilateral claim.
  'vault.deployment-read.fetched',
  'vault.deployment-read.acked',
  // #2251 — per-principal agent-reach exchange. Minted mechanically (kernel
  // node key) on every reach attempt, answered or denied: binds the foreign
  // agent DID, the foreign-principal stub DID it declared `onBehalfOf`, the
  // target principal DID, and a transcript hash. The payload embeds the
  // foreign agent's own signature over the transcript (verified before the
  // gate is evaluated), so "both sides signed" is checkable by any third
  // party from public DID documents alone, without either party trusting
  // this record. System-class (see MECHANICAL_ATTESTATION_TYPES below):
  // never bilateral, never awaiting a countersignature.
  'agent.reach',
  // #2247 — minted mechanically when a minted key's grant is withdrawn
  // (revoke tier 'withdraw': stops future fetches without tombstoning the
  // vault_minted_keys record itself, distinct from 'vault.key.revoked').
  // See ATTESTATION_TYPES above.
  'vault.key.withdrawn',
  // #2245 — minted mechanically, exactly once, the first time the kernel
  // self-provisions an internal secret (e.g. the foreign-principal-stub
  // pepper) that has no active vault_delegation_grants row yet for its
  // purpose. Binds only purpose/grantId/contentHash — never the generated
  // bytes. See apps/kernel/src/lib/vault/internal-secret.ts.
  'vault.secret.generated',

  // Delegate-grant bearer credential (#2252) — the outbound shape for
  // static-header foreign clients (Meta Muse consumer connector / Muse
  // Code) that cannot complete an OAuth+PKCE dance. Minted mechanically
  // (kernel node key) at every step of the knock -> approve -> use ->
  // revoke lifecycle; never bilateral, never awaiting a countersignature.
  // See MECHANICAL_ATTESTATION_TYPES below.
  'access.knock',
  'access.bearer.issued',
  'access.bearer.used',
  'access.bearer.denied',
  'access.bearer.revoked',

  // Dark-forest admission gate for DFOS-authenticated relay writes (#2132).
  // Minted mechanically by this node's own identity when an operator admits
  // a peer DID (see apps/kernel/src/lib/registry/relay/peer-attestations.ts
  // and scripts/relay-peer-admit.ts) — never bilateral, never carrying an
  // author_jws. Subject is the peer's did:dfos DID, not a did:imajin. A
  // valid `Authorization: DFOS <proof>` on a relay write additionally
  // requires a live (unrevoked, unexpired) attestation of this type, issued
  // by this node, for the proof's peer DID — a cryptographically valid
  // proof alone never admits.
  'relay.peer',

  // App signing-key claim (#2411, #2444) — minted mechanically by the kernel
  // node key when a third-party app redeems its one-time claim code at
  // `POST /api/apps/claim`. Its id is returned in the claim response so the
  // operator's success page can show it. Carries slug/appDid/grantId/hostHint
  // only — never the claim code or any key material. See
  // MECHANICAL_ATTESTATION_TYPES below.
  'apps.signing-key.claimed',
  // Value-free, node-signed app self-secret mint/grant/fetch/rotate/revoke facts.
  'apps.secret.lifecycle',
  // #3123: declaration slots appended after an operator countersigns; no values.
  'apps.secrets.declarations-refreshed',

  // Tool I/O as the committed boundary of an agent turn (#1978, epic #1758) —
  // one attestation per tool call within a turn, signed by the agent's own DID
  // (never the kernel) at turn finalization. Binds only hashes and short
  // references (inputHash/outputHash, tool name, optional media asset id) —
  // never raw tool input/output. See packages/auth/src/turn-evidence.ts for
  // the payload contract and MECHANICAL_ATTESTATION_TYPES below for why it is
  // excluded from "pending countersignature" views.
  'agent.turn.evidence',

  // Node signing-key handover (#2081, closes that line of #513) — minted
  // mechanically by the node identity (signed with the NEW AUTH_PRIVATE_KEY)
  // when an operator rotates the node key. The payload carries the old and
  // new kid + public key, the effective instant, and a signature over that
  // statement by BOTH keys (key-history attestation), so witness/attestation
  // chains stay verifiable across the boundary. Never bilateral, never
  // countersigned. Node-issued only: POST /auth/api/attestations rejects it
  // from any other caller. See packages/auth/src/key-rotation.ts and
  // docs/security/node-key-roles-and-rotation.md.
  'key.rotated',
  'inference.channel-speaker',
  'channel.link.requested',
  'channel.link.created',
] as const;

export type AttestationType = typeof ATTESTATION_TYPES[number];

/**
 * Attestation types that are minted automatically by the platform/kernel
 * node identity as mechanical audit records — e.g. `session.created`, written
 * by `emitSessionAttestation()` on every prod session start. These never
 * carry an `author_jws`, are never bilateral, and are never intended for
 * human countersignature.
 *
 * A denylist rather than an allowlist (#1822): the vast majority of
 * `ATTESTATION_TYPES` are legitimate, human-relevant claims (vouches,
 * receipts, document signing, etc.) whose "pending" vs. "not applicable"
 * status is already correctly derived from whether the row carries an
 * `author_jws`. Enumerating all of those as an allowlist would be far more
 * error-prone — any type accidentally left off would have its real,
 * legitimate pending-countersignature entries silently hidden — than
 * explicitly naming the small, known set of mechanical types that must be
 * excluded from any "pending your countersignature" view or query.
 */
export const MECHANICAL_ATTESTATION_TYPES = [
  'connector.event-log.registered',
  'connector.event-log.witnessed',
  'connector.event-log.diverged',
  'chat.instance.refused',
  'channel.link.requested',
  'channel.link.created',
  'instance.runtime.succeeded',
  'instance.runtime.failed',
  'connector.agent-key',
  'agent.employee.binding',
  'inference.channel-speaker',
  'profile.ssh-key.added',
  'profile.ssh-key.removed',
  'instance.install.requested',
  'instance.install.step',
  'instance.tailnet.sealed',
  'instance.tailnet.observed',
  'instance.tailnet.confirmed',
  'instance.claim.issued',
  'instance.claim.approved',
  'instance.claim.consumed',
  'instance.created',
  'instance.claim.revoked',
  'instance.started',
  'instance.stopped',
  'instance.destroyed',
  'public-form.triaged',
  'corpus.access',
  'github.git.fetch',
  'github.read',
  'github.write',
  'ops.liveness.restart',
  'connector.org-held',
  'connector.external-mcp',
  'connector.disconnected',
  'connector.inventory.updated',
  'warp.brief.recorded',
  'warp.brief.dispatch_failed',
  'warp.brief.storage.changed',
  'document.revoked',
  'vault.ssh-cert.issued',
  'vault.ssh-cert.refused',
  'vault.ssh-cert.grant-issued',
  'vault.ssh-cert.grant-revoked',
  'vault.ssh-ca.minted',
  'vault.ssh-ca.rotated',
  'vault.ssh-ca.revoked',
  'vault.ssh-ca.retired',
  'operator.approval.expired',
  'agreement.revoked',
  'delegation.grant.issued',
  'delegation.grant.renewed',
  'delegation.grant.revoked',
  'delegation.grant.capability_added',
  'delegation.grant.capability_revoked',
  'connection.relationship.label.changed',
  'chat.dm.membership.repaired',
  'connection.disconnected',
  'group.member.added',
  'group.member.removed',
  'group.member.role.changed',
  'domain.verified',
  'domain.revoked',
  'cloudflare.mutation',
  'mail.sent',
  'notification.email.attempt',
  'identity.owner.transferred',
  'mail.domain.changed',
  // #2894 — unilateral read provenance, never awaiting a countersignature.
  'google.data.read',
  'session.created',
  'onboard.link.sent',
  'onboard.link.requested',
  'media.uploaded',
  'agent.turn.usage',
  'media.access.granted',
  'media.access.revoked',
  'media.access.claimed',
  'media.access.disclosed',
  'media.access.opened',
  'agent.external_identity',
  'agent.adopted',
  'agent.revoked',
  'agent.deleted',
  // #1147/#1148 attestationClass: 'system' facts — see ATTESTATION_TYPES above.
  'usage.incurred',
  'usage.rollup',
  'usage.cost-to-date',
  'usage.emitter.registered',
  // #2030 — see ATTESTATION_TYPES above.
  'usage.billed',
  // #306 — see ATTESTATION_TYPES above.
  'session.device.new',
  // #1250 Phase 1 — see ATTESTATION_TYPES above.
  'recovery.codes.generated',
  'recovery.redeemed',
  // #1750/#2021 — minted mechanically by a corpus service's own key on
  // every ingestion batch, never a bilateral/human-signed claim. See
  // ATTESTATION_TYPES above.
  'corpus.ingested',
  // #1990 — minted mechanically by the platform node identity on every
  // admin registry mutation. See ATTESTATION_TYPES above.
  'registry.app.registered',
  'registry.app.rotated',
  'registry.app.revoked',
  'registry.app.reinstated',
  'registry.app.expired',
  // #2638/#2641 — see ATTESTATION_TYPES above.
  'registry.app.emittable-events.updated',
  'registry.app.act_as.updated',
  // #2172 — minted mechanically by the platform node identity for every
  // withdrawal reconciliation discrepancy. See ATTESTATION_TYPES above.
  'pay.reconciliation.discrepancy',
  // #2206/#2208 — minted mechanically (unilateral, never a bilateral/
  // human-countersigned claim) whenever a payment_request is issued or
  // settled. Signed by the issuer DID, not the platform node identity —
  // see ATTESTATION_TYPES above.
  'payment_request.issued',
  'payment_request.settled',
  // #2210 — minted mechanically by the platform node identity when a
  // claimable-stub recipient resolves to a recipient_did. See
  // ATTESTATION_TYPES above.
  'payment_request.recipient_claimed',
  // #2242 — minted mechanically when a vault keypair is born in-vault or a
  // minted key's grant is revoked. See ATTESTATION_TYPES above.
  'vault.key.minted',
  'vault.key.imported',
  'vault.key.revoked',
  'vault.key.renewed',
  'vault.deployment-read.fetched',
  'vault.deployment-read.acked',
  // #2251 — minted mechanically by the kernel node key on every reach
  // attempt (answered or denied). See ATTESTATION_TYPES above.
  'agent.reach',
  // #2247 — minted mechanically when a minted key's grant is withdrawn.
  // See ATTESTATION_TYPES above.
  'vault.key.withdrawn',
  // #2245 — minted mechanically, exactly once, on first-boot self-
  // provisioning of an internal secret. See ATTESTATION_TYPES above.
  'vault.secret.generated',
  // #2252 — minted mechanically by the kernel node key at every step of
  // the delegate-grant bearer lifecycle (knock/issue/use/deny/revoke).
  // See ATTESTATION_TYPES above.
  'access.knock',
  'access.bearer.issued',
  'access.bearer.used',
  'access.bearer.denied',
  'access.bearer.revoked',
  // #2132 — minted mechanically by this node's own identity to admit a
  // DFOS peer DID for relay-write authorization. See ATTESTATION_TYPES above.
  'relay.peer',
  // #2411/#2444 — minted mechanically by the kernel node key on every
  // successful app signing-key claim. See ATTESTATION_TYPES above.
  'apps.signing-key.claimed',
  'apps.secret.lifecycle',
  'apps.secrets.declarations-refreshed',
  // #1978 — agent-signed, unilateral, never bilateral/countersigned (same
  // class as 'agent.turn.usage' above). See ATTESTATION_TYPES above.
  'agent.turn.evidence',
  // #2081 — minted mechanically by the node identity on every node
  // signing-key rotation. See ATTESTATION_TYPES above.
  'key.rotated',
] as const;

/**
 * Claim payload for the `imajin/nostr-key-binding` attestation type.
 *
 * A DID-key signs this to assert that the given Nostr public key
 * (nostr_pubkey / npub) belongs to or acts on behalf of the subject DID.
 */
export interface NostrKeyBindingClaim {
  /** Hex-encoded secp256k1 public key (32 bytes / 64 hex chars) */
  nostr_pubkey: string;
  /** Bech32-encoded npub (NIP-19) */
  npub: string;
  /** DID that ultimately controls the Nostr key (may differ from subject) */
  onBehalfOf?: string;
  /** Human-readable purpose, e.g. 'buzz-workspace-participation' */
  purpose: string;
  /** Unix epoch ms when the claim was issued */
  issued_at: number;
  /** Optional Unix epoch ms after which the binding expires */
  expires_at?: number;
}

export interface Attestation {
  id: string;                    // att_xxx
  issuerDid: string;
  subjectDid: string;
  type: AttestationType;
  contextId?: string | null;     // e.g. event DID
  contextType?: string | null;   // e.g. 'event'
  payload?: Record<string, unknown> | null;
  signature: string;             // Ed25519 hex over canonicalized payload
  issuedAt: Date;
  expiresAt?: Date | null;
  revokedAt?: Date | null;
}
