import { WarpHostError } from './errors';

/** Worker IDs are exact opaque tokens; lowercase "warp" selects hosted compute. */
export function isWorkerHost(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && /^[A-Za-z0-9_.-]+$/.test(value) && !value.startsWith('warp');
}

/** Unlike optional preferences, a malformed requested target must never disappear. */
export function parseWorkerHost(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isWorkerHost(value)) {
    throw new WarpHostError(400, 'warp_invalid_host',
      'host must be a 1–128 character worker ID using letters, digits, _, . or -; lowercase warp is reserved');
  }
  return value;
}

export function parseWorkerHosts(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100 || !value.every(isWorkerHost)
    || new Set(value).size !== value.length) {
    throw new WarpHostError(400, 'warp_invalid_hosts', 'hosts must be an array of at most 100 distinct worker IDs');
  }
  return value;
}
