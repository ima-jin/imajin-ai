/** Stable, secret-free error for server components that cannot return HTTP. */
export class VaultNotReadyError extends Error {
  readonly status = 503;

  constructor() {
    super('Kernel not ready: required vault credentials unavailable');
    this.name = 'VaultNotReadyError';
  }
}

export const VAULT_NOT_READY = {
  error: 'Kernel not ready: required vault credentials unavailable',
  status: 503,
} as const;
