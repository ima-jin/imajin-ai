# On-demand Hetzner CI runners
## From Ryan’s phone
Open the phone's existing authenticated SSH/tailnet connection to the **existing
trusted operations host**, using the Unix account that owns the operator profile.
From the reviewed imajin-ai checkout, one command starts a runner:
```bash
bash scripts/hetzner-runner up
```
The command waits for the box to claim its own DID and fetch its expiring JIT
grant. It returns JSON `created` with the VM name, server ID and runner ID.
Use `up --count 2` for two concurrent independent VMs (maximum five per action).
No browser approval or second shell action is needed: this explicitly invoked
operator command signs the existing claim/import approvals with the operator's
own local signing identity.
```bash
bash scripts/hetzner-runner status
bash scripts/hetzner-runner down
```
`status` shows owner-scoped VMs, busy state, orphan registrations and estimated
costs. `down` is an emergency stop and can interrupt a busy job; repeating it
retries incomplete cleanup. It never targets imajin-ml or another owner's fleet.
There is no matching CI-fleet operator surface in `/jin`, so no new UI is added.
## One-time setup on the existing operations host
Use a trusted Node 24+ host with OpenSSH client, `flock` and systemd. Do not
create an always-on second cloud VM. The operator's existing signing profile
must already be registered as a human and be a live owner of the selected
business, with auth/vault service access. `bootstrapPath` names **that operator's
own** protected `{did,privateKey}` profile, not a borrowed service/human profile,
kernel key or browser-key export. It stays on the trusted operations host.

Instance management is business-only. Personal context, an unauthorized acting
business, removed membership, agent delegation or admin-without-owner control
cannot provision. The exact business is explicit `ownerDid`; it never derives
from the personal DID, session handle or a fallback after denied act-as.
Inbox decisions intentionally use the human witness context, while their
reviewed/signed import details retain the selected business and exact box.

Create `/etc/imajin/hetzner-runner.json` as operator-UID-owned 0600, under
non-writable, non-symlink ancestors. Its non-secret fields are:
- `ownerDid`: the explicitly selected business DID.
- `authServiceUrl`: HTTPS kernel origin plus `/auth`.
- `bootstrapPath`: absolute path to the operator's existing 0600 signing profile.
- `statePath`: `/var/lib/imajin-hetzner-runner/events.jsonl`.
- `appId`, `installationId`: positive integer IDs of the dedicated GitHub App.
- `sourceRef`: the full 40-character commit SHA of the reviewed checkout.
- `maxHourlyEur`: explicit gross compute-plus-IPv4 hourly spend ceiling (0–10).
- Optional `serverType` (`ccx33`, x86 only), `location` (`fsn1`),
  `bootSeconds` (900), `idleSeconds` (600), `maxSeconds` (21600).

Through `/jin`'s existing **vault import door**, seal the Hetzner API token
once as a static-secret grant to the operator DID. Use a dedicated Hetzner
project because the provider token has project-wide authority. The purpose is
`ci.hetzner.api:<owner-hash>`, where `owner-hash` is the first 16 lowercase hex
characters of SHA-256 over the exact UTF-8 `ownerDid`. Seal the dedicated
GitHub App private key separately with purpose `ci.hetzner.github-app:<owner-hash>`.
Owner-specific purposes prevent the same human's personal or other-business
grant from being selected accidentally. Rotation uses the existing import
rotation rail; no secret is pasted onto a VM or put in an environment file.

Install the GitHub App on **ima-jin/imajin-ai only**, with repository
Administration: write. The installation-token request restricts that repository
and permission again. Registration uses `generate-jitconfig`, never a PAT.
The existing workflows keep `runs-on: imajin-self-hosted`.

Build dependencies and the standalone protocol/guest bundles from the reviewed
checkout, then install the reaper (replace ACCOUNT and CHECKOUT with the actual
operator Unix account and absolute checkout path; neither is a credential):
```bash
pnpm exec turbo run build --filter=@imajin/auth... --output-logs=errors-only
pnpm exec tsup --config deploy/hetzner-runner/tsup.config.ts
sudo bash deploy/hetzner-runner/install.sh ACCOUNT CHECKOUT
systemctl is-active imajin-hetzner-reap.timer
```
The installer creates only host-local directories and systemd units; no
Hetzner resource or credential is created. It enables a one-minute reaper timer.
`up` refuses spend if that timer is inactive, the pinned source/bundle is missing,
or the short-lived SSH-key directory is not tmpfs. All commands use the same
crash-releasing OS `flock`. Configure host monitoring to alert on a failed
reap service or missing one-minute timer heartbeat.
## Credential and bootstrap boundaries
The controller fetches its two grants through `loadFromVault`, in memory only,
with one deferred outcome ack per fetched grant. Cloud-init contains only
public selectors, a public ephemeral SSH key and public bootstrap scripts.
It installs checksum-pinned Node 24.16.0, a checksum-verified x64 GitHub runner,
Docker and the CI container mount directories. The compiled guest is uploaded
separately so user-data stays below Hetzner's 32KiB limit.

