# Integration Guides

How to wire Imajin into specific agent runtimes. Each guide assumes you've read [Getting Started](./getting-started.md) and [The Interface](./the-interface.md).

---

## OpenClaw + Imajin

OpenClaw is the first runtime with a native Imajin integration. The Imajin channel plugin connects OpenClaw sessions to the Imajin kernel — your agent gets a DID, talks through Imajin chat, and has access to the full tool surface.

### How It Works

The OpenClaw Imajin plugin (`extensions/imajin/`) acts as a bridge:

1. **Authentication:** Plugin holds the agent's Ed25519 keypair. On startup, it connects to the kernel via WebSocket and completes challenge-response auth.
2. **Chat as channel:** DM admission and runtime delivery are separate. Direct acceptance links both canonical members; hash-only sends recover recipients only from the effective sender's matching active two-member personal pod. A configured chat-message notification scope is not proof that the plugin consumer is deployed.
3. **Tools as plugin tools:** Imajin kernel tools are exposed as OpenClaw tools. The agent calls `imajin.identity.resolve` in natural language, and the plugin translates to a `tool.call` over the wire protocol.
4. **Chain recording:** Every action the agent takes through the plugin is recorded on its Imajin chain.

### Configuration

Use the generated `plugins.entries.imajin.config` block and
[OpenClaw first-boot guide](../agents/openclaw-first-boot.md). The plugin requires
`nodeUrl`, an `agents` map and `gatewayAgent: "main"` selecting `agents.main`.
That entry binds the agent DID, verified personal/org owner `actAs` and sealed
keypair SecretRef. Seal the keypair through stdin as the gateway OS user/profile,
using the generated store id; never put key material in argv or config.
Top-level `did`/`actAs`/`keypairPath` are only passthrough-updater compatibility
fields and cannot replace the plugin's sealed identity map.

