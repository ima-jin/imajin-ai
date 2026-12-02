/**
 * Delegation-policy route registry (#2360) — the inventory, in code.
 *
 * Every owner-mutation route that goes through `enforceRoutePolicy` is listed
 * here with its class. `packages/auth/tests/delegation-policy-coverage.test.ts`
 * fails if a registered route stops calling the helper, or a route calls it
 * with a key that is not registered here. Adding a route to the policy is one
 * line here plus one `enforceRoutePolicy(...)` call in the handler.
 *
 * Keep in sync with the inventory table in docs/auth/delegation-policy.md.
 */

export type MutationClass = "reversible" | "irreversible" | "value-moving";

export interface DelegationRouteEntry {
  class: MutationClass;
  /** Action label echoed in the 403 body (`action`). */
  action: string;
  /** Owning app, e.g. "kernel". */
  app: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  /** Route path as served, with Next.js `[param]` segments. */
  path: string;
  /** Why it is in this class. */
  why: string;
  /**
   * Listed exception to the class rule: while set, a delegate is refused with
   * the owner-countersign 403 even though `class` would let it execute. The
   * value says when the exception can be lifted. Removing it is a one-line
   * change; the coverage test requires a call site for every entry that has it.
   */
  gatedUntil?: string;
}

export const DELEGATION_ROUTES = {
  "kernel.vault.org-held.renew": {
    class: "irreversible", action: "renew", app: "kernel", method: "POST",
    path: "/api/vault/org-held/renew",
    why: "extends private organization key custody only through a human owner/admin countersigned approval",
  },
  "kernel.mail.domain.provision": {
    class: "irreversible", action: "provision", app: "kernel", method: "POST",
    path: "/jin/api/orgs/[ownerDid]/mail-domains",
    why: "creates external sending authority; the owner must countersign",
  },
  "kernel.mail.domain.check": {
    class: "irreversible", action: "check", app: "kernel", method: "POST",
    path: "/jin/api/orgs/[ownerDid]/mail-domains/[domain]/check",
    why: "refreshes external sending authority; the owner must countersign",
  },
  "kernel.github.slot.remove": {
    class: "irreversible", action: "remove", app: "kernel", method: "POST",
    path: "/github/api/disconnect",
    why: "remove=true permanently erases a slot's sealed credential; coarse delegation cannot execute custody destruction",
  },
  "kernel.google.slot.remove": {
    class: "irreversible", action: "remove", app: "kernel", method: "POST",
    path: "/google/api/disconnect",
    why: "remove=true uses the shared irreversible slot credential destruction rail",
  },
  "kernel.quickbooks.slot.remove": {
    class: "irreversible", action: "remove", app: "kernel", method: "POST",
    path: "/quickbooks/api/disconnect",
    why: "remove=true uses the shared irreversible slot credential destruction rail",
  },
  "kernel.vault.import": {
    class: "irreversible", action: "import", app: "kernel", method: "POST",
    path: "/api/vault/import",
    why: "credential custody/disclosure rail: coarse agent delegation cannot enumerate vault metadata or stage input; a real human controls and countersigns import",
  },
  "kernel.identity.owner.propose": {
    class: "value-moving", action: "propose", app: "kernel", method: "POST",
    path: "/auth/api/groups/[groupDid]/transfer-owner",
    why: "proposes reassignment of group ownership",
  },
  "kernel.identity.owner.cancel": {
    class: "value-moving", action: "cancel", app: "kernel", method: "DELETE",
    path: "/auth/api/groups/[groupDid]/transfer-owner",
    why: "withdraws the pending ownership invitation",
  },
  "kernel.identity.owner.accept": {
    class: "value-moving", action: "accept", app: "kernel", method: "POST",
    path: "/auth/api/groups/[groupDid]/transfer-owner/accept",
    why: "accepts ownership and demotes the former owner",
  },
  "media.asset.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/media/api/assets/[id]",
    why: "soft-deletes asset + unlinks files",
  },
  // LISTED EXCEPTION (#2360 ruling b): rename is classified `reversible` (a
  // display-name-only update since #2682), but it stays gated — a delegate gets
  // 403 AGENT_APPROVAL_REQUIRED — until the rename route records `composedBy`
  // (who actually made the change). Drop `gatedUntil` once it does.
  "media.asset.rename": {
    class: "reversible", action: "rename", app: "kernel", method: "PATCH",
    path: "/media/api/assets/[id]",
    why: "filename metadata, version-preserving",
    gatedUntil: "the rename route records composedBy",
  },
  "media.asset.transfer": {
    class: "value-moving", action: "transfer", app: "kernel", method: "POST",
    path: "/media/api/assets/[id]/transfer",
    why: "reassigns owner + .fair seller role",
  },
  "media.asset.upgrade-fair": {
    class: "irreversible", action: "upgrade-fair", app: "kernel", method: "POST",
    path: "/media/api/assets/[id]/upgrade-fair",
    why: "one-way .fair v1.0 to v1.1 upgrade, re-signed",
  },
  "media.asset.settle": {
    class: "value-moving", action: "settle", app: "kernel", method: "POST",
    path: "/media/api/assets/[id]/settle",
    why: "buyer initiates a priced settlement",
  },
  "media.asset.settle-confirm": {
    class: "value-moving", action: "settle-confirm", app: "kernel", method: "POST",
    path: "/media/api/assets/[id]/settle/confirm",
    why: "confirms payment receipt, signs receipt",
  },
  "media.asset.fair-update": {
    class: "value-moving", action: "fair-update", app: "kernel", method: "PUT",
    path: "/media/api/assets/[id]/fair",
    why: "rewrites .fair attribution and splits",
  },
  "media.asset.content-write": {
    class: "reversible", action: "content-write", app: "kernel", method: "PUT",
    path: "/media/api/assets/[id]/content",
    why: "versioned content overwrite",
  },
  "media.asset.recipients": {
    class: "irreversible", action: "recipients", app: "kernel", method: "PUT",
    path: "/media/api/assets/[id]/content",
    why: "frontmatter addressing changes disclose content; the shared save/upload gate requires owner countersign",
  },
  "media.asset.classify": {
    class: "reversible", action: "classify", app: "kernel", method: "POST",
    path: "/media/api/assets/[id]/classify",
    why: "classification metadata",
  },
  "media.asset.folders": {
    class: "reversible", action: "folders", app: "kernel", method: "PUT",
    path: "/media/api/assets/[id]/folders",
    why: "folder membership",
  },
  "media.folder.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/media/api/folders/[id]",
    why: "deletes a folder",
  },
  "media.folder.update": {
    class: "reversible", action: "update", app: "kernel", method: "PATCH",
    path: "/media/api/folders/[id]",
    why: "folder rename/move",
  },
  "media.workspace.history-grant": {
    class: "irreversible", action: "history-grant", app: "kernel", method: "POST",
    path: "/media/api/workspace/history-grant",
    why: "discloses workspace history, no revoke path yet",
  },
  "media.workspace.rollback": {
    class: "reversible", action: "rollback", app: "kernel", method: "POST",
    path: "/media/api/workspace/rollback",
    why: "moves a branch pointer, snapshots immutable",
  },
  "pay.balance.withdraw-request": {
    class: "value-moving", action: "withdraw-request", app: "kernel", method: "POST",
    path: "/pay/api/balance/withdraw/request",
    why: "queues a payout",
  },
  "pay.balance.event-topup": {
    class: "value-moving", action: "event-topup", app: "kernel", method: "POST",
    path: "/pay/api/balance/event-topup",
    why: "moves money into an event balance",
  },
  "pay.balance.topup-emt": {
    class: "reversible", action: "topup-emt", app: "kernel", method: "POST",
    path: "/pay/api/topup/emt",
    why: "initiates a pending e-Transfer top-up; money only moves when the owner sends it (proposal artifact)",
  },
  "pay.balance.topup-stripe": {
    class: "reversible", action: "topup-stripe", app: "kernel", method: "POST",
    path: "/pay/api/topup/stripe",
    why: "creates a hosted Stripe Checkout session; the owner still pays with their own card (proposal artifact)",
  },
  "pay.payment-request.settle": {
    class: "value-moving", action: "settle", app: "kernel", method: "POST",
    path: "/pay/api/payment-requests/[id]/settle",
    why: "marks a payment request settled",
  },
  "pay.payment-request.void": {
    class: "irreversible", action: "void", app: "kernel", method: "POST",
    path: "/pay/api/payment-requests/[id]/void",
    why: "voids a payment request",
  },
  "pay.payment-request.checkout": {
    class: "reversible", action: "checkout", app: "kernel", method: "POST",
    path: "/pay/api/payment-requests/[id]/checkout",
    why: "creates a hosted Stripe Checkout session; the payer still pays with their own card (proposal artifact)",
  },
  "kernel.profile.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/profile/api/profile/[id]",
    why: "deletes a profile",
  },
  "kernel.registry-app.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/api/registry/apps/[appId]",
    why: "deletes a registered app",
  },
  "kernel.registry-app.visibility-widen": {
    class: "irreversible", action: "visibility-widen", app: "kernel", method: "PATCH",
    path: "/api/registry/apps/[appId]",
    why: "widening visibility discloses an app to new people",
  },
  "kernel.chat.conversation.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/chat/api/conversations/[id]",
    why: "deletes a conversation",
  },
  "kernel.chat.message.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/chat/api/d/[did]/messages/[msgId]",
    why: "deletes a message",
  },
  "kernel.connections.connection.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/connections/api/connections/[did]",
    why: "severs a connection",
  },
  "kernel.connections.pod.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/connections/api/pods/[id]",
    why: "deletes a pod",
  },
  "kernel.calendar.entry.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/calendar/api/entries/[id]",
    why: "deletes a calendar entry",
  },
  "kernel.corpus.source.delete": {
    class: "irreversible", action: "delete", app: "kernel", method: "DELETE",
    path: "/auth/corpus/api/source",
    why: "removes a corpus source",
  },
  "media.asset.access": {
    class: "irreversible", action: "access", app: "kernel", method: "PATCH",
    path: "/media/api/assets/[id]/access",
    why: "changing access can disclose content permanently",
  },
  "media.asset.grants": {
    class: "irreversible", action: "grants", app: "kernel", method: "PATCH",
    path: "/media/api/assets/[id]/grants",
    why: "adding grantees discloses content to new DIDs",
  },
  "media.asset.article": {
    class: "reversible", action: "article", app: "kernel", method: "PATCH",
    path: "/media/api/assets/[id]/article",
    why: "article projection metadata",
  },
  "pay.balance.transfer": {
    class: "value-moving", action: "transfer", app: "kernel", method: "POST",
    path: "/pay/api/balance/transfer",
    why: "moves balance between DIDs",
  },
  "pay.balance.gift": {
    class: "value-moving", action: "gift", app: "kernel", method: "POST",
    path: "/pay/api/balance/gift",
    why: "gifts balance to another DID",
  },
  "pay.charge": {
    class: "value-moving", action: "charge", app: "kernel", method: "POST",
    path: "/pay/api/charge",
    why: "charges the owner's balance",
  },
  "pay.escrow.create": {
    class: "value-moving", action: "create", app: "kernel", method: "POST",
    path: "/pay/api/escrow",
    why: "locks funds in escrow",
  },
  "pay.escrow.update": {
    class: "value-moving", action: "update", app: "kernel", method: "PUT",
    path: "/pay/api/escrow",
    why: "releases or refunds escrowed funds",
  },
} as const satisfies Record<string, DelegationRouteEntry>;

export type DelegationRouteKey = keyof typeof DELEGATION_ROUTES;