SSH is a restricted, short-lived bootstrap channel: no shell, agent forwarding,
secret value or reusable identity is transferred. Its forced-command allowlist
accepts only public guest bytes, claim/consumption proofs, a grant ID and readiness.
The host key uses **TOFU (`accept-new`) on the fresh provider-returned IPv4
allocation**, pinned in a new per-run `known_hosts`; changed keys refuse.
This initial connection trusts Hetzner allocation and the network path; it is
not cloud hardware attestation. Restrict bootstrap port 22 to the operations
host at the project's network boundary where possible. Never reuse the
ephemeral SSH key/known-hosts directory between runs. Both are tmpfs-only and
removed when the command ends.

The VM generates its own signing key locally, proves possession through the
existing instance-bound box claim, and retains that key in guest process memory
only. The operator verifies its public proof, signs the claim and signs a fresh
vault import proposal bound to that exact box DID, business, purpose, fingerprint
and expiry. A CI claim returns only a public consumption receipt; no instance
agent signer or tailnet credential is delivered, even encrypted.
The box authenticates as itself and fetches only its exact `vdg_` JIT grant.
No Hetzner token, GitHub App key, operator key or kernel key reaches the VM.

`Runner.Listener run` receives JIT through `ACTIONS_RUNNER_INPUT_JITCONFIG`,
never argv. GitHub consumes/removes that input before jobs. The listener,
credentials and diagnostics use tmpfs; output is not forwarded.
CI workspaces use `/srv/ci/work` on the disposable VM disk, not the bounded
credential tmpfs, so monorepo installs do not exhaust its capacity.
A successful single-job exit acks `used`; refused start/exit acks `failed`. Fetch does not ack
early. The SDK retains its one-outcome and exit/discard safety net.
The oneshot guest is not restarted/reclaimed after completion.
## TTL, recovery and cost
The external trusted-host reaper preserves busy jobs until the explicit
maximum lifetime, observes boot grace and idle TTL, deregisters the runner
and deletes the VM. It confirms VM deletion by provider GET returning 404,
not just acceptance of DELETE. The root guest deadline only powers the VM
off; **poweroff is not VM deletion** and still incurs spend. External deletion
keeps project-wide credentials away from untrusted build code.

A maximum-lifetime ceiling may interrupt a hung job. A GitHub outage never
means idle, but does not disable that ceiling or emergency VM deletion.
An ambiguous create response is reconciled by owner/name/management labels.
Use `status`, then `down`; never delete unrelated resources.
Retirement revokes the scoped imported JIT field and appends the instance's
destroyed lifecycle, without deleting any identity or audit row. Interrupted
retirement retries from the signed journal, including after the VM is gone.

Preserve the append-only signed journal across restarts. `vm.deleted.cost`
records a gross EUR compute-plus-IPv4 estimate rounded up to whole billable
hours; egress is excluded and the monthly cap is not applied. This is not an
invoice. A controller/vault outage requires recovery of the existing host and
`down`; monitor it rather than treating a powered-off VM as free.
## Post-merge verify
No live Hetzner bring-up is performed during implementation. After merge,
the operator configures the approved dev project/grants and runs:
1. From the phone's existing authenticated operator SSH session, execute
   `bash scripts/hetzner-runner up --count 1` with an existing imajin-ai CI job
   queued. Expect exit 0 and one `{name,serverId,runnerId}` in `created`.
   Do not dispatch/rerun a workflow manually.
2. Using the controller App's authenticated transport, request
   `GET /repos/ima-jin/imajin-ai/actions/runners?per_page=100`. Expect 200,
   integer `total_count`, and the returned ID with `ephemeral: true` and
   `imajin-self-hosted`. Request
   `GET /repos/ima-jin/imajin-ai/actions/runs/<queued-run-id>/jobs`; expect
   200 and a job with that `runner_id`, eventually `status: completed`.
3. After completion plus idle TTL and one timer interval, expect Hetzner
   `GET https://api.hetzner.cloud/v1/servers/<serverId>` and GitHub
   `GET /repos/ima-jin/imajin-ai/actions/runners/<runnerId>` both to return
   404. `status` must have no matching server/orphan, and the signed journal
   must include numeric `vm.deleted.cost.estimatedEur` and `principal.retired`.
4. Repeat without a queued job; expect the same two 404s after boot grace and
   idle TTL. Execute `down` twice; both exit 0 with `remaining: 0`.
5. On `/jin` under the explicit business acting identity, inspect the JIT
   import: exact box consumer, boot-bounded expiry, one fetch and one outcome
   ack, followed by revocation. The instance's retained history must end in
   destroyed. Revoked/expired/foreign/unclaimed box fetches must refuse.

Kernel ownership requests use the operator bearer plus `X-Acting-As: <business
DID>`. Personal Inbox countersigning deliberately omits acting-as. GitHub and
Hetzner use App/project credentials, never a personal-session acting header.
