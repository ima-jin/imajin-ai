# Kernel DFOS relay recovery

Outbound gossip can be paused independently of local relay recovery.

## Pause or resume outbound gossip

`RELAY_GOSSIP_PAUSED_PEERS` is a comma-separated list of peer base URLs in the
kernel's runtime configuration (`apps/kernel/.env.local`, loaded by its Node
env-file entrypoint). When unset it defaults to `https://relay.dfos.com` in
both prod and dev, including already-persisted peers with `push=1`. No peer
credentials belong in this setting. Spaces and trailing slashes are ignored.
The pause affects only outbound `submitOperations`; read-through, scheduled
sync, peer cursors and local ingestion remain intact. Other peers are unchanged.

The existing `relay.relay_peers.push` flag also controls gossip per peer:
`push=0` maps to DFOS `gossip:false`, independently of the pause list.
The `fetch` flag maps to `readThrough`, and `sync` retains its own switch.
No peer rows or history are removed, and this change writes no database state.

At lazy relay initialization (the first admitted relay request after kernel
start), each configured paused peer emits exactly one info event
`relay.gossip.paused` with message `[relay] Outbound gossip paused` and its
credential-free peer address. There are no per-operation pause logs.
The upstream gossip loop excludes that peer, so it cannot issue
`submitOperations` or produce its associated 501 errors.

After operator approval to resume, remove only that peer's URL from
`RELAY_GOSSIP_PAUSED_PEERS`; if it is the only entry, explicitly set
`RELAY_GOSSIP_PAUSED_PEERS=`. **Unsetting the variable restores the default
pause.** Its existing `push` flag must still be 1. Apply the config through the
normal environment restart/deploy path (PM2 must adopt the updated environment);
no code change, identity rotation, cursor reset or chain replay is needed.
To pause it again, restore its URL and restart. Do not contact the remote
operator or resume writes until the node is conforming and approval is given.

## Diagnose before changing state

`identity state has no seenKeys; replay the chain` is the protocol's
`IdentityStateNoSeenKeysError`, not evidence of a missing current auth key.
The installed `@metalabel/dfos-protocol@0.55.0` documentation for
`verifyIdentityExtensionFromTrustedState` (`dist/chain/index.d.ts`) explicitly
requires replay of the complete signed log through `verifyIdentityChain`.
It prohibits reconstruction from effective, declared or proved keys: a removed,
unproved key ID would otherwise be allowed to bind to different material.

The kernel's protocol upgrade retained serialized relay identity projections.
The adapter previously returned that JSON unchanged, without upgrading legacy
states. A pre-upgrade projection without `seenKeys` therefore reproduces the
exact error on the first identity extension. This is a demonstrated upgrade
compatibility mechanism, **not confirmation of which production row or remote
relay emitted the incident log**.

Before declaring a production root cause, retain:

- Kernel build SHA and the first rejection timestamp, affected operation CID and
  DFOS DID. Resolve the node's Imajin DID from `relay.relay_config.imajin_did`,
  then its DFOS DID from `auth.identity_chains`; do not substitute the relay DID.
- For that DID, a read-only snapshot of `relay.relay_identity_chains` metadata:
  head CID, log length and whether `state.seenKeys` is nonempty. Retain the signed
  log in the operator's protected backup, not an issue comment.
- Upgrade/restart timestamps, enabled peer URLs and any signed key updates.
  Compare the public node signing key to the chain's effective auth keys.
