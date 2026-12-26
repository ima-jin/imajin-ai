# imajin-ml Warp worker (#3678)

## Status and vault gate
**Not deployed.** `imajin-ml` is the intended worker ID, not a registration
receipt. No host was contacted and no key was created, fetched or transferred.
All live acceptance is pending; artifact tests are not deployment evidence.

**VAULT-OR-STOP:** no installation/start until a reviewed provisioner can
authenticate this worker recipient, deliver its separate self-hosted worker API
key through the kernel vault and attest delivery/use. Never generate it in a
shell, paste it into chat/a terminal, scp it or put it in argv/history.
The dispatch Agent key and self-hosted worker key must be separate.

Investigation baseline: upstream main `34617a5ddb52066c8a56f54ecfcee862125dbb39`;
live `/spec/search?q=worker`, `?q=provision` and `?q=vault`.
- `apps/kernel/app/warp/api/seal/route.ts` seals for the kernel connector, not
  remote-host delivery. GET returns sealed status only.
- `apps/kernel/src/lib/auth/box-claims.ts`, `exchangeBoxClaim`, delivers an
  instance signing key and optional Tailscale enrollment key, not a worker key.
- `packages/auth/src/vault-client.ts`, `loadFromVault`, has purpose-bound
  list/fetch/ack but explicitly needs an existing registered bootstrap identity.
- `packages/auth-client/src/load-from-vault.ts` needs the registered app's
  existing keystore and app-declared secret, not an arbitrary machine.
- `scripts/provision-service-bootstrap.mjs` uses co-located kernel/database
  authority and local service environment files, not remote-host provisioning.
  Never copy kernel/prod credentials onto imajin-ml.
- The encrypted infer-passthrough deployment-read path is bound to that gateway
  and its reserved purpose. Never impersonate it or widen it for this worker.

Generic imports/grants exist. The missing seam is the reviewed worker-recipient
bootstrap and delivery integration, not sealing itself. The draft PR links its
blocking child issue of #3113. Do not implement an ad hoc transfer here.

## Artifacts and operator-only installation
Only reach `imajin-ml` at **100.100.224.76**, `tag:warp-worker`, over the tailnet;
no LAN/public IP, proxy/jump host or other machine. Do not reenroll Tailscale.
After the vault blocker is met, show Ryan each sudo/systemd group in chat and
obtain approval before execution. The following are requirements, not executed
installation instructions:
1. Inspect actual OS/architecture and SSH trust. Create a dedicated non-login
   system user/group `warp-worker`, home `/var/lib/warp-worker` mode 0700.
   No SSH keys/agent forwarding or `sudo`, `docker`, `lxd`/privileged groups.
2. Select/checksum-pin reviewed Linux releases; install root-owned binaries at
   `/usr/local/bin/oz-agent-worker` and `/usr/local/bin/oz`. Record exact versions
   and checksums below first. Never execute a floating download/install pipe.
3. Install `deploy/warp-worker/worker.yaml` as `/etc/warp-worker/worker.yaml`
   and `deploy/warp-worker/warp-worker.service` as
   `/etc/systemd/system/warp-worker.service`, both root:root 0644.
4. Validate `deploy/warp-worker/warp-worker.sudoers` with `visudo -cf`, then install
   root:root 0440 as `/etc/sudoers.d/warp-worker`. Audit all policy with
   `sudo -l -U warp-worker`; no other rule/group may grant access.
   **Sysbox install/config remains operator-only.** This deny-by-default policy
   grants nothing; `NoNewPrivileges` also prevents sudo escalation. #3114 must
   define reviewed fixed commands/root-owned helpers and any hardening change.
   Never authorize a shell, package manager, wildcard or worker-writable helper.
5. Only the future vault provisioner may populate root:root 0700
   `/run/warp-worker-secrets` with root:root 0600 `worker.env` containing the
   `WARP_API_KEY` assignment. Verify `/run` is tmpfs. This is the
   **only permitted plaintext file path**. No `.env`, credential copy or backup
   elsewhere. Never print/source it or inspect process environments.
   Systemd reads it before dropping privileges; absent credentials fail startup.
   Reboot provisioning remains blocked until that integration exists.

The direct backend shares a UID/kernel across runs, not per-task security
isolation. Private workspaces and minimal task environments do not protect the
worker key from malicious same-UID processes inspecting worker memory.
Container sockets, other homes, `/etc/imajin` and devices are hidden by this
baseline; no GPU is exposed. Audit actual host-readable credential paths before
registration: the unit cannot prove absence of unrelated credentials.
Tailnet egress isolation is not provided; ACL tightening is separate.

## Start / stop / disable (approval required; not executed)
After vault provisioning and Ryan's approval for this group:

```sh
sudo systemd-analyze verify /etc/systemd/system/warp-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now warp-worker.service
sudo systemctl is-active warp-worker.service
```

Expected: validation exits 0, service active as `warp-worker`, direct backend,
worker ID `imajin-ml`. Do not dump logs, unit Environment properties or `/proc`
environments. Stop/disable requires a separate approved group:

```sh
sudo systemctl disable --now warp-worker.service
sudo systemctl is-active warp-worker.service
sudo systemctl is-enabled warp-worker.service
```

