# On-demand Hetzner CI runners
## Availability and safety boundary
**Provisioning is not enabled.** `up` exits nonzero before reading credentials,
registering a runner or creating a VM. The independent lifecycle is mock-tested;
it is not evidence that an unattended box can claim and fetch a JIT grant.
Remote recipient registration from #3791 is on main. The integration under
#3785 / #3792 is still open; #3792 specifically delivers a Warp worker key,
not a CI JIT configuration. Its completion alone must not enable this command.
The remaining CI integration must establish a fresh, owner-approved instance
claim, keep the box's own private signer only on that box, and deliver an expiring
`ci.hetzner.jit` grant to the exact box DID. No borrowed human/kernel key,
controller token in user-data, generic identity registration or SSH secret copy
is an acceptable substitute.

There is no matching CI-fleet control in `/jin`; the existing box card manages
OpenClaw instances and owner approval, not a Hetzner runner fleet. Use the one
command rather than adding a misleading button.
## From Ryan’s phone
Use the phone's existing authenticated SSH/tailnet connection to the **existing
trusted operations host**, as its dedicated CI-controller account. No new
always-on VM is needed. From the reviewed checkout on that host:
```bash
bash scripts/hetzner-runner up
bash scripts/hetzner-runner up --count 2
bash scripts/hetzner-runner status
bash scripts/hetzner-runner down
```
Today both `up` commands report the delivery blocker and spend nothing. Do not
remove the interlock to perform a live trial. Once the integration is reviewed,
one `up` must suffice without opening a second shell or pasting a secret.
`down` is an explicit emergency stop: it can interrupt a busy job. It targets
only this controller's owner-hashed names **and** management labels, never
the existing imajin-ml runner. Repeating it retries incomplete cleanup.
## Controller provisioning
The controller runs on the trusted operations host, not a CI VM. Its existing,
registered service identity authenticates vault fetches; a human's selected
acting business DID is an explicit `ownerDid`, never a session handle or a
fallback to the personal DID. Personal and business configurations have distinct
resource prefixes. The vault's live recipient/grant checks remain authority;
an owner selector alone grants nothing.

Use `/jin`'s existing vault import door to seal the Hetzner project API token
**once**, to the controller DID with purpose `ci.hetzner.api`. Use a dedicated
Hetzner project; the provider token itself has project-wide authority. Seal
the dedicated GitHub App key separately with purpose `ci.hetzner.github-app`.
Install that App only on `ima-jin/imajin-ai`, with repository Administration:
write for JIT configuration and cleanup. No PAT is accepted by this tooling.
The installation token request restricts the repository and permission again.

The existing approved provisioning process must establish the controller's
bootstrap identity and its two grants. This change does not mint or hand-copy
that identity. No `AUTH_PRIVATE_KEY` or kernel credential belongs on either
the controller service configuration or a CI VM. Never place credential values
in command arguments, environment files, logs or this runbook.

Install non-secret configuration as `/etc/imajin/hetzner-runner.json`, owned by
the controller UID, mode 0600, beneath non-writable, non-symlink ancestors.
The JSON fields are:
- `ownerDid`: the explicitly selected, authorized owning DID.
- `authServiceUrl`: the kernel's HTTPS origin plus `/auth`.
- `bootstrapPath`: absolute path to the controller's provisioned 0600 identity
  JSON containing its own `did` and `privateKey`; never a kernel identity.
- `statePath`: `/var/lib/imajin-hetzner-runner/events.jsonl`.
- `appId`, `installationId`: positive integer selectors for the dedicated App.
- `maxHourlyEur`: explicit gross compute-plus-IPv4 hourly ceiling (maximum 10).
- Optional `serverType` (default `ccx33`, must be x86), `location` (`fsn1`),
  `bootSeconds` (900), `idleSeconds` (600), `maxSeconds` (21600).

Provision `/var/lib/imajin-hetzner-runner` as controller-owned 0700. The command
serializes **all** actions with `flock` on `controller.lock`; use the wrapper,
not the internal Node entrypoint. Build the existing `@imajin/auth` workspace
package before installing this tooling. A direct Node import of that package
is required; no runtime package installation or secret env-file loading occurs.
## Lifecycle and failure recovery
The mock-tested provisioning path checks the delivery adapter before spend,
checks current EUR pricing and the hourly cap, creates Ubuntu 24.04 with Docker,
and generates GitHub App `generate-jitconfig` configurations with
`imajin-self-hosted`. It does not change any workflow's `runs-on`.
The adapter must provide a reviewed x64 archive URL and SHA-256 digest and
complete the box claim and scoped-grant integration before it can be enabled.

