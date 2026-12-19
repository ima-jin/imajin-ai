# Host-local compute usage

One optional sidecar per compute host observes **completed successful responses**
outside the kernel inference passthrough. It registers its sources in
`usage.emitters` and posts zero-dollar `infra:*` rows through the normal signed
usage-ledger path. No provider pricing, schema change, human session, or new
key-management scheme is involved.
Existing source registrations remain bound to their issuer: another personal,
organization or service DID receives 403 on replacement, with no row changed.

## Identity and installation

Provision a **dedicated host/service app DID** for each box through the existing
kernel `apps.provision` approval rail. Do not use Ryan's DID, a personal signing
key, a node signing key, or the calling agent's DID. Request `usage:emit` and
operator approval for `usage:emitters-manage` and `infer:usage-read` using
`apps:service-scopes`. A missing scope is a refusal, not a personal-token fallback.
See [service credentials](../../docs/guide/service-credentials.md) and
[app boot](../../docs/app-self-secrets-author.md).

`loadAppSigningKey` redeems the provisioned first-boot claim and thereafter uses
the bound bootstrap keystore. Only that narrow bootstrap key persists locally;
the actual host/service signing key stays in memory. The SDK signs fresh token
challenges as the host app DID. Ingest witnesses that authenticated issuer through
the existing ledger/bus signature chain; individual journal rows are observations,
not independent host-signed attestations. Service identity mismatch stops boot.

Build on the reviewed deployment checkout with
`pnpm --silent build:agent --filter=@imajin/usage-emitter-local-compute...`.
The systemd unit in `deploy/local-compute/usage-local-compute.service` assumes
that checkout lives at `/opt/imajin-ai`, Node 22+ is `/usr/bin/node`, and the
unprivileged `usage-compute` account exists. Install/configure it through the
normal host deployment process, **after merge**, not a manual production pull.

Non-secret settings in `/etc/imajin/local-compute.env`:

- `COMPUTE_HOST`: exactly `gx10` or `imajin-ml`.
- `IMAJIN_KERNEL_URL`: the dev kernel HTTPS origin during verification.
- `IMAJIN_APP_DID`: that box service's provisioned DID.
- `IMAJIN_APP_KEYSTORE`: `/var/lib/imajin-local-compute/keystore.json`.
- `USAGE_STATE_DIR`: `/var/lib/imajin-local-compute`.

First-boot claim delivery uses the existing provision path's protected environment,
never a command argument, committed file, or printed value. No signing-key or bearer
environment variable is accepted by this emitter.

Run one process per state directory. It registers four sources on gx10 and two
on imajin-ml, then flushes at most 500 rows every 30 seconds. `401` refreshes the
SDK token once; `403`, rejection, malformed acknowledgments and outages leave the
outbox cursor unchanged. Replays keep `(source, external_id)` stable for ingest
dedupe. The journal is append-only, fsynced before enqueue returns, and retained
after acknowledgment. Do not truncate it or delete ledger rows. Monitor disk
capacity and the fixed-value failure log; journal failure is fail-open for compute
availability and is not proof of complete accounting.

## Traffic wiring

All proxy listeners bind **127.0.0.1 only**, forwarding to a fixed loopback backend:

- gx10 vLLM: `18000` → `8000`, source `infra:gx10:vllm`.
- gx10 bge-m3: `18001` → `8001`, source `infra:gx10:bge-m3`.
- gx10 reranker: `18002` → `8002`, source `infra:gx10:reranker`.
- gx10 corpus: `18003` → `8003`, source `infra:gx10:corpus`.
- imajin-ml Whisper/stream2text: `18765` → `8765`, source `infra:imajin-ml:whisper`.
- imajin-ml Ollama: `21434` → `11434`, source `infra:imajin-ml:ollama`.

For direct calls, point on-box clients or the box's existing **authenticated**
service ingress at the corresponding metered listener instead of the backend.
Never expose an additional unauthenticated LAN listener. Preserve the service's
existing authorization/access-claim headers and request paths; the sidecar does
not replace service admission. Remote direct callers need that existing ingress
to reach these loopback listeners. Merely starting this process does not intercept
traffic already going to a backend port.

Keep kernel-passthrough and gateway-emitter traffic on their existing backend
route to avoid recording those calls twice; meter only the direct/non-passthrough
lane here. Corpus request counts and its downstream model token counts are
different resources, not quantities to add into one scalar.

Eligible POST paths are explicit in `src/mapper.ts`, including
`/corpus/:did/search|ingest|sources|sync|crawl`, OpenAI completions/embeddings,
Ollama generation/chat/embeddings, rerank, and the two media transcription paths.
GET health, model-list and metrics requests, upstream error responses, and
incomplete/disconnected responses do not emit. Existing internally scheduled
corpus work is seen only through its metered downstream calls, not an invented
corpus ingress request.

The response bytes pass through unchanged, including multipart requests, SSE,
and NDJSON. The observer buffers at most one 1 MiB response frame; oversized or
unrecognized accounting falls back to one measured request. No prompt, audio,
transcript, generated text, URL, or authentication header is written to the journal.

## Units and run joins

- vLLM/OpenAI-compatible responses: native `usage.total_tokens`, or the sum of
  native prompt/completion counts, as `tokens`.
- Ollama's final `done: true` response: `prompt_eval_count + eval_count`, as
  `tokens`. Streaming OpenAI clients must request usage to receive native tokens.
- The owned Whisper service's `duration_seconds`, or OpenAI-compatible verbose
  JSON's `duration`, as `audio_seconds` (never `processing_time_ms` or GPU/wall time).
  The native contract is `TranscriptionResult` in
  [`imajin-ml/services/whisper/service.py`](https://github.com/ima-jin/imajin-ml/blob/4bde329333e197078f674cf3f8e3e2204e2e3db6/services/whisper/service.py);
  it returns faster-whisper's `info.duration`, not elapsed processing time.
- Missing native accounting (including rerank/corpus): exactly one `requests`
  observation. This measures a completed request, not inferred tokens or seconds.

All rows have `provider: local`, `model: local`, `cost_usd: 0`, and a distinct
`infra:<host>/<service>` resource. `X-Imajin-Session` (or legacy `X-Session-Id`)
is copied to `session_id`; absent sessions remain absent. Nonblank IDs up to 256
characters are accepted. Caller identity headers are forwarded to service auth,
but never become the emitter's issuer or an `acting_for` override.

## Post-merge verification

Run through the provisioned host service account and protected configuration
(the same environment/keystore as systemd):

`node packages/usage-emitter-local-compute/dist/index.js --summary YYYY-MM-DD`

This makes `GET /usage/api/summary?window=YYYY-MM-DD..YYYY-MM-DD` with that host's
own service bearer and no acting-as human or org selector. Expected HTTP 200,
`did` equal to the provisioned host/service DID, and `incurred.quantities` entries
with the matching source/resource/unit and positive `quantity` after actual work.
It does not start proxies, register emitters, or print a credential.

On a UTC day with direct corpus use on gx10 and Whisper use on imajin-ml, wait at
least 30 seconds after completion, then run the command on **both** hosts for
that day. Expect positive `infra:gx10:corpus` requests and
`infra:imajin-ml:whisper` audio_seconds (or requests if the backend omits duration).
The isolated infra rows remain zero dollars. An empty list is failed coverage,
not successful proof of zero work. The aggregate never combines unlike units.

Keep live proof separate from unit tests: `budget-ledger.test.ts` exercises actual
SQL against mapped fixtures for both boxes and personal/org principals; only the
post-merge host check establishes traffic wiring and day-long observation.
