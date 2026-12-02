# Agent GitHub access through the kernel

The box talks to its loopback passthrough; only the kernel talks to GitHub.
GitHub's fine-grained PAT is the permission set. There are no proxy-side
repository or operation permission lists. Use a separate fine-grained PAT
when an agent needs different permissions. GitHub's production environment
reviewer remains the production gate.

No GitHub token, deploy key, credential helper or `gh auth login` belongs on
the agent box. Its existing runtime supplies only its short-lived Imajin
`app+jwt`, proving its agent DID. Refresh it through the normal agent runtime.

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

## Point git at the loopback passthrough

Run `packages/openclaw-infer-passthrough` in `authMode: agent` on
`127.0.0.1:8787`, pointed at the kernel. Host-static mode does not serve
GitHub proxy routes. The passthrough forwards the calling Imajin JWT; it
does not mint credentials or fall back to direct GitHub.

The only persistent setting is a non-secret URL rewrite:

```sh
git config --global url."http://127.0.0.1:8787/github/git/".insteadOf "https://github.com/"
```

With a fresh `IMAJIN_AGENT_TOKEN` supplied securely by the agent runtime:

```sh
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0='http.http://127.0.0.1:8787/github/git/.extraHeader'
export GIT_CONFIG_VALUE_0="Authorization: Bearer ${IMAJIN_AGENT_TOKEN}"
git -c credential.helper= clone https://github.com/ima-jin/imajin-ai.git
git -C imajin-ai -c credential.helper= pull --ff-only
git -C imajin-ai -c credential.helper= push origin HEAD:refs/heads/agent-work
unset GIT_CONFIG_VALUE_0 GIT_CONFIG_KEY_0 GIT_CONFIG_COUNT
```

Use `.git`-suffixed URLs. Add a second process-only `extraHeader` value for
`X-Imajin-Grant-Id` if needed. Never persist Authorization, enable shell
tracing or enable `GIT_TRACE_CURL`.

## Point gh at the passthrough

Stock `gh` does not accept an HTTP origin in `GH_HOST`; use its supported
absolute-URL `gh api` interface for loopback HTTP. `GH_ENTERPRISE_TOKEN` below
is the **Imajin JWT**, not a GitHub credential. Do not run `gh auth login`.
Use a fresh process with no inherited `GH_TOKEN` or `GITHUB_TOKEN`:

```sh
unset GH_TOKEN GITHUB_TOKEN GITHUB_ENTERPRISE_TOKEN
export GH_HOST=127.0.0.1
export GH_ENTERPRISE_TOKEN="${IMAJIN_AGENT_TOKEN}"
export GH_PROMPT_DISABLED=1
export IMAJIN_GITHUB_API=http://127.0.0.1:8787/api/v3
gh api "${IMAJIN_GITHUB_API}/repos/ima-jin/imajin-ai/pulls" \
  -X POST -f title='Agent change' -f head=agent-work -f base=main
gh api "${IMAJIN_GITHUB_API}/repos/ima-jin/imajin-ai/issues/PR_NUMBER/comments" \
  -X POST -f body='Ready for review'
unset GH_ENTERPRISE_TOKEN
```

For GraphQL use `gh api http://127.0.0.1:8787/api/graphql --input -` with the
complete `{ "query": "...", "variables": { ... } }` JSON on stdin. For example,
an authorized operator workflow can request `enqueuePullRequest` with
`variables.input.pullRequestId`; this runbook does not bypass reviews or
instruct verification to merge a live PR. Pass `-H 'X-Imajin-Grant-Id: GRANT_ID'`
when selecting among bindings. High-level `gh pr` commands do not support
this loopback-HTTP configuration; their API equivalents above do.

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