Merge both generated `wsNotifications` blocks and the Gateway hooks block,
then run `openclaw imajin seal-wake --agent main` as the gateway OS user/profile.
Plugin hook tokens use matching store SecretRefs; core `hooks.token` is the
whole `${NAME}` env template, not a SecretRef object. Validate and supervise
the gateway with the generated `gateway-with-wake.mjs`, which resolves that
entry into its child environment only, never argv, config or a temporary file.
The effective owner's credential stays in vault/local-store custody.
Follow [notification wakes](../agents/openclaw-first-boot.md#notification-wakes)
for main-session routing, existing-provision preparation and live verification;
workspace-only re-apply does not install runtime config.

Keep `hooks.defaultSessionKey` equal to both `agent:main:main` notification
targets, with exactly `agent:main:main` and `agent:main:imajin-peer:` allowed
prefixes. Stale main-only pinned bundles fail verification before apply.
Peer-session admission grants no controller authority; workspace-only apply
does not install runtime hooks. Verify sustained gateway startup through the
launcher and real default/peer wakes, not just config validation. Bundles also
declare `mcp.servers.imajin` disabled and credential-free; trusted host caller
binding is still blocked. Follow the [MCP runbook](../ops/openclaw-mcp.md) before
enabling a separately verified isolated one-agent OAuth profile. The org's native
MCP management card retains the selected human/org-admin context and is not an
agent-login switch.

### What You Get

For a business-owned box rather than a Local download, follow the
[owner-box claim and install contract](../../deploy/owner-box/README.md).
The template receives an opaque `store` or `exec` SecretRef unchanged, not a
key file; claim approval does not issue capability or GitHub grants. Use the
[Control UI ingress](../../deploy/openclaw/README.md) for browser access through
Imajin login, live owner/scoped operator checks and explicit device pairing.
Do not expose the gateway ports directly.

- Agent identity on the Imajin network
- Chat through admitted DM relationships, subject to plugin consumer support
- Tool access gated by delegation chain
- Signed audit trail of every action
- Workspace persistence in `.jin/openclaw/`

### Migrating OpenClaw's model providers to the kernel passthrough

For pull-based release deployment, use the tracked
[systemd updater runbook](../../deploy/infer-passthrough/README.md) (#3060).
It requires a release tag reachable from main, successful production deployment
evidence for the exact SHA, and mint-backed candidate/live health. It rolls back
failed promotion; one-time host installation remains an operator action.

OpenClaw's own inference calls (its custom-provider model config, separate from the
chat-as-channel bridge above) can also be routed through the kernel's completions
passthrough instead of static per-provider keys in gateway config — see
[`packages/openclaw-infer-passthrough`](../../packages/openclaw-infer-passthrough/README.md)
for the local proxy shim and the step-by-step migration/rollback runbook
(imajin-ai#1926, Phase 4 of the [#1922](https://github.com/ima-jin/imajin-ai/issues/1922)
inference connectors epic).

Stock gh/git uses a separate plugin-supplied GitHub credential channel. The
passthrough is a messenger, never a principal: no token is injected into exec
environment or config, and caller Authorization is ignored. Linux socket-UID
checks bind one agent OS user to the trusted plugin/passthrough services; bound
tokens never fall through to another credential. Follow the
[GitHub runbook](../agents/github-git-read-proxy.md) for explicit grant/audience
selection, non-secret routing and paired kernel HTTP-outcome records.

---

## Flue + Imajin

[Flue](https://github.com/withastro/flue) is Astro's agent harness framework. Imajin complements Flue by providing the layers Flue doesn't address: identity, delegation, attestation, and settlement.

### The Connector

```bash
flue add imajin
```

This generates a TypeScript adapter that:

1. Injects `ImajinAgentEnv` into the Flue session
2. Handles WebSocket connection and DID auth
3. Maps Imajin tool calls to Flue's `defineCommand()` pattern
4. Routes credential isolation through Flue's secret injection

### Usage in a Flue Agent

```typescript
import { defineAgent } from 'flue';
import { imajin } from './connectors/imajin';

export default defineAgent({
  name: 'support-agent',
  connectors: [imajin],
  
  async run(session) {
    const env = session.imajin; // ImajinAgentEnv
    
    // Read unresolved support tickets
    const messages = await env.callTool('chat.read', {
      conversation: 'did:imajin:group:support'
    });
    
    // Process each ticket
    for (const msg of messages.data) {
      // Agent reasoning happens in Flue
      const response = await session.think(`How should I respond to: ${msg.content}`);
      
      // Actions go through Imajin (signed, scoped, recorded)
      await env.callTool('chat.send', {
        conversation: msg.conversationDid,
        content: response
      });
    }
  }
});
```

### What Flue Provides vs. What Imajin Provides

| Concern | Flue | Imajin |
|---------|------|--------|
| Inference / reasoning | ✅ | — |
| Sandbox / execution | ✅ (just-bash) | — |
| Context compaction | ✅ | — |
| Task delegation (fan-out) | ✅ | — |
| Identity | — | ✅ (DIDs) |
| Delegation chains | — | ✅ |
| Audit trail | — | ✅ (append-only chain) |
| Settlement | — | ✅ (.fair + payments) |
| Inter-agent trust | — | ✅ (verifiable history) |
| Human governance | — | ✅ (consent gate, kill switch) |

They're complementary. Flue solves runtime. Imajin solves coordination.

---

## n8n + Imajin

n8n workflows can connect to Imajin through a custom node that wraps the WebSocket protocol.

### Approach

1. **Custom n8n node:** `@imajin/n8n-node` — handles DID auth, tool calls, event subscriptions
2. **Trigger node:** listens for Imajin events (new messages, connection requests) and starts workflows
3. **Action node:** calls Imajin tools (send message, create checkout, upload media)

### Example Workflow

```
[Imajin Trigger: chat.message]
    → [IF: message contains "order"]
        → [Imajin Action: commerce.checkout { ... }]
        → [Imajin Action: chat.send { "Your order link: ..." }]
    → [ELSE]
        → [Imajin Action: chat.send { "How can I help?" }]
```

The n8n workflow is the runtime. Imajin handles identity, signing, and settlement. The agent's chain records every workflow execution.

### Workspace

n8n state persists in `.jin/n8n/` — workflow configs, execution logs, cached data. Multiple runtimes (n8n + OpenClaw + Flue) can share an agent's workspace without collision.

---

## Custom TypeScript + Imajin

For agents that don't use a framework — just TypeScript and a WebSocket.

### Standalone Client

```bash
npm install @imajin/agent-client
```

```typescript
import { ImajinClient } from '@imajin/agent-client';

const client = await ImajinClient.connect({
  kernelUrl: 'wss://jin.imajin.ai/agent/ws',
  privateKey: process.env.AGENT_PRIVATE_KEY,
  did: 'did:imajin:7Kx9...',
});

// client implements ImajinAgentEnv
console.log(client.did);          // "did:imajin:7Kx9..."
console.log(client.principal);    // "did:imajin:5Qn8..."
console.log(client.grants);       // { tier: "operator", tools: [...] }

// Use the full tool surface
const conversations = await client.callTool('chat.conversations', {});
const balance = await client.callTool('commerce.balance', {});

// Listen for events
client.on('chat.message', async (msg) => {
  // Your agent logic here
  await client.callTool('chat.send', {
    conversation: msg.conversationDid,
    content: 'Acknowledged!'
  });
});

// Clean shutdown
await client.close();
```

### What You're Responsible For

When using the standalone client, your code handles:
- **Inference** — call OpenAI, Anthropic, local models, whatever
- **Orchestration** — multi-step workflows, parallel tasks, retries
- **State management** — use `workspace.write`/`workspace.read` for persistence

Imajin handles:
- **Identity** — your agent has a DID and a chain
- **Authorization** — every tool call is grant-checked
- **Attribution** — .fair manifests track contributions
- **Settlement** — payments route through the protocol
- **Audit** — every action is signed and recorded

---

## Any Language

The wire protocol is WebSocket + JSON. If your language can open a WebSocket and sign bytes with Ed25519, it can be an Imajin agent.

1. Connect to `wss://jin.imajin.ai/agent/ws`
2. Complete the challenge-response auth (sign nonce with Ed25519)
3. Send `tool.call` messages with signed payloads
4. Receive `tool.result` and `event.push` messages

No SDK required. The protocol is the interface.

---

*Next: [Examples →](./examples.md)*
