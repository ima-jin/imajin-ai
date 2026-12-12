import { vi } from 'vitest';

/** Test-only provider; private fixture values never touch the filesystem. */
export function memoryStore() {
  const values = new Map();
  return {
    values,
    prepare: vi.fn(async () => {}),
    write: vi.fn(async (_config, ref, value) => { values.set(ref.id, value); }),
    resolve: vi.fn(async (_config, ref) => values.get(ref.id)),
  };
}
