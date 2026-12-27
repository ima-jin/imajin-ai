import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchGitRead, gitReadTarget, type GitReadTarget } from '../git-http';

const root = 'https://kernel.test/github/git/ima-jin/private.git/';
const advertisement = 'application/x-git-upload-pack-advertisement';
const request = () => new Request(`${root}info/refs?service=git-upload-pack`);
const target = (): GitReadTarget => {
  const result = gitReadTarget(request());
  if (result instanceof Response) throw new Error('invalid test target');
  return result;
};
afterEach(() => vi.unstubAllGlobals());

describe('git read protocol validation', () => {
  it('accepts only advertisement and upload-pack', () => {
    expect(target().repo).toBe('ima-jin/private');
    expect(gitReadTarget(new Request(`${root}git-upload-pack`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-git-upload-pack-request' }, body: '0000',
    }))).toMatchObject({ repo: 'ima-jin/private', suffix: 'git-upload-pack' });
  });
  it('accepts push discovery and receive-pack for a separate write authority check', () => {
    expect(gitReadTarget(new Request(`${root}info/refs?service=git-receive-pack`))).toMatchObject({
      repo: 'ima-jin/private', suffix: 'info/refs?service=git-receive-pack',
      contentType: 'application/x-git-receive-pack-advertisement',
    });
    expect(gitReadTarget(new Request(`${root}git-receive-pack`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-git-receive-pack-request' }, body: '0000',
    }))).toMatchObject({ suffix: 'git-receive-pack', contentType: 'application/x-git-receive-pack-result' });
  });
  it.each([
    `${root}info/refs`, `${root}info/refs?service=other`,
    `${root}info/refs?service=git-upload-pack&extra=1`,
    `${root}info/refs?service=git-upload-pack&service=git-upload-pack`,
    `${root}info/refs?service=git-upload-pack&service=git-receive-pack`,
    `${root}info/refs?service=git-receive-pack&extra=1`,
    `${root}info/refs?service=git-receive-pack&service=git-receive-pack`,
    `${root}git-receive-pack`,
    `${root}HEAD`, `${root}objects/pack/a.pack`, `${root}git-upload-pack`,
    `${root}info/refs/?service=git-upload-pack`,
    'https://kernel.test/github/git/-owner/repo.git/info/refs?service=git-upload-pack',
    'https://kernel.test/github/git/owner-/repo.git/info/refs?service=git-upload-pack',
    'https://kernel.test/github/git/owner/a..b.git/info/refs?service=git-upload-pack',
    'https://kernel.test/github/git/owner/%2e%2e.git/info/refs?service=git-upload-pack',
    'https://kernel.test/github/git/owner/a%2fb.git/info/refs?service=git-upload-pack',
    'https://kernel.test/github/git/owner/a%5cb.git/info/refs?service=git-upload-pack',
    'https://kernel.test/github/git/owner/a%40evil.git/info/refs?service=git-upload-pack',
    `https://kernel.test/github/git/${'a'.repeat(40)}/repo.git/info/refs?service=git-upload-pack`,
    `https://kernel.test/github/git/owner/${'a'.repeat(101)}.git/info/refs?service=git-upload-pack`,
  ])('refuses invalid path or service case %#', url => {
    expect(gitReadTarget(new Request(url))).toMatchObject({ status: 400 });
  });
  it('rejects wrong methods, POST content type and POST query parameters', () => {
    expect(gitReadTarget(new Request(request(), { method: 'POST' }))).toMatchObject({ status: 400 });
    for (const suffix of [
      'git-upload-pack', 'git-upload-pack?service=git-upload-pack',
      'git-receive-pack', 'git-receive-pack?service=git-receive-pack',
    ]) {
      expect(gitReadTarget(new Request(`${root}${suffix}`, { method: 'POST' }))).toMatchObject({ status: 400 });
    }
  });
});

