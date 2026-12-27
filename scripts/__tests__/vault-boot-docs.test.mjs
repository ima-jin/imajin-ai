import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('vault reboot deployment contract', () => {
  it('documents database ordering as optional, automatic recovery, readiness and fail-closed act-as', () => {
    const docs = readFileSync(new URL('../../deploy/README.md', import.meta.url), 'utf8');
    expect(docs).toContain('before PostgreSQL is accepting queries');
    expect(docs).toContain('30 seconds');
    expect(docs).toContain('requiredVault.ready: false');
    expect(docs).toContain('without a manual PM2 restart');
    expect(docs).toContain('503 not-ready');
    expect(docs).toContain('postgresql@16-main.service');
    expect(docs).toContain('not a correctness requirement');
  });
});
