# Imajin Developer Guide

**identity and authority for AI agents.** Use the trust layer with your agent runtime for identity, delegation, attestation and settlement. Public copy follows the canonical [positioning](../POSITIONING.md); Imajin is alpha.

---

## The Layer Cake

| # | Doc | What You'll Learn |
|---|-----|-------------------|
| 1 | [What is Imajin](./what-is-imajin.md) | What the layer provides, what it doesn't, why a layer instead of a platform |
| 2 | [Core Concepts](./core-concepts.md) | DIDs, delegation chains, attestations, .fair attribution, the chain, progressive trust |
| 3 | [Getting Started](./getting-started.md) | Generate keys, register a DID, authenticate, make your first tool call |
| 4 | [The Interface: ImajinAgentEnv](./the-interface.md) | The universal contract — tool surface, workspace, session, events, wire protocol |
| 5 | [Adapters](./adapters.md) | Build connectors for external platforms with credential isolation + .fair attribution |
| 6 | [Integration Guides](./integration-guides.md) | Wire Imajin into OpenClaw, Flue, n8n, or custom TypeScript |
| 7 | [Examples](./examples.md) | Travel agent, commerce agent, support agent, insurance agent — real patterns |

## Who This Is For

**The forward-deployed engineer.** Someone who walks into a business with six platforms that don't talk to each other and needs to unify identity, data, and agents across all of them. You don't want to rip and replace — you want to wire Imajin in underneath what already exists.

**How to make your own data the source of truth without replacing anything you already use.**

## For Contributors & Coding Agents

- **[Canonical Patterns](./canonical-patterns.md)** — the one correct primitive for each seam (auth, settlement, .fair, checkout identity). Read before writing code at a primitive boundary; do not re-implement these inline.
- **[Legal entity and sealed bank details](../../apps/kernel/README.md#attribution-payments-and-private-records)** — distinct private-record and per-field disclosure contracts; no generic media/vault shortcut.
- **[Corpus ownership and credentials](../../apps/corpus/README.md)** — layered org/own retrieval, checked owner labels, denied-layer metadata, live member authority, continuous sync and retained evidence.
- **[Remote OAuth MCP](../remote-mcp-connectors.md)** — separate tool approval, signed call evidence, org-signed observed-not-authored logs, sealed custody and live revocation.
- **[Channel and hosted-chat admission](../../apps/kernel/README.md#personal-owner-channel-linking)** — personal-owner bot links versus per-message owning-org membership.
- **[Database consumer policy](../../packages/db/README.md)** — server/browser entries, vault initialization and the combined process connection budget; source support is not fleet rollout.
- **[Kernel integration](../../apps/kernel/README.md#attribution-payments-and-private-records)** — recipient-organization payer control, private-record disclosure and current settlement boundaries.

## Security & Boundaries

- **[Proof Model](./proof-model.md)** — what is user-signed vs platform-signed vs merely logged, and what that means for independent verification.
- **[.fair Legal Boundaries](./fair-legal-boundaries.md)** — `.fair` is a machine-readable payout instruction, not a legal instrument. What it does and does not cover.
- **[.fair Settlement Disclosure](./fair-settlement-disclosure.md)** — the three-layer composable disclosure model for settlement lot manifests: floor, community overlay, and subject gates. How to configure per-deployment profiles and unlock on-consent fields via consent grants.
- **[Broker Consent Vocabulary](./broker-consent-vocabulary.md)** — canonical broker purposes, fields, release modes, predicates, and term registries for consent config.
- **[SECURITY.md](../../SECURITY.md)** — responsible disclosure + honest list of known limitations.
- **[Domain ownership](./domain-ownership.md#domain-scoped-credentials)** — verified bindings and grantee-visible Cloudflare zone grants.
- **[Vault SSH deploy](../deploy/vault-ssh-deploy.md)** — purpose-scoped certificates, GitHub OIDC and host/runner requirements.
- **[Inference release deployment](../../deploy/infer-passthrough/README.md)** — exact-SHA production evidence, mint-backed health and rollback.
- **[Agent provisioning](../agents/envelope-provisioner.md)** — owner-prefixed handles, blocking Local key handoff, human-and-agent-signed self-owner claim before separate binding, retained revocation and bootstrap-only deletion limits.
- **[Staff workspaces and memory](../agents/envelope-provisioner.md#staff-workspaces-and-semantic-memory)** — pinned owner-authorized templates, manifest ownership, semantic embeddings and workspace-only degraded recall.
- **[Agent grants and connections](../../apps/kernel/README.md#identity-and-app-integration)** — signed provider-wide re-pinning and explicit owner-signed connections between controlled agents.
- **[Agent controllers and employee binding](../agents/envelope-provisioner.md#organization-employee-and-controller-authority)** — versioned employee acceptance and My agents, live command/SSH authority and distinct org/human evidence.
- **[Notification wakes](../agents/openclaw-first-boot.md#notification-wakes)** — matching map-mode/main-session configuration, agent-only sealed hook custody and delivery checks.
- **[Kernel boundary map](../architecture/KERNEL-BOUNDARY.md)** — trust-layer versus agent-operations extraction design, existing public seams and gaps; no code move implied.
- **[Model and connector discovery](../../apps/kernel/README.md#connectors-and-inference)** — owner-curated offers, known/null limits and metadata-only delegated connector diagnostics.
- **[Usage evidence](../DEVELOPER.md#incurred-only-cost-reports)** — gateway observations, explicit dormant readers, native local-compute quantities, separate billed statements and disabled audit-gated public cost.
- **[Business owner boxes](../../deploy/owner-box/README.md)** — one-time encrypted claim, pinned-template installation, derived readiness cards, profile SSH keys and owner-confirmed tailnet access; distinct from Local key downloads.
- **[Business Agents](../../apps/kernel/README.md#business-instances-and-owner-boxes)** — member read/chat, owner/admin requested lifecycle and incurred/unpriced spend, not runtime health.
- **[Warp dispatch](../../apps/kernel/README.md#operator-lanes)** — principal-registered exact worker selection, environment independence and no hosted retry.
- **[OpenClaw browser access](../../deploy/openclaw/README.md)** — Imajin sign-in, live owner/operator admission, loopback gateway and explicit device pairing.
- **[Agent GitHub access](../agents/github-git-read-proxy.md)** — plugin-only grant-bound mint/cache, UID-authenticated messenger transport, explicit credential audiences, slot dependency warnings and signed HTTP outcomes; live rollout remains separate.

## Quick Links

- **Integration guidance:** [Developer Guide](../developer-guide.md) (concepts, authority and app sign-in)
- **Protocol RFCs:** [docs/canon/rfcs/](../canon/rfcs/) (the "why" behind decisions)
- **Source code:** [github.com/ima-jin/imajin-ai](https://github.com/ima-jin/imajin-ai)
- **.fair spec:** [github.com/ima-jin/.fair](https://github.com/ima-jin/.fair)
- **OpenAPI specs:** [llms.txt](../../apps/kernel/public/llms.txt) links the defined
  service specifications. Fetch the owning service's live spec for schemas,
  authentication and errors; a contract is not a deployment inventory or permission grant.
- **Platform concepts and integration flows:** [llms-full.txt](../../apps/kernel/public/llms-full.txt).
- **[Spec search](https://jin.imajin.ai/spec/search?q=capability):** literal public contract search with source links, unavailable-service reporting and recipient-bound reach discovery.

---

*Imajin is source-available under [INL v1.0](../../LICENSE.md).
The reference kernel is at [jin.imajin.ai](https://jin.imajin.ai).*