describe('sealed credential upstream transport', () => {
  it('sends receive-pack bytes to the pinned repo with write protocol content types', async () => {
    const token = randomBytes(32).toString('hex');
    const req = new Request(`${root}git-receive-pack`, {
      method: 'POST', body: '0000', headers: { 'Content-Type': 'application/x-git-receive-pack-request' },
    });
    const parsed = gitReadTarget(req);
    if (parsed instanceof Response) throw new Error('bad test target');
    const fetcher = vi.fn().mockResolvedValue(new Response('0000', { headers: { 'Content-Type': parsed.contentType } }));
    vi.stubGlobal('fetch', fetcher);
    const response = await fetchGitRead(req, parsed, token);
    expect(await response.text()).toBe('0000');
    expect(fetcher.mock.calls[0][0]).toBe('https://github.com/ima-jin/private.git/git-receive-pack');
    expect(new Headers(fetcher.mock.calls[0][1].headers).get('content-type')).toBe('application/x-git-receive-pack-request');
  });
  it('pins GitHub, injects only Authorization, strips every upstream header, and streams binary intact', async () => {
    const token = randomBytes(32).toString('hex');
    const bytes = randomBytes(1024 * 256);
    const upstream = vi.fn().mockResolvedValue(new Response(bytes, {
      headers: {
        'Content-Type': advertisement, 'WWW-Authenticate': token, 'Set-Cookie': token,
        Location: `https://evil.test/${token}`, 'x-reflected-token': token,
      },
    }));
    vi.stubGlobal('fetch', upstream);
    const response = await fetchGitRead(request(), target(), token);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe('https://github.com/ima-jin/private.git/info/refs?service=git-upload-pack');
    expect(init.redirect).toBe('manual');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe(`Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`);
    headers.delete('authorization');
    expect(JSON.stringify({ url, ...init, headers: [...headers] })).not.toContain(token);
    expect([...response.headers.keys()]).toEqual(['cache-control', 'content-type']);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });
  it.each([301, 302, 307, 308, 401, 403, 404, 500])('discards upstream body and headers on %s', async status => {
    const token = randomBytes(32).toString('hex');
    const fetcher = vi.fn().mockResolvedValue(new Response(token, {
      status, headers: { Location: `https://evil.test/${token}`, 'WWW-Authenticate': token, 'Set-Cookie': token },
    }));
    vi.stubGlobal('fetch', fetcher);
    const response = await fetchGitRead(request(), target(), token);
    expect(response.status).toBe(status === 403 ? 403 : [401, 404].includes(status) ? 404 : 502);
    expect(await response.text()).not.toContain(token);
    expect(JSON.stringify([...response.headers])).not.toContain(token);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(['raw', 'base64', 'basic'] as const)('rejects %s credential reflections even split across chunks', async form => {
    const token = randomBytes(32).toString('hex');
    const reflected = {
      raw: token,
      base64: Buffer.from(token).toString('base64'),
      basic: Buffer.from(`x-access-token:${token}`).toString('base64'),
    }[form];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(reflected.slice(0, 10)));
        controller.enqueue(Buffer.from(reflected.slice(10)));
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { headers: { 'Content-Type': advertisement } })));
    const response = await fetchGitRead(request(), target(), token);
    await expect(response.text()).rejects.toThrow('Git upstream stream rejected');
  });
  it('sanitizes transport exceptions and invalid content types', async () => {
    const token = randomBytes(32).toString('hex');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(token)));
    expect(await (await fetchGitRead(request(), target(), token)).text()).not.toContain(token);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(token, { headers: { 'Content-Type': token } })));
    expect((await fetchGitRead(request(), target(), token)).status).toBe(502);
  });
  it.each([4, 256])('finishes a %s-byte response delivered one byte at a time without stalling', async size => {
    const token = randomBytes(32).toString('hex');
    const bytes = Buffer.alloc(size, 0);
    let offset = 0;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === bytes.length) controller.close();
        else controller.enqueue(bytes.subarray(offset, ++offset));
      },
    }), { headers: { 'Content-Type': advertisement } })));
    const response = await fetchGitRead(request(), target(), token);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });
  it('sanitizes pack stream errors and propagates consumer cancellation upstream', async () => {
    const token = randomBytes(32).toString('hex');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(controller) { controller.error(new Error(token)); },
    }), { headers: { 'Content-Type': advertisement } })));
    const response = await fetchGitRead(request(), target(), token);
    await expect(response.text()).rejects.toThrow('Git upstream stream unavailable');
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), {
      headers: { 'Content-Type': advertisement },
    })));
    const canceled = await fetchGitRead(request(), target(), token);
    await canceled.body?.cancel();
    expect(cancel).toHaveBeenCalled();
  });
  it('forwards binary POST bodies, protocol version and a bounded cancellation signal only', async () => {
    const token = randomBytes(32).toString('hex');
    const bytes = randomBytes(100);
    const req = new Request(`${root}git-upload-pack`, {
      method: 'POST', body: bytes,
      headers: { 'Content-Type': 'application/x-git-upload-pack-request', 'Git-Protocol': 'version=2', Cookie: 'untrusted' },
    });
    const parsed = gitReadTarget(req);
    if (parsed instanceof Response) throw new Error('bad test target');
    const fetcher = vi.fn().mockResolvedValue(new Response(bytes, { headers: { 'Content-Type': parsed.contentType } }));
    vi.stubGlobal('fetch', fetcher);
    const result = await fetchGitRead(req, parsed, token);
    expect(Buffer.from(await result.arrayBuffer())).toEqual(bytes);
    const init = fetcher.mock.calls[0][1];
    expect(init.body).toBe(req.body);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get('git-protocol')).toBe('version=2');
    expect(new Headers(init.headers).has('cookie')).toBe(false);
  });
});
