# OpenClaw first boot

## Workspace and identity

Provision in `/auth/agents` with harness **OpenClaw** and placement
**Local (download bundle)**, then extract the downloaded file tree.
The blocking key dialog requires **Download Keypair JSON**, then the saved-file
acknowledgment, before **Finish provisioning** closes the wizard. Escape and
outside clicks cannot dismiss it. Save the separate `.agent-<handle>.json` file
in mode-0600 storage; download the keyless bundle from the provision card afterward.
Reloading still loses the response-only key; provision reads and idempotent
retries cannot recover it. An acknowledgment does not prove safe file storage.
The owner and defaults use the verified personal or organization acting identity.
Install OpenClaw and the Imajin plugin using their supported installation paths.
Place the bundle's `openclaw/AGENTS.md`, `SOUL.md`, `MEMORY.md`, `USER.md` and
`memory/` in this agent's OpenClaw workspace. Merge its plugin block into the
actual gateway config instead of replacing unrelated plugin settings.
The generated `SETUP.md` covers the workspace and identity steps.

## Local passthrough and updater

A Local-placement OpenClaw provision bundle contains `passthrough/install.mjs`,
`update.mjs` and `release.json`. The release pin is the exact SHA and SHA-256
digest selected from the existing successful GitHub **production deployment**
record. An artifact's presence alone never approves it. Production builds the
standalone compressed JavaScript artifact off-box with its dependencies bundled
and `@imajin/auth` built; the agent VM needs Node 22+ and systemd, not git, pnpm,
Turbo, a GitHub runner/token, vault import or kernel environment secrets.

Merge the bundle's plugin config into the agent's actual `openclaw.json`.
`did` is the agent; `actAs` is the effective owner DID, including an organization
when provisioning in an organization context. Set `keypairPath` to this agent's
existing 0600 keypair. Never copy a keypair or
`/etc/imajin/infer-passthrough.env` from another box.

From the extracted bundle directory:

```bash
node passthrough/install.mjs --dry-run /absolute/path/to/openclaw.json
sudo node passthrough/install.mjs /absolute/path/to/openclaw.json
curl --fail http://127.0.0.1:8787/healthz
curl --fail http://127.0.0.1:8787/health
```

The installer creates an unprivileged `imajin-infer` runtime user, a root-owned
non-secret updater config and a 15-minute systemd timer. It uses the agent's
existing keypair **in place** to sign the normal app-token mint contract. Only
the updater reads it; the passthrough holds no credential. JWTs remain in memory.
Revoked provisions cannot read the release or artifact, even with an unexpired
JWT. Existing grant revocation still controls model calls.

Both `/healthz` and `/health` must report `ok: true`, `authMode: "agent"` and
`credentialRequired: true`. Restart the OpenClaw gateway and verify the imajin
provider discovers models using its own refreshed credential. An unauthenticated
model request must return 401; liveness alone does not prove model authorization.

**Kernel MCP registration is pending, waiting on
[ima-jin/openclaw-imajin-plugin#152](https://github.com/ima-jin/openclaw-imajin-plugin/issues/152).**
Do not register a nonfunctional client, persist shared JWT headers, or switch
to `host-static` to bypass this dependency. Google send/write must remain
blocked by default when registration is added.

### Release checks, promotion and rollback

The agent-authenticated endpoints are
`GET /auth/api/agents/passthrough/release` and
`GET /auth/api/agents/passthrough/release/<sha>/artifact`.
Missing credentials return 401; non-agent/service/revoked-provision callers are
refused. A release changing between metadata and download returns 409.
An unavailable production record or inconsistent artifact returns 503.

The updater only accepts HTTPS, never redirects, limits download and expanded
sizes, and verifies SHA-256 **before decompression or writing executable code**.
The payload is one compressed module, not a tar archive with paths or symlinks.
The initial install must match the bundle's production SHA; if it changed,
download a fresh bundle. Subsequent timer runs follow production approval.
The root-owned current link switches atomically only after an unprivileged,
isolated candidate on `127.0.0.1:8788` passes agent-mode health. It then restarts
the live `127.0.0.1:8787` service and checks health again. The same SHA is a
health-checked no-op. A lock serializes updates.

Installing this timer also takes over an existing hand-installed agent-mode
`infer-passthrough.service` (including v0.8.38). No old environment file is
executed, copied or imported. The updater retains the old unit and drop-ins in
root-only `takeover-*` directories under `/var/lib/imajin/agent-passthrough`.
Failed candidate checks leave live service untouched. Failed promotion restores
the previous current link, unit, drop-ins and running state, then checks rollback
health. A failed rollback reports operator attention instead of claiming success.
Normal systemd stop/timeout signals request rollback at the next transaction
boundary. A power loss or uncatchable kill can require recovery from the
retained files; inspect the journal and service state before retrying.

```bash
systemctl status infer-passthrough.service imajin-agent-passthrough-update.timer
journalctl -u imajin-agent-passthrough-update.service
systemctl start imajin-agent-passthrough-update.service
```

The separate `deploy/infer-passthrough` operator-box runner updater remains
supported and unchanged; do not install both updater timers on the same box.

For workspace rendering and hosted-runner background, see
`packages/claw-envelope`, `packages/claw-provisioner` and
[NanoClaw first boot](./nanoclaw-first-boot.md).
Hosted placement remains a separate operator-managed path.
