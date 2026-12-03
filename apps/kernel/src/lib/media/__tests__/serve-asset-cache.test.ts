import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Asset } from '@/src/db';
vi.mock('node:fs/promises', () => ({
  stat: async () => ({ size: 4 }),
  readFile: async () => Buffer.from('data'),
  open: async () => ({ read: vi.fn(), close: vi.fn() }),
}));
vi.mock('../transcode', () => ({
  VIDEO_QUALITIES: ['720p'], variantExists: async () => true,
  getVariantPath: () => '/fixture-720p.mp4',
}));
import { serveAssetResponse } from '../serve-asset';
describe('video share cache boundaries', () => {
  it.each([undefined, 'bytes=0-1'])('never caches private video variants (Range=%s)', async range => {
    const response = await serveAssetResponse(new NextRequest('http://localhost/media/api/assets/video?quality=720p', {
      headers: range ? { Range: range } : {},
    }), { mimeType: 'video/mp4', storagePath: '/fixture.mp4' } as Asset, Buffer.from('data'), 'trust-graph', {});
    expect(response.status).toBe(range ? 206 : 200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
  it('retains immutable caching for public video variants', async () => {
    const response = await serveAssetResponse(new NextRequest('http://localhost/media/api/assets/video?quality=720p'),
      { mimeType: 'video/mp4', storagePath: '/fixture.mp4' } as Asset, Buffer.from('data'), 'public', {});
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });
});
