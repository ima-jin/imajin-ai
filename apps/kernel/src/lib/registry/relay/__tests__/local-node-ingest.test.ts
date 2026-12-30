import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';

const log = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@imajin/logger', () => ({ createLogger: () => log }));

import { ingestLocalNodeOperations, registerLocalNodeWriter } from '../local-node-ingest';

beforeEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for('imajin.dfos.local-node-writer'));
  vi.clearAllMocks();
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for('imajin.dfos.local-node-writer'));
});

it('fails closed without a registered writer, without importing SQL or inventing a fallback', async () => {
  expect(await ingestLocalNodeOperations(['signed-operation'])).toBe(false);
  expect(log.error).toHaveBeenCalledWith({}, 'Local node relay writer is not registered');
});

it.each([true, false])('returns the verified writer result %s and preserves the signed bytes', async accepted => {
  const writer = vi.fn().mockResolvedValue(accepted);
  registerLocalNodeWriter(writer);
  expect(await ingestLocalNodeOperations(['original-signed-operation'])).toBe(accepted);
  expect(writer).toHaveBeenCalledWith(['original-signed-operation']);
});

it('contains writer errors without exposing secret-bearing diagnostics', async () => {
  const sensitive = randomBytes(32).toString('hex');
  registerLocalNodeWriter(vi.fn().mockRejectedValue(new Error(sensitive)));
  expect(await ingestLocalNodeOperations(['signed-operation'])).toBe(false);
  expect(JSON.stringify(log.error.mock.calls).includes(sensitive)).toBe(false);
});

it('shares boot registration across independently instantiated route bundles', async () => {
  const writer = vi.fn().mockResolvedValue(true);
  registerLocalNodeWriter(writer);
  vi.resetModules();
  const separateRoute = await import('../local-node-ingest');
  expect(await separateRoute.ingestLocalNodeOperations(['signed-operation'])).toBe(true);
  expect(writer).toHaveBeenCalledOnce();
});
