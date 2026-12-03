import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const bareIpCall = /\brateLimit\s*\(\s*(?:ip\s*,|getClientIP\s*\()/;

function sourceFiles(directory: string): string[] {
  const ignored = new Set(['node_modules', 'dist', '.next', '__tests__', 'tests']);
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return ignored.has(entry.name) ? [] : sourceFiles(path);
    return entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)
      && !/\.(test|spec)\./.test(entry.name) ? [path] : [];
  });
}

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

  it('has no bare-IP callers in any app or package source', () => {
    const files = ['apps', 'packages'].flatMap((directory) => sourceFiles(resolve(root, directory)));
    expect(files.length).toBeGreaterThan(0);
    const violations = files.filter((file) => bareIpCall.test(readFileSync(resolve(root, file), 'utf8')));
    expect(violations).toEqual([]);
  });
});
