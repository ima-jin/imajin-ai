import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateBootstrapKeypair } from '../src/ed25519';
import { writeKeystore } from '../src/keystore';

let dir: string;
let keystorePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'imajin-bootstrap-process-'));
  keystorePath = join(dir, 'keystore.json');
  writeKeystore(keystorePath, generateBootstrapKeypair());
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function boot(scenario: string) {
  const loaderUrl = new URL('../src/load-app-signing-key.ts', import.meta.url).href;
  // Simulate a server/instrumentation host that catches startup rejections
  // and keeps its event loop alive. Only the loader's real process.exit can
  // terminate this host on exhaustion; a thrown promise alone is insufficient.
  const script = `
    import { loadAppSigningKey } from ${JSON.stringify(loaderUrl)};
    const keepAlive = setInterval(() => {}, 1000);
    const scenario = ${JSON.stringify(scenario)};
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      if (scenario === 'network') throw new TypeError('Failed to fetch signing key');
      if (scenario === 'abort') throw new DOMException('aborted', 'AbortError');
      if (scenario === 'parse') return new Response('not-json');
      if (scenario === 'recover' && attempts > 1) {
        return new Response(JSON.stringify({ appDid: 'did:imajin:startup-test', privateKey: 'test-only-key' }));
      }
      return new Response(null, { status: 502 });
    };
    loadAppSigningKey({
      kernelUrl: 'https://kernel.test',
      appDid: 'did:imajin:startup-test',
      keystorePath: ${JSON.stringify(keystorePath)},
      retry: { maxElapsedMs: 500, initialDelayMs: 10, maxDelayMs: 20 },
    }).then(() => {
      clearInterval(keepAlive);
      console.log('healthy after ' + attempts + ' attempts');
    }).catch(() => {});
  `;
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
    cwd: new URL('../../../', import.meta.url),
    encoding: 'utf8',
    timeout: 10_000,
  });
}

describe('shared bootstrap loader in a real server process', () => {
  it('starts healthy after 502 then 200', () => {
    const result = boot('recover');
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('healthy after 2 attempts');
    expect(result.stderr).toBe('');
  });

  it.each(['http', 'network', 'abort', 'parse'])('exits non-zero on persistent %s failure even when the host catches rejections', (scenario) => {
    const result = boot(scenario);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('healthy');
    expect(result.stderr).toContain('bootstrap retry budget exhausted; exiting with code 1');
    expect(result.stderr).not.toContain('test-only-key');
    expect(result.stderr).not.toContain('not-json');
  });
});
