/** Import-light shared discriminator; a label alone never grants decision authority. */
export const SESSION_RESET_DECIDE = 'session-reset:decide';
export const SESSION_RESET_CUSTODY_PURPOSE = 'operator.session-reset';

export function isSessionResetApproval(row: { source: string; kind: string }): boolean {
  return row.source === 'session-reset' && row.kind === 'session-reset:once';
}
