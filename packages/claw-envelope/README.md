# @imajin/claw-envelope

Harness-agnostic RFC-31 v2 (#1758) context-envelope generator, built for the first
hand-built NanoClaw instance ([#1932](https://github.com/ima-jin/imajin-ai/issues/1932))
and the provisioner it informs ([#1933](https://github.com/ima-jin/imajin-ai/issues/1933)).

## What it does

1. `generateEnvelope(input)` (`src/generate.ts`) — pure function: agent DID + owner DID +
   intent (scopes, bus routes, brain choice) in, a harness-agnostic `ContextEnvelope` out
   (workspace files, config, delegation-grant *references* — never raw secrets, bus routes).
   Requested scopes are validated against `@imajin/auth`'s closed `GRANT_SCOPE_REGISTRY`
   up front, so a typo fails loudly at generation time.
2. `renderNanoClaw(envelope)` (`src/renderers/nanoclaw.ts`) — maps that envelope onto
   NanoClaw's **actual** on-disk layout, verified against a clone of `qwibitai/nanoclaw`
   (2026-09-02 push), not assumed. See the file's own header comment for the exact mapping
   and why it differs from RFC-31's OpenClaw-shaped naming (NanoClaw's real persona surface
   is one file, `groups/<folder>/instructions.prepend.md`, not separate `SOUL.md`/`AGENTS.md`
   files inside the checkout).
3. `renderOpenClaw(envelope)` (`src/renderers/openclaw.ts`, imajin-ai#2186) — maps that
   envelope onto OpenClaw's own workspace shape, which genuinely IS RFC-31's own vocabulary
   (`AGENTS.md`/`SOUL.md`/`MEMORY.md`/`USER.md`/`memory/`) plus an `openclaw.json` configuring
   the `openclaw-imajin-plugin` sibling repo in map mode: `gatewayAgent: "main"`
   selects `agents.main` with agent DID, effective personal/org owner `actAs`,
   and a sealed-store keypair SecretRef. The generated SETUP seals the existing
   keypair JSON through stdin as the gateway OS user/profile, using the exact
   DID-derived store id, never raw key material in argv or rendered files.
   After sealing, confirm the gateway starts; `config validate` alone is not sufficient.
   The hooks default and both notification targets are `agent:main:main`, with
   exactly `agent:main:main` and `agent:main:imajin-peer:` as allowed prefixes.
   The latter admits controller-routed peer DM sessions without changing the
   default or granting controller authority. The shared verifier refuses missing,
   narrowed, duplicate, wrong-agent or over-broad lists and other defaults;
   stale main-only pinned bundles fail before apply. Workspace-only refresh
   does not install runtime hooks or establish live delivery.
   Newly rendered OpenClaw configs also set `plugins.entries.tokenjuice.enabled`
   to true. `renderOpenClaw(envelope, { tokenjuice: false })` emits false for
   that render; there is no new persisted provisioning preference. Install
   `@openclaw/tokenjuice` through OpenClaw's plugin installer if absent and merge
   the generated plugin entry. Existing agents change only on deliberate bundle
   apply, not when source is rendered.
   The canonical `mcp.servers.imajin` declaration is disabled and credential-free.
   Rendering does not repair the host's trusted calling-agent authentication seam:
   keep it disabled until verified, or use a separately verified isolated one-agent
   OAuth profile. The org MCP toggle is not agent consent or a shared login.
   Top-level `did`, `actAs` and `keypairPath` are compatibility fields for the
   separate passthrough updater, not plugin authentication; retain the 0600
   source file while that updater needs it. No static provider
   keys, no persona-squash step, no channel-adapter copy step. See
   `docs/agents/openclaw-first-boot.md` at the repo root for the full research trail.
4. `src/cli.ts` — `pnpm --filter @imajin/claw-envelope render -- --harness <nanoclaw|openclaw>
   --agent-did <did> --owner-did <did> --handle <name> --out <dir>` writes the rendered tree
   to disk.
5. `src/bootstrap-identity.ts` — the agent identity bootstrap CLI (#1932 scope item 1):
   calls the kernel's *existing* `POST /auth/api/agents` (mints the keypair, wires
   `identity_members` — this script does not reinvent either), then `POST /auth/api/grants`
   with minimal capabilities from the same closed registry. Supports `--dry-run` (prints the
   exact calls it would make; no network access). The returned keypair is written to a local
   file path (0600) and never logged.

## Why no NanoClaw fork

This package renders files and an `APPLY.md` directive doc — the same shape every real
NanoClaw `/add-<channel>` skill uses to install a channel. Applying the output is a copy +
one barrel-import line + rebuild against an upstream NanoClaw checkout, never a change
committed to `qwibitai/nanoclaw` itself.

## Usage

```bash
pnpm --filter @imajin/claw-envelope render -- \
  --harness nanoclaw \
  --agent-did did:imajin:agent-nanoclaw-poc \
  --owner-did did:imajin:owner-ryan \
  --handle nanoclaw-poc \
  --out ./rendered

pnpm --filter @imajin/claw-envelope bootstrap-identity -- --dry-run --handle nanoclaw-poc
```

## Development

```bash
pnpm --filter @imajin/claw-envelope typecheck
pnpm --filter @imajin/claw-envelope lint
pnpm --filter @imajin/claw-envelope test
```
