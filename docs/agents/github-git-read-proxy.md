# Agent GitHub access through the kernel

The box talks to its loopback passthrough; only the kernel talks to GitHub.
The local passthrough is a messenger, never a principal.
Agent GitHub tokens require both live app consent and a live credential-bound grant.
GitHub's selected credential is the permission set: a labelled fine-grained PAT,
an accepted employee's connection, or the serving org's App installation.
There are no proxy-side repository or operation permission lists. Different
PAT permissions require a separate PAT; installations retain GitHub's own
repository/permission selection. GitHub's production environment reviewer
remains the production gate.

No GitHub token, deploy key, credential helper or `gh auth login` belongs on
the agent box. The kernel mints short-lived GitHub-scoped Imajin `app+jwt`
tokens, proving the agent DID. The plugin supplies them privately to the
passthrough per request; ordinary gh/git processes receive no credential.
Routing setup alone does not provide authentication.
The private plugin channel serves ordinary DM turns as well as wake turns.

## Organization installation (operator workstation only)

An organization baseline uses a GitHub App installation, not an employee's
PAT. Install the App on the GitHub organization with the repositories and
permissions the organization chooses. GitHub interprets those permissions;
the kernel does not maintain another repository or operation permission list.
One connector slot holds one installation. A different installation needs a
different slot.

The custody API is `POST /github/api/installations`. Use a directly
authenticated human owner/admin session **acting as the organization** via
`X-Acting-As`, with access to the `github` service. The personal session DID
is the countersigner, not the credential owner. Personal context, agents,
service tokens and ordinary members cannot load an organization installation.
On `/auth/connectors/github`, select the organization in the identity
switcher, select or add the intended connection slot, then fill in **App ID**,
**Installation ID** and **App private key (PEM)** under **GitHub App
installation**. Select **Connect GitHub App installation**. The key is
write-only and cleared after every submission or slot/identity change.
The page resolves the selected identity's scope before mounting org controls,
then checks live human org-admin authority. Personal, agent and presence
contexts use the personal connector path without org installation reads or
an org-admin alert. Actual org status/permission failures stay visible;
they never select personal OAuth as a fallback.
After connection, select the desired connector scopes and **Save connector
scopes**; use **Disconnect installation** to withdraw that slot's custody.
The API below is the equivalent operator-workstation automation path.

Submit JSON `{ "slot": "work", "appId": "...", "installationId": "...",
"privateKeyPem": "..." }`. Supply the values securely from the workstation's
secret manager as process environment variables, never as literals, command
arguments, files or shell traces. With `KERNEL_URL`, `IMAJIN_OPERATOR_COOKIE`,
`IMAJIN_ORG_DID`, `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID` and
`GITHUB_APP_PRIVATE_KEY` already supplied securely:

```sh
python3 -c 'import json,os; print(json.dumps({"slot":"work","appId":os.environ["GITHUB_APP_ID"],"installationId":os.environ["GITHUB_INSTALLATION_ID"],"privateKeyPem":os.environ["GITHUB_APP_PRIVATE_KEY"]}))' |
  curl --fail-with-body --silent --show-error \
    --config <(printf 'cookie = "%s"\n' "$IMAJIN_OPERATOR_COOKIE") \
    -H "X-Acting-As: ${IMAJIN_ORG_DID}" \
    -H 'Content-Type: application/json' --data-binary @- \
    "${KERNEL_URL}/github/api/installations"
unset GITHUB_APP_PRIVATE_KEY
```

A successful response is HTTP 201 with only `slot` and
`audienceDid: "did:imajin:github-installation:work"`. The kernel verifies
that the App controls the live organization installation, then seals its
credentials in that owner's slot. Complete any pending vault custody approval
through the existing approval rail. Short-lived installation tokens are
minted inside the kernel, coalesced on a cold cache and refreshed five minutes
before expiry. Every use checks live slot state and vault custody before
consulting the cache. Neither App credentials nor installation tokens reach
the box.

