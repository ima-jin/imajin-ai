# Relay write admission

## Ruling

DECISION ruled a — Ryan, 2026-12-19. The relay admits self-certifying DFOS operations (the operation's own JWS signature verifies) without an Imajin session, matching the advertised `ingestion: open`. Abuse control moves to the admission policy (rate limits, size bounds), with a security pass before it ships. The conformance suite stays as written and should go green.

The [ruling on #3689](https://github.com/ima-jin/imajin-ai/issues/3689#issuecomment-7876549538) supersedes the earlier attested-peer-only operation-deposit restriction. The legacy attested-peer JWT and Imajin session/Bearer adapters remain available; they do not exempt an operation from its own signature and chain-permission checks.

## Write boundary and Security pass

- Only credential-free `POST /proof/v1/operations` bypasses Imajin session auth. Upstream 0.55 verifies each operation's own JWS, key role, chain linkage and permissions before committing verified state. Anonymous deposit never acquires an Imajin identity or trusts `x-acting-as` / `x-imajin-relay-writer`.
- Native `DFOS` API-AUTH identity proofs reach the upstream verifier only on operation ingestion and `PUT /content/:contentId/blob/:operationCID`. An unverified `typ` dispatches to a verifier; it is not an admission decision. Blob upload still requires a current auth-key signature, exact request binding and operation-signer/delegated resource authority. Anonymous blobs remain 401.
- All other mutating routes and verbs retain `authorizeRelayWrite` / `requireAuth`. Presented Imajin or legacy JWT credentials still fail closed; no failed delegation or invalid credential falls back to anonymous deposit. Authenticated audit attribution uses `resolveActingDid`, including organization context. Client-supplied writer headers are always stripped.
- Requests to both write endpoints consume process-local global (3,000/minute) and IP (1,200/minute) budgets before auth, body reads or relay initialization. Global admission is checked before creating per-IP limiter entries. The upstream `admissionPolicy` adds a shared 3,000-operation-submission/minute budget, independent of newly minted DIDs. Proxy limits return 429 with `Retry-After`; upstream policy refusal returns 403. The canonical `@imajin/config` limiter owns expiry. Limits are per process, not a durable fleet-wide quota; the global budget remains effective even if a client can influence a forwarded IP. Operators should enforce edge connection/bandwidth limits too.
- Upstream caps request bodies at **16 MiB**, checking declared length and actual streamed bytes, and operation batches at **1–100 strings** before JWS work. Oversized requests return 413; malformed JSON/shape returns 400. No credential bypasses these caps.
- Replay: identical signed operations are content-addressed duplicates, not new verified log entries. API-AUTH writes require a fresh `jti`; repeated proofs return 409. Method, configured authority, relay-local target, body hash, timestamp and current auth key remain bound. The default replay cache is process-local; multiple workers require a shared replay store before claiming fleet-wide replay protection. Legacy JWT freshness/audience and peer-attestation checks are unchanged; they are not request-bound API-AUTH.
- Attacker scope: a stranger can publish new self-owned identities, signed operations on chains it controls, and valid public credentials/countersignatures. This does not mint an Imajin session, membership, delegation or mailbox authority, nor grant access to another owner's private blobs. Upstream's raw pending-operation buffer can retain dependency-missing envelopes before their signer is resolvable; those are not verified state and remain a storage/verification-load risk within the request limits. This change adds no row deletion or schema changes. Outbound gossip to `relay.dfos.com` remains paused.

## Authority and discovery

`RELAY_AUTHORITY` configures API-AUTH's expected host, not a header-derived
authority: dev `dev-registry.imajin.ai`, prod `registry.imajin.ai`. Proofs for
other hosts fail closed. The legacy `jin.imajin.ai/registry/relay` path (and dev
equivalent) keeps public proof-plane reads. API-AUTH-authenticated routes on
either mount accept only proofs naming the configured canonical authority;
native operation proofs use API-AUTH; legacy operation credentials retain their original relay-DID/Imajin semantics.
The existing Next proxy removes `/registry/relay` before handing a request to
the embedded relay. Its API-AUTH verifier therefore sees the relay-local
origin-form target (for example `/content/<id>/blob`, including the query),
not the kernel mount prefix. Clients must sign that target; host binding still
uses only `RELAY_AUTHORITY`.

The embedded relay serves the upstream document at relay-local `/openapi.json`,
advertised by its relay-local `/.well-known/dfos-relay` response. On the kernel
mount, fetch `/registry/relay/openapi.json`; on a registry host, fetch
`/relay/openapi.json` and `/relay/.well-known/dfos-relay`.
The checked-in [Caddy fragment](../deploy/caddy/registry.caddy) directly serves
`/relay`, `/relay/` and `/relay/*`, preserving query strings, while other paths
retain their permanent redirect to the kernel's `/registry` prefix. Its
trailing-slash rewrite avoids a Next redirect. Advertised root-relative paths
are embedded-relay paths: the fragment does not directly expose a registry-host
root `/openapi.json` or `/.well-known/dfos-relay`; clients must account for the
mount rather than assume every advertised path is non-redirecting.
Follow [environment/routing configuration](ENVIRONMENTS.md#dfos-relay-authority)
for operator validation/reload and credential-free checks. Source configuration
and fixture tests are not a fresh live-host verification.

## Legacy peer administration

`Authorization: DFOS <auth-token JWT>` is distinguished from native API-AUTH by the signed envelope type, then verified with the retained `legacy-auth-token.ts` adapter and current auth keys in the local relay store. Audience is the relay DID, and the DID must hold an unrevoked, unexpired node-issued `relay.peer` attestation (30-second cache). Invalid proof is 401; a valid unattested peer JWT is 403. Native API-AUTH and anonymous self-certifying deposit do not require a peer attestation.

Operators can still use `scripts/relay-peer-admit.ts <peerDid>` and `scripts/relay-peer-revoke.ts <peerDid>` under the documented database/configuration boundary. Revocation changes state and retains evidence; it does not erase history.

## Conformance suite

`.github/workflows/relay-conformance.yml` runs the unchanged upstream Go suite at commit `0d09b39c3079b7c9f25f0845fd6c2a63db9a67cd` (DFOS 0.55.0), with Go 1.26, after successful main dev deployments and weekly on Monday 08:00 UTC.

The suite mixes explicitly relay-local proof targets with targets derived from its request URL. `scripts/relay-conformance-proxy.mjs` supplies a loopback-root transport to the mounted relay and sets `RELAY_AUTHORITY` to the configured target host. It streams requests/responses without changing signed proof bytes, body bytes or queries; it does not authenticate, resign or weaken the relay. This avoids manufacturing a `/relay` path-binding mismatch solely in the test transport. Requests to the deployed API must still sign the documented relay-local target.

A failed job always triggers an independent notification job, including container, setup, empty-suite, panic and build failures. It posts the passed/total summary and run link to #3689 and mentions `@imajin-jin`. No upstream tests are modified, filtered or changed to success. `scripts/relay-conformance-expected.json` enumerates the exact remaining mismatches also recorded on #3689: synchronous index-fixture expectations against our external projector, and disabled signing-mailbox POST 501 expectations against the intentionally retained 401 gate. The workflow stays red and notifies even for these known failures; additional failures are not accepted.

The opt-in local route harness uses the real library and an in-memory store (not dev): clone that immutable upstream source, put Go 1.26 on PATH, then run `DFOS_CONFORMANCE_SOURCE=/path/to/dfos/packages/relay-conformance pnpm --silent test:agent 'apps/kernel/app/registry/relay/[[...path]]/__tests__/conformance.integration.test.ts'`. It checks there are no failures beyond the explicit list and retains Go output in `/tmp/3689-go-conformance.log`. Normal unit runs skip this network/toolchain-dependent harness.

## Public index discovery

The Postgres relay implements the upstream 0.55.0 index read/write store
contracts. Its public index serves read-only, non-authoritative discovery hints;
clients verify the corresponding signed proof-plane records. The relay's served
`/openapi.json` defines the index resources and filters. No index mutation
endpoint is exposed; index projection remains external to operation admission.

`relay.relay_index_rows` holds the upstream projection rows,
`relay.relay_index_memberships` retains proved-key and accepted-signer reverse
lookups, and `relay.relay_index_cursor` stores the log position and optional
visibility sweep. Held credentials are read from `relay_public_credentials`,
not copied into another grant store. Credit replacement hides superseded
positions without deleting rows; signed history stays in the source tables.

The lazy relay singleton uses external projection mode. After its first
request initializes it, a one-second background timer advances one upstream
budget (at most 5,000 combined log entries/swept content rows), skips ticks while
a pass is running, and resumes from the persisted cursor. A missing cursor
starts at the beginning of the existing operation log. Neither initialization
nor operation submission waits for log catch-up. Upstream still performs its
targeted document-CID recompute after a blob upload, in either projection mode.

Natural-key pages are bytewise ascending; recency pages are timestamp-descending
with a bytewise ascending natural-key tie-break. Follow the response's opaque
`next` as the next request's `after`, preserving filters and order. A full page
can return `next` even at the tip; the following empty page terminates with
`next: null`.
For pre-0.55 log rows without `ingested_at`, reads reuse the operation's
persisted database receipt time. Projection time is never substituted, and
the original operation/log rows are not rewritten.

To browse dev through [DFOS Explorer](https://explore.dfos.com/#/relays), add
`https://dev-registry.imajin.ai/relay` to its relay set, remove the default
relay for an isolated check, then open
[identities including bare chains](https://explore.dfos.com/#/identities?np=1)
and paste a dev DFOS DID into the global search. The `np=1` option includes
identities without a public profile; the default browse view hides them.
Relay selection is stored in the explorer's local storage, not encoded
in these links. A private profile does not publish its name through the index.
These setup links are not evidence that a particular dev DID has been verified;
capture the actual DID detail link after deployment.

