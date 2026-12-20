import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export const INVENTORY_SCOPE = 'tailscale:read';
export const POLL_INTERVAL_MS = 15 * 60_000;
export const STALE_INTERVALS = 3;

export class TailscaleError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export interface TailnetConfig {
  tailnet: string;
  tags: string[];
}

export interface OAuthCredential {
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
}

export interface TailnetDevice {
  id: string;
  hostname: string;
  addresses: string[];
  tags: string[];
  os: string;
  online: boolean | null;
  lastSeen: string | null;
  expires: string | null;
  keyExpiryDisabled: boolean;
}

export interface InventoryState extends TailnetConfig {
  connected: boolean;
  lastSuccessAt: string | null;
  lastAttemptAt: string;
  devices: TailnetDevice[];
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TailscaleError(400, 'Expected an object');
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/** Only OAuth client credentials; a personal API token is never accepted. */
export function parseConnection(value: unknown): { config: TailnetConfig; credential: OAuthCredential } {
  const input = record(value);
  if (Object.keys(input).some(key => !['tailnet', 'tags', 'clientId', 'clientSecret', 'webhookSecret'].includes(key))) {
    throw new TailscaleError(400, 'Unknown connection field');
  }
  if (!text(input.tailnet, 253) || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(input.tailnet)) {
    throw new TailscaleError(400, 'A tailnet name is required');
  }
  if (!Array.isArray(input.tags) || input.tags.length < 1 || input.tags.length > 32
    || input.tags.some(tag => !text(tag, 100) || !/^tag:[a-zA-Z][a-zA-Z0-9-]*$/.test(tag))) {
    throw new TailscaleError(400, 'Choose 1–32 explicit tag:name tags; wildcards are not allowed');
  }
  if (!text(input.clientId, 256) || !/^[a-zA-Z0-9_-]+$/.test(input.clientId)) {
    throw new TailscaleError(400, 'A valid OAuth client ID is required');
  }
  if (!text(input.clientSecret, 2048) || !/^tskey-client-[a-zA-Z0-9_-]+$/.test(input.clientSecret)) {
    throw new TailscaleError(400, 'Use an OAuth client secret, not a personal API token');
  }
  if (!text(input.webhookSecret, 2048) || input.webhookSecret.trim() !== input.webhookSecret) {
    throw new TailscaleError(400, 'A webhook signing secret is required');
  }
  return {
    config: { tailnet: input.tailnet, tags: [...new Set(input.tags as string[])] },
    credential: { clientId: input.clientId, clientSecret: input.clientSecret, webhookSecret: input.webhookSecret },
  };
}

function dateOrNull(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

/** Filter BEFORE projection or persistence. Never spread provider objects. */
export function projectDevices(payload: unknown, tags: readonly string[]): TailnetDevice[] {
  const root = record(payload);
  if (!Array.isArray(root.devices)) throw new TailscaleError(502, 'Invalid Tailscale device response');
  return root.devices.flatMap((value): TailnetDevice[] => {
    const device = record(value);
    if (!Array.isArray(device.tags) || !device.tags.some(tag => typeof tag === 'string' && tags.includes(tag))) return [];
    if (!text(device.id, 256) || !text(device.hostname, 253) || !text(device.os, 100)
      || !Array.isArray(device.addresses) || device.addresses.some(ip => typeof ip !== 'string' || !isIP(ip))
      || device.tags.some(tag => !text(tag, 100))) {
      throw new TailscaleError(502, 'Invalid tagged device response');
    }
    return [{
      id: device.id, hostname: device.hostname, addresses: device.addresses as string[],
      tags: device.tags as string[], os: device.os,
      online: typeof device.connectedToControl === 'boolean' ? device.connectedToControl : null,
      lastSeen: dateOrNull(device.lastSeen), expires: dateOrNull(device.expires),
      keyExpiryDisabled: device.keyExpiryDisabled === true,
    }];
  });
}

/** Tailscale v1 HMAC protocol, with a symmetric five-minute replay window. */
export function verifyWebhook(body: string, header: string | null, secret: string, now = Date.now()): boolean {
  const match = /^t=(\d{1,12}),v1=([a-fA-F0-9]{64})$/.exec(header ?? '');
  if (!match || Math.abs(now / 1000 - Number(match[1])) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${match[1]}.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

/** Events trigger a fresh list; their personal-device names/data are never stored. */
export function validateEvents(body: string, tailnet: string): void {
  let events: unknown;
  try { events = JSON.parse(body); } catch { throw new TailscaleError(400, 'Invalid event JSON'); }
  if (!Array.isArray(events) || events.length < 1 || events.length > 100
    || events.some(event => !event || typeof event !== 'object' || event.tailnet !== tailnet
      || event.version !== 1 || typeof event.type !== 'string')) {
    throw new TailscaleError(400, 'Events must belong to the configured tailnet');
  }
}

export function inventoryView(state: InventoryState | undefined, now = Date.now()) {
  return {
    tailnet: state?.tailnet ?? null,
    tags: state?.tags ?? [],
    connected: state?.connected ?? false,
    lastSuccessAt: state?.lastSuccessAt ?? null,
    lastAttemptAt: state?.lastAttemptAt ?? null,
    devices: state?.devices ?? [],
    stale: !state?.connected || !state.lastSuccessAt
      || now - Date.parse(state.lastSuccessAt) >= POLL_INTERVAL_MS * STALE_INTERVALS,
    pollIntervalSeconds: POLL_INTERVAL_MS / 1000,
    staleAfterMissedIntervals: STALE_INTERVALS,
  };
}
