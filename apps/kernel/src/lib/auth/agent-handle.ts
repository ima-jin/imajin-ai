/** Client-safe handle rules shared by the create form and identity minting. */
const HANDLE_REGEX = /^[a-z0-9_-]+$/;

export function defaultAgentHandle(ownerHandle: string | null | undefined): string {
  return ownerHandle ? `${ownerHandle}-jin` : '';
}

export function agentHandleError(handle: unknown): string | null {
  if (!handle || typeof handle !== 'string') return 'handle is required';
  if (handle.length < 3 || handle.length > 64) return 'Handle must be 3-64 characters';
  if (!HANDLE_REGEX.test(handle)) return 'Handle must be lowercase letters, numbers, underscores, or hyphens';
  if (!handle.endsWith('-jin')) return 'Agent handle must end with -jin';
  return null;
}
