# Remote OAuth MCP connections
The kernel can connect an outside Streamable HTTP MCP server for a selected
agent without releasing the outside credential to that agent. Open
`/auth/connectors/remote` from Connections. Personal sessions own their own
connections; when acting as an organization, a live connections-service
owner/admin manages that organization's connections. A denied org context
never falls back to personal custody.

## Server requirements
Use a public HTTPS MCP URL without userinfo, query parameters or fragments.
The unauthenticated resource must return 401 with a Bearer
`resource_metadata="https://…"` challenge. Protected-resource metadata must
identify that exact resource, an authorization server and supported scopes.
The authorization server must publish RFC 8414 metadata, public dynamic client
registration (`token_endpoint_auth_method: none`), authorization code and
refresh grants, and PKCE S256. The kernel requests the exact resource in both
authorization and token requests.

The default read scope is `read`, or the first advertised scope ending in
`:read`, `/read` or `.read`. Unknown vocabularies fail closed rather than
guessing a default. Operators should configure a distinct read scope at the
server. Every other scope is an explicit checkbox; none is preselected.
Only public egress is allowed on discovery, registration, token, revocation
and MCP requests. DNS is checked and connect-pinned on every hop; the local
inference private-network allowlist does not apply. Redirects are refused.
Metadata is limited to 256 KiB and MCP results to 2 MiB, with bounded deadlines.
Tool discovery accepts at most 256 unique tool names, including pagination.

## Connect and approve
1. Choose the intended acting identity, enter the MCP URL and the agent DID,
   and select **Discover OAuth scopes**.
2. Leave only the read scope selected for read-only access. Select any
   additional scopes explicitly before **Continue to OAuth**.
3. Complete the provider's authorization. Return in the same browser and
   acting identity within ten minutes. The kernel claims state once, exchanges
   the code with its sealed verifier, and discovers tools. Callback failure
   requires restarting the flow; state cannot be replayed.
4. Review **Requested scopes**, **Read tools** and **Write / unclassified
   tools**, including each normalized `readOnlyHint`. Only literal `true` is
   a read hint; absent hints are treated as false. Read tools start selected.
   Write tools start unchecked and cannot be selected under read-only scopes.
5. Select **Approve selected tools**. Until this second approval, the agent
   cannot invoke any tool, even though OAuth has succeeded.

Hints are the server's declarations, not proof that the server behaves safely.
Approval binds the server URL, selected agent, scopes, exact tool names and
their flags. Added/unselected tools are never implicitly approved. Reconnect
and review again to change the scope or tool approval.

## Agent invocation and live grants
The person separately issues the agent a live `remote-mcp:read` delegation
grant through the existing agent grant UI/API. Writes additionally require
`remote-mcp:write`. Both grants must be issued by the connection's owner and
cover that owner's DID in their audience. Approval does not automatically
create or widen a delegation grant.

The authenticated agent calls `POST /connections/api/upstreams/mcp/call` with
`{ ownerDid, id, name, arguments }`. It authenticates as itself, not with an
acting-as/acting-for selector. `id` is the non-secret connection ID from the
management view. Each call checks the current agent identity, live scoped
grant, connection owner standing, approval and kernel-only custody. It checks
again after refresh and immediately before MCP egress. Unapproved names and
writes under a read-only approval return 403 regardless of the server's own
enforcement. Results contain no provider headers or tokens; token echoes and
provider exceptions are refused.

Tokens, refresh tokens, verifier and pending OAuth state live only in immutable,
signed, encrypted `external-mcp-key` vault fields. The existing connector
registry holds only field references and loader provenance. Generic vault
fetch/export/renewal cannot release these private fields. Refresh replaces
custody atomically with compare-and-swap, retaining signed lifecycle history;
a late refresh or callback cannot resurrect a revoked connection. No token
is installed in exec, environment variables, plugin configuration or git tools.
Tier 1 custody is not supported by this outbound client.

## Revoke and operations
Select **Revoke connection** under the same acting identity. Local custody
revocation and a signed tombstone commit before optional RFC 7009 revocation
requests. Missing/unavailable server revocation does not restore local
authority. Registry and signed history are retained; no rows are deleted.
New calls immediately fail. Already-admitted network exchanges may finish;
revocation cannot undo a tool that the remote server already executed.

Use the kernel's canonical `APP_URL` for callback registration; request Host
and forwarded headers never select a redirect URI. Production callbacks
require HTTPS; local kernel development permits `http://localhost`.
The pending flow and approval belong to one owner/server/agent tuple.
Restarting a flow replaces that tuple's local custody and approval.
Per-process admission uses the shared external-MCP member/app rate budgets
and in-flight cap; it is not a distributed quota.

