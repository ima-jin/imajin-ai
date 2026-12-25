import { expect, it, vi } from 'vitest';
const { create } = vi.hoisted(() => ({ create: vi.fn(() => ({ options: { connection: {} } })) }));
vi.mock('postgres', () => ({ default: create }));
import { createReaperClient } from '../src/reaper-client';

it('keeps recovery independent and short-lived with the existing driver settings', () => {
  const url = 'postgres://localhost/reaper_test';
  expect(createReaperClient(url)).not.toBe(createReaperClient(url));
  expect(create).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledWith(url, {
    max: 1, prepare: false, connect_timeout: 5, idle_timeout: 5,
    connection: { application_name: `kernel:reaper:${process.pid}`, statement_timeout: 5000 },
  });
});