The vault JIT consumer passes only the short-lived JIT configuration in
`ACTIONS_RUNNER_INPUT_JITCONFIG`; `Runner.Listener run` has no secret argv.
GitHub's `CommandSettings` consumes and removes that input environment before
jobs are launched. The listener, its credentials and diagnostics use tmpfs.
Output is not forwarded. A successful single-job listener exit acknowledges
`used`; a failed start/exit acknowledges `failed`, never `used` at fetch time.
`loadFromVault` provides the one-deferred-ack and exit/discard safety net.
There is no VM-side Hetzner token, App key or reusable controller credential.

After integration, install a one-minute timer **on the existing controller
host** invoking `bash scripts/hetzner-runner reap` from the reviewed checkout.
The timer is not installed/enabled by this partial change. Configure monitoring
to alert on a failed reap or missing one-minute controller heartbeat.
Reaping preserves busy jobs until the explicit maximum lifetime; it waits
for the boot grace and idle TTL, deregisters the runner, and deletes the VM.
The maximum lifetime is a hard ceiling and may interrupt a job.
Cloud-init's deadline only powers the VM off; **poweroff is not VM deletion**
and still incurs spend. Actual VM deletion is controller-mediated so no
project-wide token reaches untrusted build code. A controller outage requires
`down` from the same trusted account once connectivity returns.

VM deletion is confirmed by provider GET returning 404, not merely a DELETE
acceptance. Deregistration refusal does not prevent a VM deletion attempt;
later `reap`/`down` retries the orphan. An ambiguous create response must be
reconciled with `status` and `down`; labels allow discovery without trusting a
lost local create response. Neither a provider outage nor a signed-journal
failure is reported as successful cleanup.

The append-only journal signs lifecycle observations and cost estimates with
the controller identity. Preserve it across restarts; never truncate/normalize
history. `vm.deleted.cost` logs gross EUR compute plus IPv4, rounded up to
whole billable hours. It is an **estimate**, excludes egress and does not apply
the monthly cap. Compare the provider invoice for actual spend.
## Post-merge verify
No live Hetzner bring-up is permitted during implementation. On dev, after
the remaining CI delivery integration is reviewed and enabled:
1. From the phone's authenticated controller shell, run
   `bash scripts/hetzner-runner up --count 1` while an existing imajin-ai CI
   job is queued. Expect exit 0 and JSON `created` with exactly one
   `{name,serverId,runnerId}`. Do not dispatch or rerun a workflow by hand.
2. With the controller App's existing authenticated GitHub transport, request
   `GET /repos/ima-jin/imajin-ai/actions/runners?per_page=100`. Expect 200,
   integer `total_count`, and the returned runner ID with
   `ephemeral: true`, `imajin-self-hosted` and this owner's management label.
   Confirm the queued run's job GET
   `/repos/ima-jin/imajin-ai/actions/runs/<queued-run-id>/jobs` returns 200
   and a job whose `runner_id` equals that runner ID and later reaches
   `status: completed`. There is no personal-session/`x-acting-as` header
   on GitHub or Hetzner requests; the owning DID is the explicit controller
   configuration, with vault access as the controller's own DID.
3. Run `bash scripts/hetzner-runner reap` once per minute. After completion
   plus the idle TTL and at most one polling interval, expect
   `GET https://api.hetzner.cloud/v1/servers/<serverId>` to return 404 and
   `GET /repos/ima-jin/imajin-ai/actions/runners/<runnerId>` to return 404.
   Expect `status` to show no matching server or orphan runner and a signed
   `vm.deleted` journal event with numeric `cost.estimatedEur`.
4. Repeat without a queued job. After boot grace and idle TTL, perform the
   same two 404 checks. `down` twice must exit 0 with `remaining: 0`.
5. Inspect vault metadata on `/jin` as the explicit owning business DID:
   the JIT grant's consumer must be this box DID, its expiry bounded to boot
   time, and its timeline must show one fetch and exactly one outcome ack.
   Withdraw that grant through the existing vault control and confirm a fresh
   consumer attempt refuses without starting `Runner.Listener`.
