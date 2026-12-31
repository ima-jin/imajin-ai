# Imajin
<!-- Docs replay source: v0.9.10..e1a01426de73f851dc57d66d3dedaf150ef63ab5. -->

**identity and authority for AI agents.**

your agents act as themselves, on your authority, and every action is signed.

Imajin is the trust layer for AI agents, for businesses putting agents in front of
customers or staff, and platforms and agencies running agents for many clients.
**Alpha:** [book a demo or join the alpha](https://imajin.ai/alpha) as a tester, integrator or partner.

## What it is

The kernel serves **Attestation · Communication · Attribution · Settlement · Discovery · Revocation**
and shared rails. Identity is their subject. Give each agent its own identity,
delegate only the authority it needs, and retain a signed record of its actions.
Revocation withdraws current authority while retaining tombstones and provenance.

Proof of history, not proof of work: records establish their signer and documented
assertion, not the truth of every claim. Read the [proof model](docs/guide/proof-model.md)
and [whitepaper](docs/mjn-whitepaper.md) for the limits.

## What you can do today

- Give agents distinct DIDs, issue scoped grants and revoke access without erasing history.
- Connect providers under your verified personal or organization identity; label GitHub PATs and bind each agent to an exact credential. Occupied org service-key slots refuse duplicate loads; cards expose connection and member-grant targets.
- Sign in to registered apps, communicate through authorized channels and inspect signed records.
- Issue payment requests with disclosure-filtered issuer snapshots and record attribution and settlement.

These describe source capabilities, not proof of a host rollout. Follow the
[kernel guide](apps/kernel/README.md) for authority, custody and runtime limits.

## Kernel vs. apps

A node operator runs the kernel, not a calendar. Apps built on Imajin are
independently owned services under the [registered-app contract](docs/REGISTRATION.md).
The workspace currently contains:

| Service | Role |
| --- | --- |
| [broker-agent](apps/broker-agent/README.md) | Internal Telegram surface for broker-mediated coordination. |
| [corpus](apps/corpus/README.md) | Internal per-DID indexing and search daemon. |
| [kernel](apps/kernel/README.md) | Six primitives and shared rails; the node application, not a third-party app. |

The extracted apps own their repositories, identities and deployments:

| App-owned README | Purpose |
| --- | --- |
| [coffee](https://github.com/ima-jin/coffee/blob/main/README.md) | Tips and support. |
| [dykil](https://github.com/ima-jin/dykil/blob/main/README.md) | Surveys and responses. |
| [events](https://github.com/ima-jin/events/blob/main/README.md) | Events, tickets and attendance. |
| [learn](https://github.com/ima-jin/learn/blob/main/README.md) | Courses and learning. |
| [links](https://github.com/ima-jin/links/blob/main/README.md) | Public link pages. |
| [market](https://github.com/ima-jin/market/blob/main/README.md) | Listings and commerce. |

## Build an app

Start with the [app template](https://github.com/ima-jin/imajin-app-template/blob/main/README.md),
[registration contract](docs/REGISTRATION.md) and [auth-client SDK](packages/auth-client/README.md).
Use scoped public APIs, not kernel internals or another service's tables.
Registration, operator approval, user consent and agent delegation remain separate gates.
The [integration guide](docs/developer-guide.md) links each service's live spec.

## Packages (SDK)

Generated from workspace manifests and source-reviewed functional summaries.
External publication uses `@ima-jin/*`; in-repo imports use `@imajin/*`.
The availability column reflects anonymous public npm metadata, not `private: true`.
Use the [publishing guide](docs/npm-publishing.md) and the package's own instructions;
a workspace version is not evidence that version is published.

| Workspace package | Purpose | Availability |
| --- | --- | --- |
| [`@imajin/auth`](packages/auth/package.json) | Authentication, scoped authorization, DID helpers, signing and verification for Imajin (alpha). | [npm `@ima-jin/auth`](https://registry.npmjs.org/@ima-jin%2fauth/latest) |
| [`@imajin/auth-client`](packages/auth-client/package.json) | App sign-in, session management and Next.js route handlers for Imajin (alpha). | [npm `@ima-jin/auth-client`](https://registry.npmjs.org/@ima-jin%2fauth-client/latest) |
| [`@imajin/bus`](packages/bus/package.json) | Attestation reactor chains and scoped event processing. | Workspace-only (public npm 404) |
| [`@imajin/chat`](packages/chat/package.json) | Shared chat types and client integration helpers. | Workspace-only (public npm 404) |
| [`@imajin/cid`](packages/cid/package.json) | Deterministic CIDv1 helpers for Imajin (alpha). | [npm `@ima-jin/cid`](https://registry.npmjs.org/@ima-jin%2fcid/latest) |
| [`@imajin/config`](packages/config/package.json) | Service routing, session configuration and route helpers for Imajin (alpha). | [npm `@ima-jin/config`](https://registry.npmjs.org/@ima-jin%2fconfig/latest) |
| [`@imajin/db`](packages/db/package.json) | Shared Postgres and Drizzle database primitives for Imajin (alpha). | [npm `@ima-jin/db`](https://registry.npmjs.org/@ima-jin%2fdb/latest) |
| [`@imajin/dfos`](packages/dfos/package.json) | DFOS proof-chain and relay integration. | Workspace-only (public npm 404) |
| [`@imajin/email`](packages/email/package.json) | Shared email delivery and templates. | Workspace-only (public npm 404) |
| [`@imajin/emit`](packages/emit/package.json) | Signed event emission helpers. | Workspace-only (public npm 404) |
| [`eslint-config-imajin`](packages/eslint-config-imajin/package.json) | Shared ESLint flat config for imajin-ai monorepo | Workspace-only (public npm 404) |
| [`@imajin/fair`](packages/fair/package.json) | Attribution types, validation, manifest building and React components for Imajin (alpha). | [npm `@ima-jin/fair`](https://registry.npmjs.org/@ima-jin%2ffair/latest) |
| [`@imajin/input`](packages/input/package.json) | Shared input processing and dispatch. | Workspace-only (public npm 404) |
| [`@imajin/llm`](packages/llm/package.json) | Model integration and agent tool helpers. | Workspace-only (public npm 404) |
| [`@imajin/logger`](packages/logger/package.json) | Structured logging and request middleware for Imajin (alpha). | [npm `@ima-jin/logger`](https://registry.npmjs.org/@ima-jin%2flogger/latest) |
| [`@imajin/media`](packages/media/package.json) | Media browser, asset display and reference resolution for Imajin apps (alpha). | [npm `@ima-jin/media`](https://registry.npmjs.org/@ima-jin%2fmedia/latest) |
| [`@imajin/money`](packages/money/package.json) | Currency-safe Money, signed FX snapshots and ECB rate caching. | Workspace-only (public npm 404) |
| [`@imajin/notify`](packages/notify/package.json) | Notification delivery and operator approval helpers. | Workspace-only (public npm 404) |
| [`@imajin/onboard`](packages/onboard/package.json) | React onboarding gate for handle and identity setup in Imajin apps (alpha). | [npm `@ima-jin/onboard`](https://registry.npmjs.org/@ima-jin%2fonboard/latest) |
| [`@imajin/provision-bootstrap`](packages/provision-bootstrap/package.json) | Build-time service-bootstrap entry point. | Workspace-only (public npm 404) |
| [`@imajin/tokens`](packages/tokens/package.json) | Design tokens for Imajin (alpha). | [npm `@ima-jin/tokens`](https://registry.npmjs.org/@ima-jin%2ftokens/latest) |
| [`@imajin/trust-graph`](packages/trust-graph/package.json) | Identity relationship and trust graph helpers. | Workspace-only (public npm 404) |
| [`@imajin/ui`](packages/ui/package.json) | Shared UI components and theming for Imajin apps (alpha). | [npm `@ima-jin/ui`](https://registry.npmjs.org/@ima-jin%2fui/latest) |
| [`@imajin/vault-core`](packages/vault-core/package.json) | Vault models, integrity verification, sealing and delegation for Imajin (alpha). | [npm `@ima-jin/vault-core`](https://registry.npmjs.org/@ima-jin%2fvault-core/latest) |

### Plugin and harness surface

The [OpenClaw plugin](https://github.com/ima-jin/openclaw-imajin-plugin) lives in its
own repository. These workspace packages support harness integration and metering:

| Workspace package | Purpose | Availability |
| --- | --- | --- |
| [`@imajin/claw-envelope`](packages/claw-envelope/package.json) | Harness-neutral context envelopes, runtime configuration and identity bootstrap. | Workspace-only (public npm 404) |
| [`@imajin/claw-provisioner`](packages/claw-provisioner/package.json) | Operator-run materialization and hosted deployment of provision envelopes. | Workspace-only (public npm 404) |
| [`@imajin/nanoclaw-imajin-channel`](packages/nanoclaw-imajin-channel/package.json) | NanoClaw chat bridge, token refresh and usage-emission sidecars. | Workspace-only (public npm 404) |
| [`@imajin/openclaw-infer-passthrough`](packages/openclaw-infer-passthrough/package.json) | Loopback inference transport and plugin-supplied GitHub credential messenger. | Workspace-only (public npm 404) |
| [`@imajin/openclaw-reflex-guard`](packages/openclaw-reflex-guard/package.json) | OpenClaw sealed-term guard and reflex-check scaffold. | Workspace-only (public npm 404) |
| [`@imajin/usage-emitter-claude-code`](packages/usage-emitter-claude-code/package.json) | Claude Code session usage receipt emitter. | Workspace-only (public npm 404) |
| [`@imajin/usage-emitter-local-compute`](packages/usage-emitter-local-compute/package.json) | Host-identity local compute metering for vLLM, corpus, Whisper and Ollama. | Workspace-only (public npm 404) |

## Run a node

Use [contributor setup](docs/DEVELOPER.md) with Node and pnpm versions pinned in
`package.json`, an isolated development database and a dedicated worktree.
Run `bash scripts/setup-local.sh`, then `pnpm --filter @imajin/kernel dev`.
This starts the kernel only; independently owned apps follow their own runbooks.
Local invite-gate bypass is not public alpha self-service.

For hosting, follow [deployment](deploy/README.md), [environment configuration](docs/ENVIRONMENTS.md)
and [deploy posture](docs/ops/DEPLOY-POSTURE.md). The reviewed production approval
gate remains mandatory. Do not deploy by pulling on a production box or creating tags by hand.

The Release workflow uses a scoped GitHub App installation token, configured with
`RELEASE_APP_ID` and protected `RELEASE_APP_PRIVATE_KEY`, to open its PR automatically.
CI starts on `pull_request`; keep the **Allow GitHub Actions to create and approve
pull requests setting OFF**. Follow the publishing guide for setup, never a PAT,
bypass actor or manual CI dispatch.

## Project status

<!-- stats:start -->
Source snapshot: `db4811bc9bfe7d6a1ce83401ac9fdd4616996580`.

| Repository metric | Generated value |
| --- | ---: |
| Commits (full history at source snapshot) | 7655 |
| Workspace services | 3 |
| Workspace packages | 31 |
<!-- stats:end -->

No live identity or unsigned cost total is asserted here. Source, deployed health,
signed usage coverage and provider invoices answer different questions.

## Docs, RFCs and specs

- [Guide index](docs/guide/README.md), [integration guide](docs/developer-guide.md) and [agent entry point](apps/kernel/public/llms.txt).
- [Canon and RFCs](docs/canon/README.md), [kernel boundary map](docs/architecture/KERNEL-BOUNDARY.md) and [whitepaper](docs/mjn-whitepaper.md).
- [Service spec discovery](https://jin.imajin.ai/spec/search?q=capability): route contracts live with their service, not in this README.
- [Conformance design](docs/canon/rfcs/RFC-21-imajin-conformance-suite.md): a specified suite is not completed network certification.
- [Entity-boundary discussion](docs/canon/rfcs/RFC-40-did-imajin-resolution.md): design questions are not a settled legal structure.

## Contributing

Read [AGENTS.md](AGENTS.md), [contributor setup](docs/DEVELOPER.md) and the
[PR checklist](docs/PR-CHECKLIST.md). Run affected tests while iterating and
`pnpm --silent test:agent` once at the end; use the documented agent lint/typecheck
commands. Retain history, use canonical identity/authority helpers and test both
personal and acting-as-organization contexts.

### SonarCloud on fork PRs

Verify the actual analysis revision, zero OPEN/CONFIRMED issues and quality gate OK
on the final head; a compatibility skip or an empty unanalysed issue list is not a scan.
Release-target docs PRs defer that gate to the release PR into main after integration.
Never hand-start CI, weaken rules or treat earlier-head checks as final evidence.

## Security

Read [SECURITY.md](SECURITY.md) before integrating. Tier-0 custody remains node-controlled,
chat is plaintext at rest, and source support does not establish runtime isolation
or a complete production rollout. Report vulnerabilities through the documented channel.

## A note on use

The honest-record promise is legibility and accountability, not an automatic guarantee
of ethical use. Signed records distinguish who acted, on whose authority and what was
recorded; they do not prove every assertion true or eliminate custody and enforcement
limits. [Security disclosures](SECURITY.md), the [proof model](docs/guide/proof-model.md)
and the [license](LICENSE.md) define the current boundaries.

## License

Source-available under the [Imajin Network License (INL)](LICENSE.md).
Personal, non-commercial and small-business use have the license's exemptions;
covered commercial organizations must meet its node/network participation and
attribution conditions. The license text governs.