Enable the desired connector scope using the existing
`POST /github/api/scope-manifest?slot=work`, acting as the org, with
`{ "scopes": ["github:read"] }`. The installation is a read-only baseline;
writes use the employee's own connection. Then issue a normal
`POST /auth/api/grants` delegation while acting as the org, with the agent
DID, the GitHub capability and exactly this credential audience:
`{ "type": "dids", "values": ["did:imajin:github-installation:work"] }`.
Any `connectionPins.github` must name that same slot.

## Employee-first layering

### OAuth workflow permission

Both authorization-code and device flows request GitHub `repo workflow`.
Existing repo-only connections remain usable; reconnect and approve the added
permission before pushing changes under `.github/workflows/`. The connector
card's `oauthWorkflowPermission` reports `granted` or `missing` from GitHub's
recorded token-response scope, `unknown` when metadata is absent/unavailable,
and null without a usable OAuth bundle. The warning is advisory, never an
inferred Imajin grant or proof that requested scope was granted. PAT and
organization App permissions are unchanged. See the
[GitHub spec](https://jin.imajin.ai/github/api/spec).

### Credential layering

An org agent's accepted, stored employee binding determines the employee;
the JWT's registrant and caller-supplied identities cannot substitute another
person. The employee separately grants their own connection using audience
`did:imajin:github-connection:primary` (OAuth), or an explicit
`did:imajin:github-pat:LABEL` binding. Existing personal PAT bindings retain
their behavior. The agent JWT and its live app consent must intersect the
delegation's GitHub capabilities.

Without selectors, the proxy uses the bound employee connection first,
then the serving org's installation only if the employee has no credential
or GitHub explicitly refuses it with HTTP 401, 403 or 404. A read-only
GraphQL query can also fall through after HTTP 200 when every error is
`FORBIDDEN`, `NOT_FOUND`, or the "Resource not accessible" family, and
no top-level field returned data (null fields are not returned data).
With no employee
grant it goes directly to the org installation. No other employee, personal
primary credential, provisioning App or unrelated org is a fallback.
Multiple choices within either layer still require an explicit selector.

`X-Imajin-Grant-Id` pins exactly one existing grant: denial never falls
through to another layer. `X-Acting-For` similarly narrows the owner. A
selector never creates authority. Each attempt records `layer` as
`employee-connection` or `org-installation`, with owner, actor, grant and slot
identifiers but no credential material. REST reads now also produce signed
`github.read` records; attempted writes retain `github.write`.
The signed `fallback` field is `none` for an initial or pinned attempt,
`replayed-org` for an org attempt after a safe employee denial, or
`skipped-size` when body size prevented fallback.

The kernel never retries a successful response, HTTP 429, server/network
failure, audit failure or partial GraphQL success. Any top-level field with
non-null data prevents replay, even an empty array. GraphQL mutations,
subscriptions and ambiguous documents are never replayed, even for a
permission-shaped error; when in doubt, the employee response is preserved.
Automatic layering buffers request bodies only up to 8 MiB. Above that
budget the request streams to the employee unchanged, with no org retry;
the employee's response status and body are preserved and carry
`X-Imajin-Fallback: skipped-size` through the loopback passthrough. Pin the
org grant explicitly when a larger operation must use the org installation.
These are retry-safety limits, not GitHub permission overrides.

Revoke an org installation through the existing
`POST /github/api/disconnect?slot=work`; permanent slot removal also withdraws
its custody. Employee removal/suspension invalidates both layers through the
existing employee-binding/revocation rail on the next request. Cached
installation tokens never bypass these checks. In-flight transfers retain
the existing bounded-transfer semantics.

### Layering verification

The CLI fixture test
`pnpm exec vitest run apps/kernel/src/lib/github/__tests__/org-layers-cli.test.ts --reporter=verbose`
runs real `gh api` processes through a real loopback passthrough and kernel
HTTP route, using synthetic authority and GitHub responses. It proves
transport, attempt order, grant pinning, signed layer metadata and secret-free
output; it is not proof of a deployed GitHub installation.

After merge and operator setup of the plugin channel below, on
`ryan-artifact-jin` use the existing git rewrite.
These command checks are operator-seat proof, not CI; do not
hand-supply a JWT to simulate ordinary-turn delivery. With no employee GitHub grant,
`git -c credential.helper= ls-remote https://github.com/artifactadsinc/artifactagent.git HEAD`
must succeed and the corresponding kernel record must name
`layer: org-installation`. After Ryan grants his own OAuth connection,
`git -c credential.helper= ls-remote https://github.com/ima-jin/imajin-ai.git HEAD`
must succeed through `employee-connection` while a pin to the Artifact org
installation is refused by GitHub if that installation cannot see the repo.
Repeat an org-only read to observe employee refusal followed by the org
layer. Pin each grant in turn; verify there is no fallback for either pin.
Read a repository neither layer can access and expect refusal, then revoke
the org grant and remove the employee through the normal admin rail and
expect the next call to fail before upstream access. Inspect the signed
records and `.git/config` for credential absence. Installation and grant
creation are operator actions, not automated verification.

## Add a second PAT (operator workstation only)

Create a fine-grained PAT in GitHub with the intended repositories and
permissions. For example, give one agent a write PAT and another a read-only
PAT. GitHub, not the kernel, decides which operations each permits.

On the operator workstation, open `/auth/connectors/github` in the intended
personal or authorized organization identity. Under **Add a fine-grained PAT**,
enter a distinct **PAT label** and the masked **Fine-grained token**, then
**Seal PAT**. The token clears immediately on submission and every outcome.
Only a direct human owner context can use these controls; agent/delegated callers
and unauthorized org members are refused. Switching identity clears old results.
The page lists only sealed labels and audience DIDs, never credential values;
the `/auth/agents` credential picker discovers the same labels.

**Remove** requires confirmation because it withdraws all credentials and grants
in that GitHub slot, including OAuth if shared. Prefer a separate named slot.
Named removal retains signed history under a tombstone and permits explicit
fresh name reuse without copying credentials or grants; Primary only disconnects.
Previously removed legacy names remain spent. The
[GitHub spec](https://jin.imajin.ai/github/api/spec) owns the custody/listing contract.

Using a directly authenticated human kernel session, send
`POST /github/api/pats` with JSON fields `label` and `token`. Labels use 1–64
lowercase letters, numbers, hyphens or underscores, starting with a letter or
number. `writer` and `reader` are two independent labels. This route seals
each credential under the verified personal or acting-as-org owner DID using
the existing vault custody rail. It returns only `label` and `audienceDid`.
Complete any existing vault custody approval before use.

For automation **on the operator workstation**, obtain the PAT from your
secret manager into a process environment variable first. Never paste it
into a command, file, trace or shell history. With `KERNEL_URL`,
`IMAJIN_OPERATOR_COOKIE` and `GITHUB_PAT_TO_SEAL` supplied securely, pipe the
JSON over stdin, not command arguments:

```sh
python3 -c 'import json,os; print(json.dumps({"label":"reader","token":os.environ["GITHUB_PAT_TO_SEAL"]}))' |
  curl --fail-with-body --silent --show-error \
    --config <(printf 'cookie = "%s"\n' "$IMAJIN_OPERATOR_COOKIE") \
    -H 'Content-Type: application/json' --data-binary @- \
    "${KERNEL_URL}/github/api/pats"
unset GITHUB_PAT_TO_SEAL
```

Do not use verbose HTTP logging. For an organization, supply the existing
verified `X-Acting-As` organization selector from the operator's session.
Do not run this custody command on an agent box.

## Bind one agent grant to one PAT

On `/auth/agents`, first-grant and capability-addition forms show **Granting as**
with the verified personal/org grantor. Selecting a GitHub capability requires
an explicit available **GitHub credential audience**, even with one option.
The form sends exactly one audience DID and matching `connectionPins.github`;
missing or unavailable choices never become `all`. Personal OAuth/PAT options
come from that personal owner; acting-org App installations come from that org.
Collapsed grant cards display the audience and pin, and connector grant links
open the matching card. Installation grants are the read baseline, not a write
credential.

The exact credential audience is authoritative. Issuance and capability updates
refuse a conflicting GitHub pin with HTTP 400, without changing audience, kind,
scopes or expiry. Existing mismatches show **Use audience slot** on the grant:
the verified owner can repair just the pin through the signed update rail when
the audience slot is connected under that owner. Revoked/pending grants or
missing capabilities cannot use repair to restore authority. To select a
different credential, issue a new credential-bound grant; ambiguous/unbound
audiences require reissuance, never a guessed OAuth/PAT/installation binding.

Connector slots name their provider kind and own server-captured `accountLogin`
or `installationId`, not an inferred email. Legacy connected OAuth with no login
shows **login unknown — reconnect to label**; installations retain their own
fallback label. Reads never fetch a provider profile or unseal a credential.
New slots require a label; default labels may prefill from that slot's login
without replacing custom text. Each slot lists only the verified owner's live
explicit pin/connection-audience references, with agent name/DID, capabilities,
expiry and grant link. Remove/disconnect refreshes references before confirmation,
names the affected grants and retains existing corpus-source warnings. Cancel
sends no mutation; read failure or owner mismatch refuses rather than silently
disconnecting. References are metadata, not a new grant or a primary fallback.

Use the existing human-issued delegation rail (`POST /auth/api/grants`).
Set `agentDid` to the agent, include `github:write` (or `github:read`) in
`capabilities`, and set the audience to exactly one PAT DID:

```json
{
  "agentDid": "did:imajin:writer-agent",
  "capabilities": ["github:write"],
  "audience": {
    "type": "dids",
    "values": ["did:imajin:github-pat:writer"]
  }
}
```

Issue the other agent a grant naming `did:imajin:github-pat:reader`.
The PAT label is resolved **inside the granting owner's vault namespace**.
It is a credential binding, not a repository list. `all`, the old connector
DID, multiple PAT DIDs, or a missing binding do not select a credential.
Existing agents using unbound read grants must be explicitly rebound; the
proxy does not silently borrow the owner's primary PAT or OAuth credential.

The JWT and its live `app.authorized` consent must intersect the grant on
`github:read` or `github:write`. Both use the same PAT lookup for reads,
pushes, REST and GraphQL. A read-only PAT can reach a write endpoint and
receive GitHub's own 403. There is no kernel permission override.

The existing grants revoke action (whole grant or capability) stops the next
call, including pack upload after advertisement. No cached authorization decision
replaces these live checks; plugin and installation-token caches are separate.
If multiple live bindings match, select one with `X-Imajin-Grant-Id`.
`X-Acting-For` can additionally narrow the granting owner. Neither selector
creates authority or overrides a consent-bound owner.

### Route and protocol regression checks

From the repository root, run:

```sh
pnpm exec vitest run apps/kernel/src/lib/github/__tests__/write-proxy.integration.test.ts apps/kernel/src/lib/github/__tests__/git-http.test.ts apps/kernel/src/lib/github/__tests__/api-http.test.ts apps/kernel/src/lib/github/__tests__/git-cli.test.ts apps/kernel/src/lib/github/__tests__/api-cli.test.ts
```

The integration matrix exercises the real route, authority, PAT lookup, audit
and transport code for push discovery/upload, REST PR creation/comments and
GraphQL enqueue. Storage, grant introspection and signing are boundary doubles;
GitHub fixtures decide success versus a read-only PAT's 403. Tests assert the
agent DID, grant ID, PAT label, repository and operation in signed-record inputs,
and refusal before custody/upstream access after revocation. Transport regressions
cover raw/base64/Basic credential reflections across chunks and short fragmented
responses completing without a stall.

The CLI tests run stock git and gh through the loopback and kernel HTTP boundaries
with synthetic GitHub responses and plugin-only credential delivery. They do not
prove deployed credentials or permissions. No GitHub PAT or Imajin JWT is supplied
to those CLI processes. Perform live checks only after merge with operator-created
grants and the installed private plugin channel; never hand a JWT to gh/git.

## One-time box setup for stock gh and git

Box setup installs local routing; operator grants and agent self-consent remain required.
On a Debian box already running agent-mode passthrough at `127.0.0.1:8787`,
from the trusted release checkout, run one step (substitute the agent's Unix user):

```sh
sudo bash deploy/github-box/setup.sh AGENT_UNIX_USER
```

Requires stock **gh 2.107.0**, Node, OpenSSL, git, `ca-certificates`, systemd
and the existing `imajin-infer` service account. The script generates per-box
TLS material locally (private key `root:imajin-infer`, mode 0640), trusts its
public certificate, and enables `imajin-github-box.service` at `127.0.0.2:443`.
The setup records the agent's numeric UID in root-owned
`/etc/imajin/github-box/agent-uid`. It also atomically writes root-owned
`/etc/imajin/github-box/channel.json` (group `imajin-infer`, mode 0640),
with port 8789 and `pluginUid = agentUid = id -u AGENT_UNIX_USER`. It resolves
`bridgeUid` from `systemctl show -p User --value infer-passthrough.service`
and that user's numeric UID. If the installed unit/user cannot be resolved,
setup refuses before installation; supply `--bridge-uid UID` explicitly
instead of guessing. The service account must be able to read the file
through the existing `imajin-infer` group.
Reruns preserve an identical channel file; differing or malformed contents
are refused unless `--replace` is supplied. Existing symlinks (including
parent directories) are refused, even with `--replace`.

Setup installs this runbook at
`/usr/share/imajin/docs/github-git-read-proxy.md` (root-owned, mode 0644),
outside both updaters' replacement paths and readable by the agent without
GitHub access. It prints numbered remaining steps: operator connection and
grant binding, agent self-consent, then a `githubLocalChannel` block with
this box's port and passthrough UID filled in. Grant fields must come from
the live grant; setup does not write plugin configuration or create authority.
After configuring it, restart the plugin (which owns the listener on 8789)
and `infer-passthrough.service` (which reads channel.json at startup and
continues listening on 8787). Setup does not restart or modify inference.

Before forwarding each request, the TLS
bridge checks the exact reverse established IPv4 loopback socket tuple in
Linux's `/proc/net/tcp` against that UID. Other local users are refused with
403; absent/unreadable/ambiguous peer evidence is a refusal, never permission.

That listener has exactly one destination: `127.0.0.1:8787`. It never stores
credentials or calls GitHub. REST and GraphQL still use the kernel's existing
`/github/proxy/` route; git still uses `/github/git/`.

Stock gh 2.107.0 supports `gh config set api_host 127.0.0.2 --host github.com`.
Unlike changing `GH_HOST` to an enterprise host, this preserves normal
`github.com` remotes, repository arguments, node IDs and returned PR URLs.
Its high-level client rejects a scheme or port in `api_host`, so HTTPS on
443 is required. REST arrives at `/repos/...` (not `/api/v3/repos/...`), and
GraphQL at `/graphql`; the bridge also accepts the existing GHES-shaped
`/api/v3/...` and `/api/graphql` paths. No gh wrapper or `gh auth login` is used.
The bridge is intentionally not an HTTP CONNECT proxy.

Setup installs system git URL rewrites for HTTPS and both SSH spellings of
`github.com` into `https://127.0.0.2/github/git/`, with an empty credential
helper for that destination. Keep repository URLs `.git`-suffixed. Remove
conflicting older *user/repository* rewrites (especially the old :8787 HTTP
rewrite) before rollout; `git config --show-origin --get-regexp
'url.*insteadOf|credential.*helper'` shows non-secret routing. Do not inspect
extraHeader values or use verbose HTTP traces. A process with a custom
`GH_CONFIG_DIR` must apply the same non-secret `api_host` setting there.

The independent TLS unit, certificate, user gh routing and system git rewrites
live outside both passthrough updaters' replaced unit/drop-in/current paths.
Normal updates retain them, including same-SHA updates and rollback. Re-run
the setup step from a trusted release to update the bridge and renew its
certificate before expiration (one-year certificate, renewed within 30 days).
It does not alter either updater's release pin or the inference service.
A stopped passthrough, untrusted/expired certificate, missing plugin token, missing
grant or unavailable PAT binding fails; no request is retried at github.com.
This is routing, not a host firewall: an operator explicitly removing this
configuration or making a direct request is outside this transport contract.

## Runtime credentials (Imajin only, never a GitHub token)

### Auth gates and mint contract

`POST /auth/api/apps/token` accepts the existing app proof-of-possession
fields, with `appDid = principalDid = agent DID`, one explicit
`scope: "github:read"` or `"github:write"`, and this non-secret selection:

```json
{
  "github": {
    "grantId": "grant-selected-by-the-agent",
    "ownerDid": "did:imajin:credential-owner",
    "audienceDid": "did:imajin:github-connection:primary"
  }
}
```

The request includes a random nonce (at least 16 characters), fresh ISO
timestamp (within 60 seconds) and the agent's Ed25519 signature. Sign the
UTF-8 JSON serialization of this exact array, with no spaces:
`["github-agent-token:v1", appDid, principalDid, nonce, timestamp, scope, null, github.grantId, github.ownerDid, github.audienceDid]`.
The null is the omitted JWT `aud`; the kernel fixes it to `imajin:apps`.
Do not send an `aud` override, human cookie or `X-Acting-As`. Personal and
org-agent requests both authenticate as the agent itself, not the human's
session DID. Org ownership comes from the live stored employee/org binding.

The kernel intersects the requested scope with live self-context
`app.authorized` consent and the exact grant's active capabilities, using
the shared `introspectGrant` gate. Credential audiences must name exactly
one OAuth connection, labelled PAT or org installation; `connectionPins.github`
must match its slot. Org agents can use only their bound employee connection
or serving org installation. Installation mints refuse `github:write`.
The selected credential, not a new proxy allowlist, determines GitHub's
repository permissions.

Success is HTTP 200 `{ token, expiresIn, scopes }`, `Cache-Control: no-store`.
`scopes` contains only the requested scope. TTL is at most 600 seconds,
bounded also by grant and consent expiry. The signed `github_grant` claim
binds the exact grant, owner and credential audience. Proxy requests recheck
live consent, grant and pins on every use; conflicting owner/grant headers,
a changed audience, or revocation refuses without selecting another grant.
These explicitly bound tokens do not fall through to another credential.
The legacy unbound-token layering policy above is unchanged.

Refusals are value-free error identifiers. HTTP 400 returns
`github_selection_invalid` for malformed selectors or `github_request_invalid`
for a non-self principal/non-GitHub scope. HTTP 403 distinguishes:
`github_consent_missing`, `github_consent_revoked`, `github_consent_expired`,
`github_consent_narrowed`, `github_consent_owner_mismatch`,
`github_grant_missing` (also a foreign agent's grant), `github_grant_revoked`,
`github_grant_expired`, `github_owner_mismatch`, `github_audience_mismatch`,
`github_pin_mismatch`, `github_capability_denied`, `github_installation_read_only`,
`github_agent_inactive`, `github_agent_binding_inactive`,
`github_token_audience_mismatch`, and `github_acting_as_refused`.
An agent mint without a selection returns `github_selection_required`.
Bad PoP or freshness still uses the existing HTTP 401 contract. Failed
storage/signing is never permission. No upstream error or credential is
included in a refusal.

### Automatic registration and existing agents

`AGENT_APP_SCOPES` declares inference plus `github:read` / `github:write`.
New automatic agents receive self-context consent for those scopes, but
that consent alone grants no GitHub credential access. Default/no-scope
tokens omit GitHub; the inference producer continues requesting only
`infer:completions`.

Run the existing `scripts/backfill-agent-apps.ts` through its documented
server credential-loading path for historical agents. It extends only
provably automatic internal registrations with the reserved callback and
matching `registry.app.registered` provenance, and attests the declaration
change. It never rewrites a live consent or resurrects expired/revoked consent.
Historical inference-only or explicitly narrowed consent requires fresh
consent through the normal authorization rail before GitHub minting.
Hand-made registrations remain authoritative. No schema change or new
credential storage is needed.

### Producers and the private local channel

The plugin's `src/inference-auth.ts` / `AgentInferenceAuth` is inference-only.
The separate `src/github-auth.ts` / `AgentGithubAuth.credential(agentId, request)`
accepts a GitHub scope and the grant/owner/audience selection above. It
caches only in process memory, isolates agent identity, acting context,
scope and credential binding, coalesces concurrent mints, and refreshes
60 seconds before expiry. Identity rotation and explicit cache invalidation
prevent reuse. A failed refresh never returns a stale token.

The passthrough is a **messenger, never a principal**. It asks the plugin for
the configured agent's current credential for every GitHub request, then
attaches it only to the kernel-bound Authorization header. It never owns an
agent key, mints, derives, persists or caches a GitHub credential. It ignores
incoming Authorization, including a legacy `hosts.yml` `oauth_token: default`
placeholder: that string is inert gh startup compatibility, not authority,
and need not be replaced. Stock gh may require this non-secret sentinel to
pass its login preflight. No `gh auth login`, keyring entry or real token in
hosts.yml/git config is required.

The opt-in plugin `githubLocalChannel` configuration is non-secret. It binds
one OS-user/agent boundary to one explicit kernel grant; it is not a
caller-selected agent registry. Run the plugin as that agent's OS user.
For example (substitute real numeric UIDs and existing grant metadata):

```json
{
  "githubLocalChannel": {
    "port": 8789,
    "passthroughUid": 991,
    "agentId": "main",
    "github": {
      "scope": "github:write",
      "grantId": "grant-selected-by-the-agent",
      "ownerDid": "did:imajin:credential-owner",
      "audienceDid": "did:imajin:github-connection:primary"
    }
  }
}
```

The plugin listens only on `127.0.0.1`, inside its service lifecycle, and
accepts only `POST /github-credential` with an empty body (`Content-Length: 0`)
from the configured passthrough UID. Linux kernel socket UID evidence, not
an HTTP header or bearer secret, authenticates this local channel. Only the
plugin's existing `AgentGithubAuth` cache mints/refreshes. Stopping/replacing
the plugin closes the listener and clears its cache. A pending mint cannot
publish a credential after disposal. No tool or gateway RPC returns it.

`setup.sh` writes root-owned `/etc/imajin/github-box/channel.json`, mode 0640
with group `imajin-infer`, containing this non-secret configuration
(example UIDs only):

```json
{ "port": 8789, "pluginUid": 1000, "agentUid": 1000, "bridgeUid": 991 }
```

This default file lives outside both updaters' replacement paths, so managed
upgrades preserve the channel without service drop-ins. For a separately
managed deployment, `INFER_PROXY_GITHUB_CHANNEL_CONFIG` may name another
non-secret configuration file; it never contains a token.

`pluginUid` must equal `agentUid`; `bridgeUid` is the dedicated trusted
passthrough/TLS service account (`imajin-infer` on agent boxes; use actual
`id -u` results). That service UID must have no unrelated users/processes.
The passthrough checks each direct GitHub caller's socket UID (agent or
trusted TLS service), and checks the plugin listener's UID before sending
the token request. Thus a different local user cannot bypass the TLS gate
by calling 8787 or obtain a token from the plugin channel. Root and processes
already controlling either trusted UID are outside the isolation boundary,
as with Unix peer credentials. One OS user cannot isolate multiple mutually
untrusted agents: use separate user/service instances for those.

This is a Linux-only equivalent peer-credential gate: all three processes
must share the host network namespace and be able to read `/proc/net/tcp`.
No UID evidence, no configured channel, a stopped plugin, invalid/expired
token, timeout or mint refusal yields a value-free 401 at the passthrough,
with no kernel request, caller-token fallback, alternate mint or retry.
The bounded, no-store channel response lives only in request-local memory.
Kernel denials are not retried by the messenger. Explicitly grant-bound
tokens cannot silently fall back to the org installation; selecting that
independent read grant is an operator configuration change, not a retry.

There is **no producer for `IMAJIN_AGENT_TOKEN` in ordinary exec**. No wrapper
or environment injection is involved. Wake paths still remove inherited
tokens. Do not copy an inference JWT into gh, populate serialized tool
parameters/exec env maps, enable `github_identity_settings`, use native
GitHub login, or persist a JWT in config, logs, files or a gateway environment.
Existing api_host/insteadOf routing remains the complete gh/git-side setup.

### Ordinary-turn regression evidence

The companion plugin's `src/agent-plugin.test.ts` starts the registered
service and calls its real private channel before any wake event. It uses
the real `AgentGithubAuth` producer with a synthetic kernel mint response,
checking signed grant selection, personal and acting-org contexts, employee
writes, installation reads, pre-expiry refresh and a value-free mint refusal.
No inference credential is repurposed.

`packages/openclaw-infer-passthrough/tests/github-ordinary-cli.test.ts`
runs stock `gh api user`, `gh pr list` and `git ls-remote` through the real
UID-gated TLS bridge and passthrough into a local kernel HTTP fixture.
It checks private-channel-only Authorization, next-request token replacement,
no kernel call after channel refusal, credential-free command output and
absence of token/config writes. Its `default` gh preflight sentinel is inert.
The channel and kernel are fixtures in this transport test, not deployed
authority; neither test substitutes for the operator checks below.

### Operator rollout after merge

After both kernel/passthrough and companion plugin changes merge, Jin's host
goes first, then `ryan-artifact-jin`. Configure the non-secret channel on both
services and rerun box setup to install the UID-gated TLS bridge.
Verify ordinary-turn reads, isolated
throwaway-repository writes, signed records and refusals with an empty gh
credential store containing only non-secret routing. Only after that proof
may the operator withdraw the native host login and repeat the checks.
Neither the mint/cache nor TLS setup performs that withdrawal or proves
command delivery. Never hand-supply a JWT as a substitute.

The connector device-flow OAuth scope remains `repo`. Writes touching
`.github/workflows`, or org/team reads needing `workflow` / `read:org`,
require an appropriately permissioned fine-grained PAT sealed in the kernel
and bound to the employee's grant. Do not widen OAuth scopes or put the PAT
on the box as a workaround.

## Records and verification

**The kernel is the system of record.** Every authorized proxied attempt,
API and git smart-HTTP, read and write, writes a node-signed `requested`
attestation before forwarding the proxied operation and an immutable
`outcome` attestation when the proxy obtains an HTTP response (or a
value-free transport failure).
Both name `actorDid` (agent), `ownerDid` (verified delegator), `grantId`,
`repo`, `operation`, `requestId`, layer and fallback disposition.
API reads use `github.read`, other API methods and git receive-pack use
`github.write`; git upload-pack uses `github.git.fetch`. Outcome includes
HTTP `status` and `succeeded`, `refused` or `unavailable` (null status for
an exception). HTTP 200 is transport acceptance, not a claim that every
git ref update succeeded or that the response body was fully consumed.
No new log table or mutation/deletion of historical records is used.
Signing/storage failure refuses the call; an outcome audit failure cancels
the upstream response and never triggers another credential/layer attempt.
These audit failures cannot undo a write GitHub already accepted.
Records contain no request bodies, raw query strings, credentials or errors.

The passthrough creates a random `X-Imajin-Request-Id` per request and forwards
it to the kernel. Its local diagnostic log contains only request ID and
HTTP outcome (or `disconnected`); it is not an authority or an audit ledger.
The kernel generates its own correlation ID when no valid ID is provided.

REST repository provenance comes from its path. GraphQL records include a
request hash; standard repository/PR/issue node-ID inputs are resolved with
the bound PAT for repository provenance. Non-repository operations or metadata
lookups GitHub refuses record `repo: null`, not a fabricated repository. This
metadata lookup never grants or restricts an operation.

Upstream redirects are not followed. Upstream cookies and auth challenges
are stripped, reflected credentials abort the response stream, and raw
vault/network errors are neither logged nor returned. GitHub's 403 is
preserved. Transfers are bounded to 120 seconds; revocation does not
retroactively cancel an in-flight call.

Post-merge, verify with a throwaway repository: two agents bound to separate
write/read-only PATs; push, PR create and comment via the proxy; GitHub's 403
for the read-only PAT; no-grant and next-call revoke refusal. Enqueue only
under the normal human-approved workflow, never as an automated verification
action. Inspect sanitized signed records and `.git/config` for credential
absence.
