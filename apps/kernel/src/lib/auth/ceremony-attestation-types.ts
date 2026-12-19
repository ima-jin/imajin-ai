/**
 * Facts whose authority comes from a dedicated kernel ceremony, not arbitrary
 * signatures or possession of the shared internal API key. Keep this gate
 * independent of vocabulary/registry membership: registering a type cannot
 * authorize minting it.
 */
export function ceremonyAttestationRejection(type: string): string | null {
  if (type === 'chat.instance.refused') return `Attestation type "${type}" requires chat admission`;
  if (type === 'inference.channel-speaker') return `Attestation type "${type}" requires channel speaker admission`;
  if (type.startsWith('profile.ssh-key.')) return `Attestation type "${type}" requires the profile SSH key ceremony`;
  if (type.startsWith('instance.')) return `Attestation type "${type}" requires the agent instance ceremony`;
  if (type === 'cloudflare.mutation') return `Attestation type "${type}" requires the Cloudflare connector`;
  if (type === 'agreement' || type === 'agreement.revoked') {
    return `Attestation type "${type}" requires the document agreement ceremony`;
  }
  if (type.startsWith('delegation.grant.')) {
    return `Attestation type "${type}" requires the delegation grant ceremony`;
  }
  if (type === 'key.rotated') return `Attestation type "${type}" is node-issued only`;
  if (type === 'connection.relationship.label.changed') {
    return `Attestation type "${type}" requires the connection relationship ceremony`;
  }
  if (type === 'domain.verified' || type === 'domain.revoked') {
    return `Attestation type "${type}" requires the verified domain ceremony`;
  }
  return null;
}
