/** Lazy so unrelated human/service authentication keeps its existing dependency boundary. */
export async function boxRecipientBinding(recipientDid: string, ownerDid?: string) {
  const { requireBoxRecipient } = await import('./box-claims');
  return requireBoxRecipient(recipientDid, ownerDid);
}

/** Recipient selectors cannot substitute a personal/org session for box possession. */
export async function boxVaultAccess(identity: { id: string; subtype?: string; actingAs?: string; actingFor?: string }, ownerDid?: string) {
  if (identity.subtype !== 'box') return true;
  if (identity.actingAs || identity.actingFor) return false;
  try {
    await boxRecipientBinding(identity.id, ownerDid);
    return true;
  } catch {
    return false;
  }
}

export async function boxIdentityActive(identity: { id: string; subtype: string | null }): Promise<boolean> {
  if (identity.subtype !== 'box') return true;
  try {
    await boxRecipientBinding(identity.id);
    return true;
  } catch {
    return false;
  }
}
