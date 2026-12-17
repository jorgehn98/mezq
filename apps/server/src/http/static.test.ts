import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import { loadWebBuild } from './static.ts';

// A miniature web build with the same layout React Router writes to apps/web/dist/client.
const root = mkdtempSync(join(tmpdir(), 'mezq-web-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const page = (name: string) =>
  `<!DOCTYPE html><html><head><script>window.boot = 1;</script></head><body>${name}` +
  `<script type="module" async="">import "/assets/entry-abc.js";</script><script src="/assets/entry-abc.js"></script></body></html>`;
const files: Record<string, string> = {
  'index.html': page('fallback'),
  'es/index.html': page('landing es'),
  'en/index.html': page('landing en'),
  'assets/entry-abc.js': 'export {};',
  'brand/mezq-mark.svg': '<svg/>',
  '.vite/manifest.json': '{}',
};
for (const [path, text] of Object.entries(files)) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const app = createApp({ web: loadWebBuild(root) });
const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });

// SHA-256 of the two inline scripts above, computed with openssl.
const BOOT_HASH = "'sha256-Y6ks+ziXz68Es9YXAxxkwDRBk0JY2cxIvZ+tSawA5c4='";
const IMPORT_HASH = "'sha256-3sf4Hr6RsGFER3F7qy5lf9hk01y2D+BaBlO5Wo4+uRc='";

describe('web pages', () => {
  it.each([
    ['/es', 'landing es'],
    ['/en', 'landing en'],
  ])('%s serves its prerendered HTML, revalidated on every visit', async (path, body) => {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toContain(body);
  });

  it.each(['/app', '/app/cases/42'])('%s hydrates from the SPA fallback', async (path) => {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('fallback');
  });

  it('answers unknown paths with 404 and the fallback, which renders the not-found page', async () => {
    const res = await get('/nope');
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('fallback');
  });

  it('drops a trailing slash with a permanent redirect', async () => {
    const res = await get('/es/');
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('/es');
  });

  it('keeps the query string when it drops a trailing slash', async () => {
    expect((await get('/es/?ref=mail&x=1')).headers.get('location')).toBe('/es?ref=mail&x=1');
  });

  // The browser parses Location like WHATWG URL: it drops tabs and newlines and reads \ as /.
  it.each([
    '//evil.com/',
    '///evil.com/',
    '/\\evil.com/',
    '//evil.com//',
    '/%09/evil.com/',
    '/%0A/evil.com/',
    '/%0D/evil.com/',
    '/%5C/evil.com/',
    '/%5C%5Cevil.com/',
    '//%09/evil.com/',
    '/%09%0A/%5Cevil.com/',
    '//%5C/evil.com/',
    '/%2F/evil.com/',
  ])('never redirects %s to another host', async (path) => {
    const res = await get(path);
    const location = res.headers.get('location');
    if (location === null) {
      expect(res.status).toBe(404);
      return;
    }
    expect(res.status).toBe(308);
    expect(new URL(location, 'https://mezq.test/').host).toBe('mezq.test');
  });

  it('does not serve dot folders of the build', async () => {
    expect((await get('/.vite/manifest.json')).status).toBe(404);
  });
});

describe('revalidation', () => {
  it.each(['/es', '/app/cases/42', '/brand/mezq-mark.svg'])('%s answers 304 to its own ETag', async (path) => {
    const first = await get(path);
    const etag = first.headers.get('etag') ?? '';
    expect(etag).toMatch(/^W\/"[\w-]{43}"$/);
    const again = await get(path, { 'If-None-Match': `"other", ${etag}` });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect(again.headers.get('etag')).toBe(etag);
    expect(again.headers.get('cache-control')).toBe('no-cache');
  });

  it.each(['/es', '/app/cases/42', '/brand/mezq-mark.svg'])('%s sends the same Vary on a 304 as on the 200', async (path) => {
    const gzip = { 'Accept-Encoding': 'gzip' };
    const ok = await get(path, gzip);
    expect(ok.headers.get('content-encoding')).toBe('gzip');
    expect(ok.headers.get('vary')).toBe('Accept-Encoding');
    const etag = ok.headers.get('etag') ?? '';
    const notModified = await get(path, { ...gzip, 'If-None-Match': etag });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('vary')).toBe(ok.headers.get('vary'));
  });

  it('keeps the CSP on a 304 of an HTML page', async () => {
    const etag = (await get('/es')).headers.get('etag') ?? '';
    expect((await get('/es', { 'If-None-Match': etag })).headers.get('content-security-policy')).toContain(BOOT_HASH);
  });

  it('answers 200 when the ETag differs, and pages differ in ETag', async () => {
    const es = (await get('/es')).headers.get('etag');
    expect((await get('/en')).headers.get('etag')).not.toBe(es);
    expect((await get('/en', { 'If-None-Match': es ?? '' })).status).toBe(200);
  });

  it('never turns a 404 into a 304', async () => {
    const etag = (await get('/app')).headers.get('etag') ?? '';
    expect((await get('/nope', { 'If-None-Match': etag })).status).toBe(404);
  });

  it('does not tag fingerprinted assets', async () => {
    expect((await get('/assets/entry-abc.js')).headers.get('etag')).toBeNull();
  });
});

describe('static assets', () => {
  it('caches fingerprinted assets forever', async () => {
    const res = await get('/assets/entry-abc.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });

  it('revalidates files without a fingerprint', async () => {
    const res = await get('/brand/mezq-mark.svg');
    expect(res.headers.get('content-type')).toBe('image/svg+xml');
    expect(res.headers.get('cache-control')).toBe('no-cache');
  });
});

describe('GET / redirects by Accept-Language', () => {
  it.each([
    ['en-GB,en;q=0.9', '/en'],
    ['es-ES,es;q=0.9,en;q=0.8', '/es'],
    ['fr-FR,en;q=0.5', '/en'],
    ['de-DE,fr;q=0.8', '/es'],
    ['', '/es'],
  ])('%j → %s', async (header, location) => {
    const res = await get('/', header ? { 'Accept-Language': header } : {});
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(location);
    expect(res.headers.get('vary')).toContain('Accept-Language');
  });
});

describe('security headers', () => {
  it('HTML allows its own inline scripts by hash and nothing inline beyond them', async () => {
    const csp = (await get('/es')).headers.get('content-security-policy') ?? '';
    const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src ')) ?? '';
    expect(scriptSrc.split(' ').sort()).toEqual(['script-src', "'self'", BOOT_HASH, IMPORT_HASH].sort());
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
  });

  it.each(['/es', '/assets/entry-abc.js', '/api/health', '/api/nope', '/'])('%s carries the base headers', async (path) => {
    const res = await get(path);
    expect(res.headers.get('strict-transport-security')).toBe('max-age=63072000; includeSubDomains');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('API responses get a CSP that allows nothing', async () => {
    const csp = (await get('/api/health')).headers.get('content-security-policy');
    expect(csp).toContain("default-src 'none'");
  });
});

describe('API next to the web app', () => {
  it('keeps unknown /api paths as plain 404s, not the web fallback', async () => {
    const res = await get('/api/nope');
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('fallback');
  });

  it('still answers the health check', async () => {
    expect(await (await get('/api/health')).json()).toEqual({ status: 'ok' });
  });
});

describe('loadWebBuild', () => {
  it('rejects a folder without the SPA fallback', () => {
    const empty = mkdtempSync(join(tmpdir(), 'mezq-web-empty-'));
    try {
      expect(() => loadWebBuild(empty)).toThrow(/no index.html/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
