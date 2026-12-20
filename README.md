# Imajin

**identity and authority for AI agents.**

your agents act as themselves, on your authority, and every action is signed.

Imajin is the trust layer for AI agents, for businesses putting agents in front of
customers or staff, and platforms and agencies running agents for many clients.
**Alpha:** [book a demo or join the alpha](https://imajin.ai/alpha) as a tester, integrator or partner.

1. **Agent identity.** Every agent holds its own key and proves it, with no shared
   passwords or API tokens. Several identities can run on one runtime, each for
   its own principal. The agent never impersonates the person.
2. **Delegated authority.** A person grants authority explicitly and can revoke it.
   Risky actions wait for a named human approver. The record shows both: the person
   authorised it, and the agent did it.
3. **A signed record and settlement.** Every action is a signed event that anyone
   can verify, including a third party's own agent. Cost and credit are recorded
   per identity, and .fair turns that into who gets paid.

## Quickstart: run a node

Use Node.js, pnpm and PostgreSQL with the prerequisites in [contributor setup](docs/DEVELOPER.md). The setup helper prepares a local kernel database and environment, not independently owned apps.

```bash
git clone https://github.com/ima-jin/imajin-ai.git
cd imajin-ai
bash scripts/setup-local.sh
pnpm --filter @imajin/kernel dev
```

Open `http://localhost:3000/register` and save your key file. The helper disables the invite gate for local development only; production remains policy-gated. Use [deployment](deploy/README.md), [deploy posture](docs/ops/DEPLOY-POSTURE.md) and [environment configuration](docs/ENVIRONMENTS.md) for reviewed operator procedures, never a manual production `git pull`.

## What it is

The kernel serves **Attestation · Communication · Attribution · Settlement · Discovery · Revocation**, plus identity/auth, the bus, connectors, inference and media. Identity is their subject, not another primitive.

**Proof of history, not proof of work:** signatures and linked records establish who asserted what and under whose authority, not that every assertion is true. Actor signatures, node-witnessed records and unsigned logs have different guarantees. Read the [proof model](docs/guide/proof-model.md) and [whitepaper](docs/mjn-whitepaper.md).

Revocation withdraws authority while retaining tombstones and provenance. Erasing content or wrapped keys is not deletion of signed history; the primitive's name is not proof of universal propagation.

## What you can do

- Run a kernel and compose identity, profile, connection, messaging and media services through their public contracts.
- Provision agents under the verified personal or organization owner, with separate employee acceptance, live controller authority and a blocking one-time Local key download. The [kernel identity guide](apps/kernel/README.md#identity-and-app-integration) explains retained-DID revocation, grants and DM membership.
- Install full-SHA staff templates or claim business owner boxes with one-time encrypted key delivery; inspect template/access readiness without treating installation as proof of owner ingress. Follow the [provisioner guide](docs/agents/envelope-provisioner.md) and [owner-box runbook](deploy/owner-box/README.md).
- Connect providers, curate offered models and inspect agent-own sealed-key metadata and recent speaker attribution. Billing follows the credential owner; discovery and labels confer no authority. See [connectors and inference](apps/kernel/README.md#connectors-and-inference).
- Connect a remote OAuth MCP server for one agent, then approve exact tools separately from OAuth and live delegation. The [remote MCP guide](docs/remote-mcp-connectors.md) explains read-only defaults, sealed custody and next-call revocation.
- Select an exact GitHub credential audience and matching slot when issuing grants; inspect slot account identity and live dependent grants before confirming removal. Personal and acting-org contexts remain separate.
- Use stock gh and git through the plugin-supplied, UID-gated loopback GitHub messenger. Short-lived tokens bind one live grant and consent; no token goes into command environment or config. The [GitHub runbook](docs/agents/github-git-read-proxy.md) defines minting, HTTP-outcome records, setup and remaining live rollout.
- Manage native Imajin MCP scopes in verified personal or human org-admin context without changing another identity's state. Agent consent is separate; generated OpenClaw MCP declarations remain disabled until caller-bound runtime authentication is verified. Follow the [MCP runbook](docs/ops/openclaw-mcp.md).
- Link a personal bot's verified Telegram sender through private owner approval; admission rechecks the stored owner and binding on every message. Hosted organization chat separately requires current owning-org membership. See the [kernel guide](apps/kernel/README.md#personal-owner-channel-linking).
- Configure sealed main-session notification wakes, explicit semantic memory and the production-evidence-gated passthrough updater through [first boot](docs/agents/openclaw-first-boot.md). Gateway startup and real wake delivery need separate proof.
- Review app upstream consent, share media through authenticated recipient claims, inspect collecting documents and signed approvals, and attribute content or settle supported payments through the [integration guide](docs/developer-guide.md).
- Read an organization's [corpus](apps/corpus/README.md) through live human membership or explicit owner grants; delegated agents need scoped, target-bound authority. Owner/admin writes, scheduled sync, verified webhooks and decision-filtered evidence retain signed history when sources are removed.
- Reconcile signed incurred usage with independently authorized billed statements; [cost reporting](docs/DEVELOPER.md#incurred-only-cost-reports) distinguishes active meters from dormant readers and the still-disabled public cost estimate.
  [Local compute metering](packages/usage-emitter-local-compute/README.md) records host-identity infrastructure quantities, not dollar pricing or proof of live installation.

The [kernel guide](apps/kernel/README.md) owns detailed capabilities and limits. Chat uses TLS in transit and stores plaintext at rest on the hosting node in `chat.messages_v2.content`. Push notifications carry the first 200 characters of the message preview. Message encryption is planned but not implemented; public key bundles do not protect current messages. See [security disclosures](SECURITY.md). Source support is not deployment or live acceptance evidence.

## Kernel vs. apps

A node operator runs the kernel, not a calendar. Apps built on Imajin have separate identities, repositories and deployment contracts. They use scoped public APIs, not kernel-internal imports or another service's tables. Follow the [registered-app contract](docs/REGISTRATION.md).

The [kernel boundary map](docs/architecture/KERNEL-BOUNDARY.md) distinguishes retained trust services from the agent-operations extraction target and missing public seams. It is a design map, not completed extraction; inference and session-command dispositions remain recommendations awaiting a ruling.

| Workspace directory | Responsibility | Owned README |
|---|---|---|
| `apps/broker-agent` | Internal Telegram broker agent surface | [broker-agent](apps/broker-agent/README.md) |
| `apps/corpus` | Internal owner-DID retrieval daemon | [corpus](apps/corpus/README.md) |
| `apps/kernel` | The six primitives and shared rails; not a third-party app | [kernel](apps/kernel/README.md) |

Independently owned apps:

| App | What you compose | Owned README |
|---|---|---|
| coffee | Tips and support | [coffee](https://github.com/ima-jin/coffee/blob/main/README.md) |
| dykil | Surveys and responses | [dykil](https://github.com/ima-jin/dykil/blob/main/README.md) |
| events | Event pages, tickets and check-in | [events](https://github.com/ima-jin/events/blob/main/README.md) |
| learn | Courses and learning | [learn](https://github.com/ima-jin/learn/blob/main/README.md) |
| links | Link-in-bio pages | [links](https://github.com/ima-jin/links/blob/main/README.md) |
| market | Listings and purchases | [market](https://github.com/ima-jin/market/blob/main/README.md) |

Source extraction is not operational acceptance or proof of a legacy import. App schemas and data stay app-owned; rollback uses each app's reviewed prior deployment ref, not a removed kernel copy.

## Build an app

Start from the [app template](https://github.com/ima-jin/imajin-app-template/blob/main/README.md) and [registration contract](docs/REGISTRATION.md). Use [auth-client](packages/auth-client/README.md) for app-owned sign-in and isolated session handlers; add other published SDKs only as needed.

```bash
npm install @ima-jin/auth-client
```

External consumers use `@ima-jin/*`; workspace imports use `@imajin/*`. The [publish pipeline](docs/npm-publishing.md) rewrites scope and strips the private flag in the publish copy. That flag is not publication evidence. Registry links below are live metadata, not pinned compatibility promises.

For database consumers, the [DB guide](packages/db/README.md) separates server and browser entries, explicit vault-sourced initialization and process allocation checks. Source support for patched Next 14 does not establish registry publication or fleet rollout.

## Packages (SDK)

Rows are generated from workspace manifests, with source-grounded summaries where needed. Public availability is checked against anonymous npm metadata, never inferred from `private: true`.

### Core SDK and workspace libraries

| Workspace package | What it provides | External availability |
|---|---|---|
| [`@imajin/auth`](packages/auth/package.json) | Authentication, scoped authorization, DID helpers, signing and verification | [npm metadata](https://registry.npmjs.org/@ima-jin/auth/latest) |
| [`@imajin/auth-client`](packages/auth-client/package.json) | App sign-in, session management and Next.js route handlers | [npm metadata](https://registry.npmjs.org/@ima-jin/auth-client/latest) |
| [`@imajin/bus`](packages/bus/package.json) | Event publishing, consent brokering and ordered reactor chains | Workspace-only (not on public npm) |
| [`@imajin/chat`](packages/chat/package.json) | Chat components, message rendering and real-time hooks | Workspace-only (not on public npm) |
| [`@imajin/cid`](packages/cid/package.json) | Deterministic CIDv1 helpers | [npm metadata](https://registry.npmjs.org/@ima-jin/cid/latest) |
| [`@imajin/config`](packages/config/package.json) | Service routing, session configuration and route helpers | [npm metadata](https://registry.npmjs.org/@ima-jin/config/latest) |
| [`@imajin/db`](packages/db/package.json) | Shared Postgres and Drizzle database primitives | [npm metadata](https://registry.npmjs.org/@ima-jin/db/latest) |
| [`@imajin/dfos`](packages/dfos/package.json) | Identity-chain verification and content publishing | Workspace-only (not on public npm) |
| [`@imajin/email`](packages/email/package.json) | Email delivery, templates and QR generation | Workspace-only (not on public npm) |
| [`@imajin/emit`](packages/emit/package.json) | Service-scoped operational event emission | Workspace-only (not on public npm) |
| [`eslint-config-imajin`](packages/eslint-config-imajin/package.json) | Shared ESLint flat config for imajin-ai monorepo | Workspace-only (not on public npm) |
| [`@imajin/fair`](packages/fair/package.json) | Attribution types, validation, manifest building and React components | [npm metadata](https://registry.npmjs.org/@ima-jin/fair/latest) |
| [`@imajin/input`](packages/input/package.json) | Composable text, voice, location and attachment inputs | Workspace-only (not on public npm) |
| [`@imajin/llm`](packages/llm/package.json) | Provider adapters, tool contracts and usage-cost calculation | Workspace-only (not on public npm) |
| [`@imajin/logger`](packages/logger/package.json) | Structured logging and request middleware | [npm metadata](https://registry.npmjs.org/@ima-jin/logger/latest) |
| [`@imajin/media`](packages/media/package.json) | Media browser, asset display and reference resolution for Imajin apps (alpha). | [npm metadata](https://registry.npmjs.org/@ima-jin/media/latest) |
| [`@imajin/money`](packages/money/package.json) | Currency-safe amounts, signed FX snapshots and rate caching | Workspace-only (not on public npm) |
| [`@imajin/notify`](packages/notify/package.json) | Credential-provider-backed notification and broadcast client | Workspace-only (not on public npm) |
| [`@imajin/onboard`](packages/onboard/package.json) | React onboarding gate for handle and identity setup in Imajin apps (alpha). | [npm metadata](https://registry.npmjs.org/@ima-jin/onboard/latest) |
| [`@imajin/provision-bootstrap`](packages/provision-bootstrap/package.json) | Compiled service-bootstrap provisioning entrypoint | Workspace-only (not on public npm) |
| [`@imajin/tokens`](packages/tokens/package.json) | Design tokens | [npm metadata](https://registry.npmjs.org/@ima-jin/tokens/latest) |
| [`@imajin/trust-graph`](packages/trust-graph/package.json) | Pod membership traversal and trust-graph queries | Workspace-only (not on public npm) |
| [`@imajin/ui`](packages/ui/package.json) | Shared UI components and theming for Imajin apps (alpha). | [npm metadata](https://registry.npmjs.org/@ima-jin/ui/latest) |
| [`@imajin/vault-core`](packages/vault-core/package.json) | Vault models, integrity verification, sealing and delegation | [npm metadata](https://registry.npmjs.org/@ima-jin/vault-core/latest) |

### Plugin and harness surface

The external [OpenClaw plugin](https://github.com/ima-jin/openclaw-imajin-plugin) owns agent signing and the GitHub credential cache. The envelope, provisioner, channel, transport, reflex guard and usage emitters have distinct responsibilities. Calling-agent transport has no shared-credential fallback; explicit non-agent host compatibility is a separate deployment mode.

| Workspace package | What it provides | External availability |
|---|---|---|
| [`@imajin/claw-envelope`](packages/claw-envelope/package.json) | Harness-neutral context envelopes and agent identity bootstrap | Workspace-only (not on public npm) |
| [`@imajin/claw-provisioner`](packages/claw-provisioner/package.json) | Operator-executed provision-record runner and owner-box Control UI proxy | Workspace-only (not on public npm) |
| [`@imajin/nanoclaw-imajin-channel`](packages/nanoclaw-imajin-channel/package.json) | DID-addressed chat bridge and token/usage sidecars | Workspace-only (not on public npm) |
| [`@imajin/openclaw-infer-passthrough`](packages/openclaw-infer-passthrough/package.json) | Calling-agent inference and MCP transport; plugin-supplied GitHub messenger | Workspace-only (not on public npm) |
| [`@imajin/openclaw-reflex-guard`](packages/openclaw-reflex-guard/package.json) | Deterministic outbound instruction checks and reflex scaffold | Workspace-only (not on public npm) |
| [`@imajin/usage-emitter-claude-code`](packages/usage-emitter-claude-code/package.json) | External incurred-usage observations from local harness sessions | Workspace-only (not on public npm) |
| [`@imajin/usage-emitter-local-compute`](packages/usage-emitter-local-compute/package.json) | Host-identity local compute metering for vLLM, corpus, Whisper and Ollama. | Workspace-only (not on public npm) |

## Project status

Use the manifests above for source inventory and the [usage contract](https://jin.imajin.ai/usage/api/spec) for signed per-DID usage. Public cumulative cost publication remains off pending a reviewed green coverage audit and explicit enablement; no static identity count, unsigned inference-cost estimate or stale repository metric is asserted. Source and registry publication do not establish a production deployment.

## Docs / RFCs / spec

- [Integration guide](docs/developer-guide.md), [guide index](docs/guide/README.md) and [canonical positioning](docs/POSITIONING.md).
- [llms.txt](apps/kernel/public/llms.txt) and [llms-full.txt](apps/kernel/public/llms-full.txt): concepts, integration flows and service-spec links. Specs are the route catalogue.
- [Canonical patterns](docs/guide/canonical-patterns.md), [migration discipline](docs/MIGRATIONS.md) and [whitepaper](docs/mjn-whitepaper.md).
- [Relay admission and public index](docs/relay-dfos-peer-admission.md): non-authoritative discovery hints, signed proof records and asynchronous projection catch-up.
- [RFC index](docs/canon/rfcs/INDEX.md): design records with their own status, not implementation evidence.
- [Conformance and entity boundary](docs/canon/rfcs/RFC-21-imajin-conformance-suite.md): the proposed protocol-steward/reference-build split depends on a demonstrable suite, not an assertion that federation or that legal structure is complete.
- [Build log](apps/kernel/content/build-log.md) and [process log](apps/kernel/content/process-log.md): historical records, separate from current guidance.

## Contributing

Read [AGENTS.md](AGENTS.md), [canonical patterns](docs/guide/canonical-patterns.md) and the [PR checklist](docs/PR-CHECKLIST.md). Work in an isolated worktree. Run affected tests while iterating and `pnpm --silent test:agent` once for final validation; use agent build/lint/typecheck commands.

Only the reviewed Release workflow changes manifest versions. Its repository-scoped GitHub App installation token opens the release PR; CI starts on the native `pull_request` event. Configure the Actions variable `RELEASE_APP_ID` and secret `RELEASE_APP_PRIVATE_KEY` with the repository-scoped App's Contents and Pull requests read/write permissions. Keep the Actions PR-creation setting OFF; no PAT, manual release PR, hand tag or bypass actor. Publication follows a successful production-gated deploy at its exact SHA, npm first then GitHub Packages; the publisher has its own production environment. See [publishing and release setup](docs/npm-publishing.md).

Full CI validates PRs into main and merge groups, not main pushes or release-target docs PRs. Dev deployment verifies merge-group CI for the exact SHA. Fork PRs need the separate trusted follow-up, not the ordinary **NOT SCANNED** compatibility skip. Check the exact analyzed revision, quality gate OK and zero OPEN/CONFIRMED issues; no checks or a skip is not a scan. Release-target docs defer CI/Sonar to their release PR, never manual dispatch. See [deploy posture](docs/ops/DEPLOY-POSTURE.md).

## Security

Read [SECURITY.md](SECURITY.md) for trust boundaries and implementation limits. User signatures, node assertions and logs are distinct. Specs and fixture tests do not prove live deployment, federation acceptance or host custody.

## A note on use

A general-purpose tool can be used well or badly. The commitment is legibility, not a promise to make misuse impossible: authority, disclosure and signed actions should leave an inspectable record, including our own. A signature establishes who asserted a claim, not its truth. Soft-identity activity and unsigned logs are not user signatures.

Inspect the proof model and current security limits rather than treating an accountability promise as evidence that every revocation or security use case is implemented.

## License

[Imajin Network License](LICENSE.md), **not MIT**. Source-available, with notice requirements and network-participation conditions for covered commercial organizations above CAD $1 million annual revenue. The license defines conditions and exemptions; this summary does not replace it.

<!-- Connector grant reader migration tracked in #3653. -->
