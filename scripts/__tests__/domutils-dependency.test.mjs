// Regression coverage for the workspace's patched domutils dependency graph.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parse } from 'yaml';

const root = new URL('../../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const lockfile = parse(readFileSync(new URL('pnpm-lock.yaml', root), 'utf8'));
const kernelRequire = createRequire(new URL('apps/kernel/package.json', root));
const unfurlRequire = createRequire(kernelRequire.resolve('unfurl.js'));
const { unfurl } = kernelRequire('unfurl.js');
const { parseDocument, parseFeed, DomUtils } = unfurlRequire('htmlparser2');

function expectPatched(version) {
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  const [major, minor] = version.split('.').map(Number);
  expect(major > 4 || (major === 4 && minor >= 1)).toBe(true);
}

describe('domutils dependency regression', () => {
  it('keeps the override scoped to vulnerable versions and synchronized with the lockfile', () => {
    expect(manifest.pnpm.overrides['domutils@<4.1.0']).toBe('^4.1.0');
    expect(lockfile.overrides).toEqual(manifest.pnpm.overrides);
    expect(manifest.pnpm.overrides).not.toHaveProperty('domutils');
  });

  it('locks every domutils package and dependency edge to a patched version', () => {
    const packages = Object.keys(lockfile.packages).filter(key => key.startsWith('domutils@'));
    expect(packages.length).toBeGreaterThan(0);
    for (const key of packages) expectPatched(key.slice('domutils@'.length));

    const consumers = Object.values(lockfile.snapshots)
      .flatMap(snapshot => [snapshot.dependencies?.domutils, snapshot.optionalDependencies?.domutils])
      .filter(Boolean);
    expect(consumers.length).toBeGreaterThan(0);
    for (const version of consumers) {
      expectPatched(version);
      expect(lockfile.packages).toHaveProperty(`domutils@${version}`);
    }
  });

  it('does not suppress either domutils advisory in the audit baseline', () => {
    const baseline = JSON.parse(readFileSync(new URL('.github/audit-baseline.json', root), 'utf8'));
    expect(baseline.advisories.map(advisory => advisory.module)).not.toContain('domutils');
  });

  it('preserves DOM traversal and serialization through htmlparser2 8 CommonJS exports', () => {
    const document = parseDocument('<main><p>Hello &amp; <strong>world</strong></p><p>Next</p></main>');
    const [main] = document.children;
    const [paragraph, next] = main.children;
    expect(DomUtils.textContent(main)).toBe('Hello & worldNext');
    expect(DomUtils.getOuterHTML(paragraph)).toBe('<p>Hello &amp; <strong>world</strong></p>');
    expect(DomUtils.removeSubsets([paragraph, paragraph.children[1], next])).toEqual([paragraph, next]);
  });

  it('preserves feed parsing through the existing htmlparser2 consumer', () => {
    const feed = parseFeed('<rss version="2.0"><channel><title>Updates</title>'
      + '<item><title>First</title><guid>item-1</guid><description>Hello</description></item>'
      + '</channel></rss>');
    expect(feed).toMatchObject({
      type: 'rss',
      title: 'Updates',
      items: [{ id: 'item-1', title: 'First', description: 'Hello' }],
    });
  });

  it('extracts link-preview metadata with the real unfurl.js parser and a fixture response', async () => {
    const html = '<!doctype html><html><head><title>News &amp; updates</title>'
      + '<meta name="description" content="A preview">'
      + '<meta property="og:site_name" content="Example">'
      + '<meta property="og:image" content="https://example.test/image.png">'
      + '<link rel="icon" href="/favicon.ico"></head><body><p>Article</p></body></html>';
    const metadata = await unfurl('https://example.test/article', {
      fetch: async () => new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    });
    expect(metadata).toMatchObject({
      title: 'News & updates',
      description: 'A preview',
      favicon: 'https://example.test/favicon.ico',
      open_graph: {
        site_name: 'Example',
        images: [{ url: 'https://example.test/image.png' }],
      },
    });
  });
});