- The remote relay's well-known `version`, `capabilities.write` and `ingestion`.
  The [DFOS deployment guide](https://protocol.dfos.com/deploy) and
  [relay contract](https://protocol.dfos.com/relay) distinguish a 501
  (write disabled or ingestion closed) from a verification rejection.
  Replaying cannot enable someone else's write capability. Ask that relay's
  operator to confirm posture and replay its own legacy projection.

No production snapshot or operator confirmation is implied by repository tests.
Do not rotate keys, reset peer cursors or discard relay data to mask this error.

## Replay procedure

This procedure uses the protocol's documented full-log verification API, not
invented SQL key reconstruction or a delete-and-resubmit workaround.

1. Use the normal reviewed deployment path to install the kernel adapter.
   Preserve a database backup and the metadata above first. Do not deploy with
   `git pull`, rewrite signed logs, or create a replacement genesis.
2. Read `GET /registry/relay/proof/v1/identities/<percent-encoded-dfos-did>`.
   For an existing legacy projection the store runs
   `verifyIdentityChain({ didPrefix: 'did:dfos', log })` over the entire stored
   signed history. Every signature and predecessor is verified. It checks the
   derived DID, terminal CID and signed timestamp against stored metadata.
3. Only the derived `state` JSON is refreshed. A compare-and-swap on the DID,
   head and old state refuses a concurrent change; retry the read if it races.
   Invalid or incomplete logs fail closed without writing anything.
   Repeating a successful read does not rewrite a current projection.
4. If operations were previously rejected, the operator must identify their
   original signed bytes and dependencies from retained history and authorize
   resubmission through `POST /registry/relay/proof/v1/operations` with
   `{ "operations": ["<original compact JWS>", "..."] }` using the existing
   authenticated relay-write rail. The [DFOS relay package README](https://www.npmjs.com/package/@metalabel/dfos-web-relay)
   documents this versioned submission API. Submit the original identity log
   before dependent operations; do not sign replacements or broadly reset all
   rejected entries. HTTP 200 alone is insufficient: every `results[].status`
   must be `new` or `duplicate`. A duplicate is safe and must not grow the log.
   A 404 identity read means the projection is absent, not legacy: establish
   completeness and follow the relay operator's recovery direction first.
5. Request the identity again and compare signed log bytes/head and operation
   counts with the backup. Only deliberately resubmitted missing operations may
   increase counts. Stop on a fork, changed signature or unexpected history.

The local adapter cannot repair a remote relay's cached projection. A generic
HTTP resubmission may be classified as duplicate before that remote replays;
do not claim it repairs `seenKeys`. Request remote operator action instead.

## Post-deployment verification

Run on dev first, then separately authorized production. Use service credentials
through their existing custody mechanism, never paste keys or cookies into
commands, transcripts or tickets.

- The identity GET above returns 200 with the same DID and head. Operator DB
  inspection shows nonempty `state.seenKeys`; repeating the GET preserves history.
- `POST /auth/api/attestations/chain-emit`, authenticated by the existing internal
  service rail, body
  `{ "issuer_did": "<node-imajin-did>", "subject_did": "<node-imajin-did>", "type": "vouch", "context_id": "dfos-relay-recovery", "context_type": "ops", "payload": { "probe": true } }`
  returns 200 with `{ "ok": true }`. Use the node service identity, no human
  session or `x-acting-as`. This calls `createAttestationEntry`; a 200 with
  `ok:false` is failure. Do not impersonate a personal/org principal as a probe.
- For the same DID, inspect the next ten minutes of relay logs after the probe:
  no new `relay.op.rejected`; inspect associated operation CIDs rather than
  assuming that event contains a DID. Retain count and observation window.
- `POST /auth/api/onboard`, `Content-Type: application/json`, body
  `{ "email": "<operator-configured DFOS_PROBE_EMAIL>", "name": "DFOS recovery probe", "context": "dfos-relay-recovery" }`
  returns HTTP 200 with `{ "sent": true }`. This is anonymous onboarding: no
  session or `x-acting-as`, no `mode:login` (an unknown login address deliberately
  returns 200 without sending). Configure `DFOS_PROBE_EMAIL` as a controlled,
  deliverable operator mailbox before unattended execution; do not invent a
  production recipient. It sends real email and creates audited state. Do not
  automatically resend a delivered message. Confirmed delivery with delayed
  chaining returns `sent:true, audit:"pending"`; inspect the retained mail-audit
  outbox and allow the minute cron to retry chaining only. Only `audit:"chained"`
  confirms chaining. An intent without delivery confirmation is never
  automatically redelivered.

## Failure alert

All `createAttestationEntry` outcomes, including missing configuration and
preflight errors, feed a process-local consecutive failure counter. At three
failures, and on every further failure, the kernel emits an error log with
`event=chain.emit.degraded`, `threshold=3`, and `consecutiveFailures`.
Treat this structured error as the operator alert signal. It contains no
attestation payload, token, private key or human identity. First success emits
`chain.emit.recovered` and resets the streak. Restart resets this process-local
counter; it is not a durable delivery queue or cross-worker aggregate.
Inside a database transaction, emission is queued until commit. Queuing does
not reset the health streak: the eventual delivery result is counted instead.

For an unattended log check, match `chain.emit.degraded` in the kernel structured
error stream and page the node operator; follow this procedure rather than
silently retrying indefinitely. Tests verify threshold, continued failure,
reset, recovery and integration with the real append function.