Expected inactive/disabled (both queries return nonzero for these states).
`KillMode=control-group` also terminates active task processes, not graceful
drain. Explicit stop does not trigger Restart. Emergency masking requires
separate approval: `sudo systemctl mask --now warp-worker.service`.

## Exact acting-owner host registration
In the direct human's browser console at **https://jin.imajin.ai**, choose the
verified personal/org owner explicitly. GET first: PUT replaces the whole list.
Stop for owner review if other hosts must be preserved. This call configures
routing, never delivers the worker key:

```js
const actingDid = window.prompt('Exact owning DID (personal or administered org)');
if (!actingDid?.startsWith('did:')) throw new Error('Explicit owning DID required');
const headers = { 'Content-Type': 'application/json', 'x-acting-as': actingDid };
const before = await fetch('/warp/api/hosts', { credentials: 'same-origin', headers });
if (!before.ok) throw new Error(`Host read refused: ${before.status}`);
const existing = await before.json();
if (existing.hosts.some(host => host !== 'imajin-ml')) {
  throw new Error('Other hosts exist; review replacement with owner');
}
const saved = await fetch('/warp/api/hosts', {
  method: 'PUT', credentials: 'same-origin', headers,
  body: JSON.stringify({ hosts: ['imajin-ml'] }),
});
if (saved.status !== 200) throw new Error(`Host registration refused: ${saved.status}`);
console.log(saved.status, await saved.json());
```

Expected `200 {"hosts":["imajin-ml"]}` in signed vault history at
`warp-worker-hosts:{actingDid}`; repeat GET to confirm.
Personal context must use
the personal DID; org context requires the intended org DID, current human
owner/admin and connections access. Agent/bearer management requests must return
401/403; unauthorized org context must return 403 with no personal fallback.
Never derive the owner from `session.handle`. Existing kernel tests cover
these gates; no registration was performed in this run.

## Smoke and stop verification (Ryan present; pending)
Use a separate authorized caller in the worker's Warp team, never its worker key.
Confirm flags with `oz help agent run-cloud`, then:

```sh
oz agent run-cloud --team --host imajin-ml --no-environment --no-computer-use --no-snapshot --prompt "Read-only worker smoke: run id -un and hostname -s; verify no accessible Docker or containerd socket. Expected user warp-worker, host imajin-ml. Do not use sudo, read credentials, modify files, or contact other hosts. Report results and finish."
```

If multiple teams require a UID, use the verified worker team UID, never guess.
Capture run ID; inspect `oz run get <run-id> --output-format json` and
`oz run list --output-format json`. Require that exact ID in the list, target
`imajin-ml`, terminal `SUCCEEDED` and user/hostname/socket transcript evidence.
Queued/accepted is not success; never substitute hosted compute.

Then execute the approved stop/disable group. Submit a second identical targeted
smoke, capture its ID and inspect it during a **60-second observation window**:
it must never enter `INPROGRESS` on this worker or any fallback host.
Cancel the
queued second run using the installed `oz help run cancel` contract and record
cancellation so it cannot execute later. Leave the worker stopped/disabled.
Record timestamps, first/second run IDs and observed states, not a synthetic pass.
The vault integration must also test missing/foreign recipient, expired/revoked
grant, malformed delivery and absent runtime credentials before enabling.

## Rotate / revoke
Rotation is blocked until the vault provisioner exists. Then approve stop,
request a replacement dedicated worker key through the reviewed owner ceremony,
seal/approve/deliver to this recipient and runtime path, approve start and repeat
smoke. Revoke the old vault grant and expire the old provider key after successful
replacement. No shell/key paste, secret backup or `/warp/api/seal` workaround.

To revoke: approve stop/disable (mask for emergencies), withdraw the worker's
vault grant through its signed owner ceremony, and expire its dedicated Warp
worker API key. The provisioner must withdraw the runtime file and prevent
reprovisioning; file removal alone is not provider revocation.
From the same human/acting-DID browser context, `PUT /warp/api/hosts` with
`{"hosts":[]}` must return `200 {"hosts":[]}` if this is the sole host; otherwise
submit the owner-reviewed list without `imajin-ml`. Signed history remains;
no database rows are deleted. Allowlist removal alone does not revoke provider
access or stop other authorized Warp callers.

## Evidence ledger
- Registered worker ID: **pending** (intended: `imajin-ml`).
- Worker/CLI versions and checksums: **pending**.
- Dedicated user, sudo policy and socket/credential isolation: **pending**.
- Vault import/grant/delivery/use receipts and file-mode/tmpfs check: **pending**.
- Acting owner DID and host registration HTTP evidence: **pending**.
- Successful smoke run ID, run-list entry and transcript: **pending**.
- Stop/disable timestamps, second run ID, observation and cancellation: **pending**.

## References / separate follow-ups
[Direct backend](https://docs.warp.dev/factories/self-hosting/managed-direct),
[worker reference](https://docs.warp.dev/factories/self-hosting/reference),
[worker keys/revocation](https://docs.warp.dev/agents/cli/oz-cli/api-keys).
Separate: tailnet ACL tightening; #3114 nesting/sysbox spike; plugin-side host
forwarding (Jin files the child); #3680 tailnet-tag-based identity follow-up.
