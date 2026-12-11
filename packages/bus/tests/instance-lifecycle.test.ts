import { expect, it, vi } from 'vitest';
vi.mock('@imajin/db', () => ({ getClient: () => async () => [] }));
vi.mock('@imajin/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));
import { getChainConfig } from '../src/config';

it.each(['instance.created', 'instance.started', 'instance.stopped', 'instance.destroyed'])(
  '%s emits the committed signed envelope without a second attestation or executor',
  async type => {
    expect(await getChainConfig(type, 'instance')).toMatchObject({
      eventType: type, source: 'defaults',
      reactors: [{ type: 'emit', config: {}, enabled: true }],
    });
  },
);
