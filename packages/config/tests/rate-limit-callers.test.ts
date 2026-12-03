import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const bareIpCall = /\brateLimit\s*\(\s*(?:ip\s*,|getClientIP\s*\()/;

describe('rateLimit caller namespaces', () => {
  it.each([
    'rateLimit(ip, 10, 60_000)',
    'rateLimit(\n  ip,\n  10, 60_000)',
    'rateLimit(getClientIP(request), 10, 60_000)',
    'rateLimit (\n getClientIP (request), 10, 60_000)',
  ])('rejects bare-IP keys: %s', (source) => {
    expect(bareIpCall.test(source)).toBe(true);
  });

  it.each([
    'rateLimit(`login-challenge:${ip}`, 10, 60_000)',
    'rateLimit(`charge:${getClientIP(request)}`, 10, 60_000)',
  ])('accepts namespaced keys: %s', (source) => {
    expect(bareIpCall.test(source)).toBe(false);
  });

  it('has no bare-IP callers in any tracked app or package source', () => {
    const files = execFileSync('git', ['ls-files', '-z', 'apps', 'packages'], { cwd: root })
      .toString().split('\0')
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file)
        && !file.includes('/__tests__/') && !file.includes('/tests/'));
    expect(files.length).toBeGreaterThan(0);
    const violations = files.filter((file) => bareIpCall.test(readFileSync(resolve(root, file), 'utf8')));
    expect(violations).toEqual([]);
  });
});
