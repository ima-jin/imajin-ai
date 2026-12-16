# Agent GitHub access through the kernel

The box talks to its loopback passthrough; only the kernel talks to GitHub.
GitHub's fine-grained PAT is the permission set. There are no proxy-side
repository or operation permission lists. Use a separate fine-grained PAT
when an agent needs different permissions. GitHub's production environment
reviewer remains the production gate.

No GitHub token, deploy key, credential helper or `gh auth login` belongs on
the agent box. Its existing runtime supplies only its short-lived Imajin
`app+jwt`, proving its agent DID. Refresh it through the normal agent runtime.

<!-- Organization installation and employee-first layering: implementation in progress. -->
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
`X-Acting-As`. Use one unambiguous kernel binding; employee-first/org fallback
is #3607, not a local credential decision. For explicit selection use `gh api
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