## Signed call records
After live authorization and before MCP egress, each agent invocation commits
a node-signed `connector.external-mcp` requested record in the existing
attestation ledger (`contextType: remote-mcp`, `contextId: connection ID`).
An outcome record shares its generated `requestId`. Both carry `agentDid`,
`actingForDid` (the personal or organization connection owner), live `grantId`,
`readGrantId`, `connectionId`, `connectionName` (the registered OAuth client
name), credential-free `server` URL, `tool`, original JSON `arguments` and
`occurredAt`. Arguments are the agent's request, not a redacted summary:
do not supply credentials in them. Known custody-token echoes are refused
before recording. Headers, tokens, verifier/state and provider exceptions
are never copied into the record.

Outcomes add `outcome` (`succeeded`, `tool-error` or `unavailable`), HTTP `status`,
`responseHash` (lowercase SHA-256), `responseSize` (bytes) and `responseComplete`.
The digest covers the exact fetched MCP response-body bytes, before UTF-8
decoding or JSON parsing, not a reserialization. For SSE it covers all bytes
through the matching terminal event delimiter, including preceding events;
later traffic is excluded regardless of network chunk boundaries. HTTP transfer
framing and headers are excluded. A partial/oversized/failed stream is explicitly
incomplete; no tool-call HTTP response means null hash/status and zero size.
Only digest and size are retained, never response content.

Signing or storage failure returns 503: a requested-record failure prevents
egress, and an outcome-record failure withholds the result. No automatic replay
occurs. As with GitHub audit pairs, a failed outcome write cannot undo a tool
already executed by the remote server; an unmatched request is not proof of
non-execution. Authorization refusals before admission write no call record.
Read records through `GET /auth/api/attestations` with `subject_did` equal to
the owner and `type=connector.external-mcp`, matching `contextType`/`contextId`
and `requestId`.

Tests use only a local OAuth MCP fixture with generated ephemeral credentials.
They do not contact the first consumer or any third-party account.
Consumer-specific views are separate features.

## Witness an outside event log
An organization owner/admin registers an adapter declaration with
`POST /connections/api/upstreams/mcp` using `action: "register-event-log"`,
the connection `id`, and an `adapter` matching the connections spec.
The connection must belong to the selected acting organization, and its
agent must have a live read grant and explicit read-only tool approval.
Personal context is refused; it never borrows an organization or node signer.
Provision the existing group-key custody rail with purpose
`connector.event-log.observe`, subject the observing organization, grantee
the configured node. The key must match that organization's public key.
Missing, revoked, expired, ambiguous or mismatched custody fails closed.

The adapter supplies the versioned ID, exact tool, event-array and metadata
paths, source-type mapping, ordered hash-selection paths, and optional
pagination cursor paths. This is a declarative adapter boundary; there is no
provider-specific vocabulary or hashing rule in the kernel. Field paths and
type names are declaration metadata, never places to embed business values.
The tool must support a complete, stable oldest-first snapshot from empty
arguments; pagination passes only its cursor. Adapters for filtered, text-only
or incremental-only logs must expose that snapshot contract before registering.
Each poll is limited to 100 pages and 10,000 events; a budget, transport or
validation failure writes no observations or deletion claim.

Every ten minutes, `/api/cron/connector-event-log` reuses the approved remote
client and its live grants, credential custody and egress restrictions.
New source events become metadata-only unilateral `connector.event-log.witnessed`
attestations signed with the observing org's actual key. Their assertion is
**observed**, with observation time, source ID/type/time, mapped type and
SHA-256 content hash. The hash covers canonical JSON of the ordered selected
values array. Business values, cursors and original authors are not retained;
no source-author signature or bilateral claim is invented.

The immutable registration and every observation/divergence share a stream
`contextId`. Each row signs its predecessor ID and hash and projects the ID
into the existing `prev_event_ref`. Identical snapshots dedupe. A changed,
reordered or missing historical event appends a signed
`connector.event-log.diverged` record with expected/observed hashes and the
source ID. Repeated identical divergence snapshots dedupe. Ingestion pauses
until the original witnessed prefix is restored; it never overwrites or
deletes history. Concurrent polls compare their pre-fetch chain head before
committing, so a stale snapshot cannot create a false divergence.
Existing-chain signatures and predecessor hashes are checked before polling.
A signer rotation requires preserving/verifying old-key history before this
stream can resume; the observer fails closed rather than silently re-signing.

Read the retained records through the existing owner-gated
`POST /connections/api/upstreams/mcp` with
`{ action: "event-log-records", contextId }`. This returns newest-first
`records` (up to 100) and `nextBefore`; pass that cursor as `before` to read
older history. No signer custody or live source connection is needed to read
retained history. Personal context cannot read an organization's stream.
This avoids the legacy generic attestation list's NULL-status filtering;
it does not change that surface's existing metadata visibility semantics.
The cron response contains only aggregate counters. Registration
is idempotent for the identical declaration; a changed declaration is refused.
Revoke the underlying connection or read grant to stop polling without
removing history.

See the [connections spec](../apps/kernel/api-spec/connections.yaml) for the
management action bodies and response/error contract.
