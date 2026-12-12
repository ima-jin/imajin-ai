# Owner-box identity claim
This is the first-boot identity claim only. Template install, gateway setup,
delegation capabilities and SSH/access provisioning are separate operations.
The business instance must already exist with target `owner-box`. Discover its
ID under the verified business context at `/auth/api/agents/instances`.

Generate cloud-init from a reviewed checkout (arguments contain public selectors
only), then supply the resulting file as Ubuntu 24.04 VM user-data:

```bash
node deploy/owner-box/cloud-init.mjs https://jin.imajin.ai inst_INSTANCE > /tmp/imajin-cloud-init.yaml
```

Cloud-init installs Ubuntu's Node.js package and the dependency-free runner in a
non-login `imajin-runner` system account. The oneshot service prints the
12-character code to the VM console and systemd journal. On `/jin`, select the
business identity, find the agent's identity card, enter that code and press
**Sign & approve box** within ten minutes. The current human owner signs; admin
or ordinary membership is not key-export authority.

The independent exchange credential and ephemeral box private key remain in
`/var/lib/imajin-runner/claim.json` (0600). They never appear in console output,
cloud-init user-data, command arguments or the owner's browser. Only the box can
decrypt the one exchange's ciphertext. The final plugin-format `{privateKey,
publicKey}` is atomically published as
`/var/lib/imajin-runner/agent-keypair.json`, 0600 inside a 0700 runner-owned
directory. The existing passthrough/plugin `keypairPath` must point to that exact
file, and its process must run as `imajin-runner`; do not copy the key or widen
permissions. The later template install consumes this path.

Restarts preserve pending approval and do not reclaim an installed identity.
Expiry, a lost exchange response or interruption after the kernel consumed the
claim fails closed. There is deliberately no automatic identity replacement or
second export. An expired unconsumed bootstrap can be retried on a fresh VM
after the pending request expires; preserve the abandoned VM's history. A
consumed/lost identity requires an explicit future recovery ceremony.

The kernel uses existing Tier 0 vault custody and transient in-process
decryption before resealing. This is not zero-custody. Tier 1, suspended
identities, ambiguous/revoked/expired grants and tampered history refuse
delivery. Generic vault fetch and existing provision bundles cannot retrieve
instance agent keys. No new database tables or schema migrations are required.
See the [auth spec](../../apps/kernel/api-spec/auth.yaml) for wire contracts.
