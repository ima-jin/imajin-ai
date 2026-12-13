/** Closed, fixed-order observation grammar; no diagnostics or credentials. */
export function tailnetMessage(input) {
  return JSON.stringify(['imajin.owner-box.tailnet.v1', input.instanceId, input.configId,
    input.status, input.joined, input.tagApplied, input.tailnet, input.ips, input.dnsName,
    input.sshdListening, input.at, input.nonce]);
}

/** Suggested merge fragment only; it is never sent to a Tailscale API. */
export function tailnetPolicyFix(tag) {
  return {
    who: 'owner', href: 'https://login.tailscale.com/admin/acls',
    control: 'Open access controls in your tailnet',
    snippet: JSON.stringify({
      tagOwners: { [tag]: ['autogroup:admin'] },
      grants: [{ src: ['autogroup:member'], dst: [tag], ip: ['tcp:22'] }],
    }, null, 2),
  };
}
