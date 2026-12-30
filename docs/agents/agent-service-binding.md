# Agent DID and the `serviceOf` binding

Refs [#2407](https://github.com/ima-jin/imajin-ai/issues/2407) (RFC-31 v2 Phase 1) under the
Agent Runtime epic [#1758](https://github.com/ima-jin/imajin-ai/issues/1758). Spec: `docs/canon/rfcs/RFC-31-agent-execution-sandbox.md`.

## 1. What this is

An agent is a first-class DID: `scope = 'actor'`, `subtype = 'agent'` on `auth.identities`. It is **in
service of** one or more principal DIDs (humans, groups, businesses, other agents). One agent may serve
many principals; one principal may have many agents.

That relation — `serviceOf` — is the binding between a principal and the harness instance running its
agent. **The kernel addresses the agent DID, never a gateway.** Where the instance runs (a laptop
OpenClaw today, a provisioned container tomorrow) is a property of the live connection, not of the
identity.

## 2. Data model — no new tables

`serviceOf` is a **read-only view** over legacy personal membership bindings and
signed business-instance lifecycle events:

```
serviceOf(agent → principal)  ≡  an active auth.identity_members row
                                  identity_did = <principal>, member_did = <agent>, role = 'agent',
                                  removed_at IS NULL
                                  AND the member is an actor/agent identity that is not suspended
```

The legacy membership row is the same row `resolveAgentAuthority()`
(`src/lib/auth/agent-authority.ts`) reads for `X-Acting-For` / `register_also`.
Organization minting does not write those membership links: org authority requires
explicit delegation grants. Code: `apps/kernel/src/lib/auth/agent-service.ts`.

For business-owned instances, the binding is projected from the verified
`instance.created` through `instance.destroyed` history in `auth.attestations`
(`context_type = agent.instance`). The agent must still be an active, non-suspended
`actor/agent`. Destroyed instances no longer appear in either binding view; their
identity, encrypted key and signed history remain retained. This path adds no
membership rows and is not consulted by `resolveAgentAuthority()`.

An exclusively self-owned active agent/presence must first use **Claim a
self-owned agent or presence** on `/auth/agents`. The current human and target
agent sign the same five-minute, one-use kernel challenge bound to the target,
effective personal/org owner and human actor. Org claims require a live human
owner with auth access, not admin/controller/grant authority. The atomic
membership transfer retains the removed self-owner row and both proofs in
node-signed `identity.owner.transferred` history. Prior provisions, instance,
adoption or ownership-transfer history refuse claiming. Claim preserves the
DID/key and existing registration/self-consent; it creates no instance binding,
runtime or capability. Continue with explicit owner binding and separate grants.

Existing agent/presence DIDs can then record an owner-countersigned
`existing-agent` genesis from `/auth/agents`, using the canonical
`bindExistingAgentOwner` writer rather than creating membership or instance
rows manually. This lane requires the target's unique live owner membership
and current human-key proof under the verified personal/org owner; org contexts
require a live auth-enabled owner, not admin/controller/grant authority alone.
Any provision or retained instance history blocks binding. Signed retirement
retains the DID/key and history, withdraws this binding and permanently prevents
rebinding without revoking unrelated credentials/grants. These binding-only
records are excluded from business runtime list/detail/transition management;
they do not create or start a runtime. See the
[kernel identity guide](../../apps/kernel/README.md#identity-and-app-integration)
and auth spec for the owner-binding contract.

`POST /auth/api/agents/instances` accepts `name`, optional full `handle`, `template`
(`owner/repo@ref:path`), `target` (`imajin-ml` or `owner-box`) and `harness`
(`nanoclaw` or `openclaw`). Authenticate as a business or use verified
`x-acting-as` owner/admin context. The agent key is sealed under that business's
profile with a kernel-only vault grant, never returned. Tier 1 custody currently
fails closed. See `/auth/api/spec` for exact create/list/history/action contracts.

The four lifecycle events carry all three placement selectors and a signature over
the complete bus envelope. They describe requested lifecycle state, not successful
runtime deployment. Provisioners execute from the events; the registry never
contacts a runtime. Same-state action retries replay the original signed event.
The history endpoint retains replayable events if bus delivery is unavailable.
The default bus chain also dispatches these events through the target-specific
`registerInstanceRuntime` seam. The kernel registers only `imajin-ml`; an
owner-box adapter may register independently without being called for container
events. Commands are verified against the current kernel key and committed
registry history before execution. A business-row lock serializes execution
with desired transitions across processes. Delayed non-current commands are
ignored; successful command IDs dedupe against verified retained outcomes.
Failures can be retried by repeating the current lifecycle action, which
republishes the same desired event. There is no automatic replay scheduler.

The instance detail read includes `runtimeEvents`, node-signed mechanical
`instance.runtime.succeeded` / `instance.runtime.failed` attestations linked to
the desired event ID and sequence. They are observations, not new desired states;
the `events` array and its signatures are unchanged. Failure codes are fixed
public values, never raw Docker, vault or template-fetch exceptions. Signing is
prepared before host side effects; failed record persistence is retried against
the same deterministic container name. History is retained, never deleted.

Container execution is currently **blocked** on the open imajin-ml isolation
spike and its reviewed host provisioning path. No numeric production caps,
nesting runtime, egress policy or credential-free host transport have been
invented. The kernel's boot registration therefore has no host backend: creation
is acknowledged without booting, and start/stop/destroy append a signed
`provisioning_unavailable` outcome. This does not provision a working container.
`@imajin/claw-provisioner` supplies the injectable adapter contract: resolve the
exact signed template under its business owner, render with claw-envelope,
reconcile one full-instance-ID-derived container, and remove/check absence on
stop or destroy. Its tests use a fake host, not Docker.

Before enabling that backend, supply the reviewed caps and enforced egress and
nesting policy from the spike; reuse an authorized vault/provisioning connection
to `192.168.1.234`; verify the image, rendered files, mounts and environment hold
no credentials; and bind the connector bridge to the org/instance's live scopes.
No host Docker socket mount, arbitrary SSH command or legacy compose stack is a
fallback. Template install steps remain owned by the template, not copied here.
Verification pins both issuer and signature key to the current key published by
`GET /auth/.well-known/kernel-signing-key`, not to a key claimed by the event.
The signed `context_type` must be `agent.instance` and `context_id` must equal
`instanceId`. An unconfigured signing document fails closed; retired keys are not
implicitly trusted by the instance verifier.

Instance agents do not need an `agent_provisions` row. Control-access resolves
their owner through `instanceBindings` when no legacy provision exists, requiring
one signed, non-destroyed, `started` OpenClaw binding matching the registry app's
owner. Existing legacy provisions, including retired ones, remain authoritative
for that path. Live visitor consent and owner or agent-scoped `runtime:operate`
delegation are still required; membership and desired state do not prove runtime
deployment or grant authority. The passthrough release lookup also accepts one
live instance binding matching the self-token authorization's delegator, including
`created` instances so provisioning can fetch its artifact before starting.
Destroyed instances lose both lookups; missing/ambiguous or invalid history never
admits a caller. Passthrough source authorization remains mandatory.

Not part of the view, by design:

- A `role='agent'` row whose member is **not** an `actor/agent` (forged or stale) — the row alone does not
  make an agent.
- A suspended agent, a removed binding, or any other role (`owner`, `member`, ...).
- A grant-only external agent (`delegation_grants` without a membership row, e.g. a knock-accepted
  foreign agent). Those are authorized by their grant; they are not "serving" in the `serviceOf` sense.

## 3. No new authority

Neither the `agent` subtype nor a `serviceOf` entry grants anything. Authority is still decided only by
`resolveAgentAuthority()` (active grant first, then the `role='agent'` membership fallback), which never
reads the subtype and never reads `agent-service.ts`. `agent-service.ts` performs no writes. This is
enforced by tests (`src/lib/auth/__tests__/agent-service.test.ts`, "authority" block).

## 4. API surface (what consumers use)

### Resolve an agent → `serviceOf`

`GET /auth/api/identity/{agentDid}` — existing public endpoint; returns `scope: "actor"`,
`subtype: "agent"`. When the caller is **authenticated and a party to the relation** it also returns
`serviceOf: string[]` (principal DIDs). Parties: the agent itself (its own session DID) and a principal it
serves (session DID, or the group DID via `X-Acting-As`; a principal sees only its own entry). Everyone
else gets the identity without the field. `X-Acting-For` never widens this — only the session DID counts.

This is what a plugin uses to verify "I am bound to principal P": call it with the agent's own
credentials and check `P ∈ serviceOf`.

### Principal → serving agents + connection state

`GET /auth/api/identity/{principalDid}/agents` (session cookie or bearer)

```json
{
  "principal": "did:imajin:…",
  "agents": [
    {
      "did": "did:imajin:…",
      "handle": "veteze-jin",
      "name": "Jin",
      "scope": "actor",
      "subtype": "agent",
      "servingSince": "2026-09-01T00:00:00.000Z",
      "connection": { "state": "connected" }
    }
  ]
}
```

- Only the principal may call it (its own session DID, or the group DID via `X-Acting-As`). `403`
  otherwise — including for an `actor/agent` session and for any call under `X-Acting-For`.
- `connection.state` is `connected | disconnected | unknown`. **`unknown` means the check itself failed**
  (internal key unset, ws-server unreachable); never treat it as `disconnected`.

### In-process (kernel code, e.g. the #2251 router)

`resolveServingAgents(principalDid)` in `src/lib/auth/agent-service.ts` returns the same `agents[]`.
`listServingAgents` / `listServiceOf` are the DB-only halves.

## 5. Live connection = the agent DID's own authenticated WebSocket

The plugin's existing outbound WS (`/ws`, authenticated by session cookie or a `ws-token` `auth` frame) as
the **agent DID** is the registration. `ws-server.js` tracks open sockets per DID (`didSockets`);
connection state is "this DID has ≥ 1 open own socket". Sockets that only hold a `register_also`
delegation for a DID do **not** count — an agent being online must never read as its principal being
online.

`ws-server.js` is a separate CJS process boundary, so Next routes read this through one internal,
read-only route (same family as `did-push`):

`POST /chat/api/internal/did-connections` — header `x-internal-key: $AUTH_INTERNAL_API_KEY`, body
`{ "dids": ["did:imajin:…"] }` (1–50), reply `{ "connected": ["did:imajin:…"] }`. Kernel client:
`src/lib/auth/did-connections.ts`. No new env var.

## 6. `onBehalfOf` convention

The agent acts; the principal delegates. New consumers of this relation record the **agent DID as the
actor** and the **principal DID as the delegator**, matching `delegation_grants.agentDid` /
`delegatorDid`. This PR does not change the meaning of the existing `onBehalfOf` field on any existing
write path (grants' `onBehalfOf` chain, connector/mail signing, `actingFor` attribution): retrofitting those
is a separate, behavior-changing step.

## 7. Known gap (pre-existing, not changed here)

`DELETE /auth/api/agents/:did` soft-removes the *owner* row on the agent identity but not the principal's
`role='agent'` row, and does not revoke grants. A revoked agent therefore still appears in `serviceOf`
(and still resolves under the membership fallback in `resolveAgentAuthority`, exactly as before). The view
tracks the authority rows faithfully; closing the revoke gap is a separate change to the kill switch.
