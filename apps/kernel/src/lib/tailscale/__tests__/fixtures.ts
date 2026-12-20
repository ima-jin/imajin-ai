import { randomBytes } from 'node:crypto';
import type { InventoryState } from '../protocol';

// Ephemeral test-only material, generated at runtime; no credential fixtures in source.
export function connectionInput() {
  return {
    tailnet: 'veteze.github', tags: ['tag:jin'],
    clientId: randomBytes(12).toString('hex'),
    clientSecret: `tskey-client-${randomBytes(24).toString('hex')}`,
    webhookSecret: randomBytes(32).toString('hex'),
  };
}

export const tagged = {
  id: 'device-1', hostname: 'owner-box', tags: ['tag:jin'], addresses: ['100.64.0.1', 'fd7a:115c:a1e0::1'],
  os: 'linux', connectedToControl: true, lastSeen: '2026-12-19T00:00:00Z',
  expires: '2027-01-01T00:00:00Z', keyExpiryDisabled: false,
  user: 'not-projected@example.test', nodeKey: 'not-projected', machineKey: 'not-projected',
};
export const personal = { ...tagged, id: 'personal', hostname: 'private-laptop', tags: [] };
export const unselected = { ...tagged, id: 'other-tag', hostname: 'other-box', tags: ['tag:other'] };

export function stateAt(now = Date.now()): InventoryState {
  return {
    tailnet: 'veteze.github', tags: ['tag:jin'], connected: true,
    lastSuccessAt: new Date(now).toISOString(), lastAttemptAt: new Date(now).toISOString(), devices: [],
  };
}
