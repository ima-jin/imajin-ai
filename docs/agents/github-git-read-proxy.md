# Agent GitHub access through the kernel

The box talks to its loopback passthrough; only the kernel talks to GitHub.
GitHub's selected credential is the permission set: a labelled fine-grained PAT,
an accepted employee's connection, or the serving org's App installation.
There are no proxy-side repository or operation permission lists. Different
PAT permissions require a separate PAT; installations retain GitHub's own
repository/permission selection. GitHub's production environment reviewer
remains the production gate.

No GitHub token, deploy key, credential helper or `gh auth login` belongs on
the agent box. Its existing runtime supplies only its short-lived Imajin
`app+jwt`, proving its agent DID. Refresh it through the normal agent runtime.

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
`{ "scopes": ["github:read"] }` (or `github:write`). Then issue a normal
`POST /auth/api/grants` delegation while acting as the org, with the agent
DID, the GitHub capability and exactly this credential audience:
`{ "type": "dids", "values": ["did:imajin:github-installation:work"] }`.
Any `connectionPins.github` must name that same slot.

## Employee-first layering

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

After merge and operator setup, on `ryan-artifact-jin` use the existing git
rewrite and runtime Imajin JWT below. With no employee GitHub grant,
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
call, including pack upload after advertisement. No token or grant is cached.
If multiple live bindings match, select one with `X-Imajin-Grant-Id`.
`X-Acting-For` can additionally narrow the granting owner. Neither selector
creates authority or overrides a consent-bound owner.

## One-time box setup for stock gh and git

On a Debian box already running agent-mode passthrough at `127.0.0.1:8787`,
from the trusted release checkout, run one step (substitute the agent's Unix user):

```sh
sudo bash deploy/github-box/setup.sh AGENT_UNIX_USER
```

Requires stock **gh 2.107.0**, Node, OpenSSL, git, `ca-certificates`, systemd
and the existing `imajin-infer` service account. The script generates per-box
TLS material locally (private key `root:imajin-infer`, mode 0640), trusts its
public certificate, and enables `imajin-github-box.service` at `127.0.0.2:443`.
REST GET/HEAD/OPTIONS also receive node-signed `github.read` attempted-operation
records (repo and operation), while existing GraphQL/write and git records
keep their current rail. Audit failure refuses the call.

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
A stopped passthrough, untrusted/expired certificate, missing JWT, missing
grant or unavailable PAT binding fails; no request is retried at github.com.
This is routing, not a host firewall: an operator explicitly removing this
configuration or making a direct request is outside this transport contract.

## Runtime credentials (Imajin only, never a GitHub token)

Ordinary-turn credential production and delivery are not implemented; routing setup alone does not authenticate gh or git.
The agent runtime supplies a fresh `IMAJIN_AGENT_TOKEN` securely. gh requires
an auth value even behind a gateway: `GH_TOKEN` below contains **only the
short-lived Imajin app+jwt**, never a PAT or GitHub OAuth credential. The
passthrough accepts its `Authorization: token` form and the kernel verifies
the signed DID, live consent and grant on every call. Nothing is written to
hosts.yml, keyring or git config except non-secret routing. Start a fresh
process with no inherited GitHub credentials or debug tracing:

```sh
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN GH_DEBUG GIT_TRACE_CURL
export GH_HOST=github.com GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1
export GH_TOKEN="${IMAJIN_AGENT_TOKEN}"
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0='http.https://127.0.0.2/github/git/.extraHeader'
export GIT_CONFIG_VALUE_0="Authorization: Bearer ${IMAJIN_AGENT_TOKEN}"
gh pr list -R ima-jin/imajin-ai
gh pr view PR_NUMBER -R ima-jin/imajin-ai
gh pr checks PR_NUMBER -R ima-jin/imajin-ai
gh issue list -R ima-jin/imajin-ai
gh issue view ISSUE_NUMBER -R ima-jin/imajin-ai --json number,title,body
gh search issues --repo ima-jin/imajin-ai
gh run list -R ima-jin/imajin-ai
gh run view RUN_ID -R ima-jin/imajin-ai
gh api repos/ima-jin/imajin-ai
gh api graphql -f query='{ viewer { login } }'
git clone https://github.com/ima-jin/imajin-ai.git
git -C imajin-ai fetch origin
# Only in an authorized throwaway repository:
git -C imajin-ai push origin HEAD:refs/heads/agent-work
unset GH_TOKEN GIT_CONFIG_VALUE_0 GIT_CONFIG_KEY_0 GIT_CONFIG_COUNT
```

`gh pr create`, `gh issue create`, `gh issue comment`, and human-approved
`gh pr merge` use the same transport; do not merge or enqueue as a verification
step. Stock high-level commands cannot inject `X-Imajin-Grant-Id` or
`X-Acting-As`. Use one unambiguous kernel binding per layer; employee-first/org
fallback is the kernel policy above, not a local credential decision. For explicit selection use `gh api
-H 'X-Imajin-Grant-Id: GRANT_ID'` (and the verified acting-as-org selector when
needed). The box never derives an owner from a username or gh login.

Legacy absolute-URL HTTP remains available without TLS: in a separate process,
unset `GH_TOKEN`, set `GH_HOST=127.0.0.1` and
`GH_ENTERPRISE_TOKEN="${IMAJIN_AGENT_TOKEN}"`, then run
`gh api http://127.0.0.1:8787/api/v3/repos/ima-jin/imajin-ai` or POST complete
GraphQL JSON to `http://127.0.0.1:8787/api/graphql --input -`.

The connector device-flow OAuth scope remains `repo`. For writes touching
`.github/workflows` or org/team reads that need `workflow`/`read:org`, use an
appropriately permissioned fine-grained PAT sealed in the kernel and bind the
agent grant to it; never widen OAuth scopes or put the PAT on the box here.

### Operator rollout after merge

Jin's host goes first: verify CLI reads and throwaway-repository writes,
attestations and refusals using an isolated empty `GH_CONFIG_DIR` carrying
only `api_host`, with no native credential access. Only after that succeeds,
remove the native `imajin-jin` GitHub login from its usual gh config/keyring
on the host, and verify again in a fresh agent process. Then repeat on
`ryan-artifact-jin`. Staff rollout is operator-owned, not performed by setup
or by the implementation run. Do not copy the native login into the gateway.

## Records and verification

Every smart-HTTP request is signed before transfer. Every API method other
than GET/HEAD/OPTIONS produces a node-signed `github.write` attempted-operation
record before the write: agent DID, owner DID, grant ID, PAT label, repository
and operation. Signing/storage failure refuses the write. Records contain no
request bodies, query-string secrets or credentials.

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
