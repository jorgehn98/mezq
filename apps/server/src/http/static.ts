import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { DEFAULT_LOCALE, LOCALES } from '@mezq/contracts';
import { Hono } from 'hono';
import { COMPRESSIBLE_CONTENT_TYPE_REGEX } from 'hono/compress';
import { languageDetector } from 'hono/language';
import { documentCsp } from './security.ts';

/*
 * Serves the web build (apps/web/dist/client) from the same origin as /api (decision 0007).
 * The build is read into memory once at startup: it is small and immutable while the process
 * runs, and lookups by exact URL path mean a request can never name a file outside it.
 */

interface WebFile {
  body: Uint8Array<ArrayBuffer>;
  headers: Record<string, string>;
}

export interface WebBuild {
  files: Map<string, WebFile>;
  /** React Router's SPA fallback (index.html): hydrates /app/* and renders the 404 page. */
  fallback: WebFile;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

// Vite fingerprints everything under /assets/, so a changed file always has a new URL.
const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'no-cache';

function webFile(root: string, path: string): WebFile {
  const body = new Uint8Array(readFileSync(join(root, path)));
  const ext = extname(path);
  const immutable = path.startsWith(`assets${sep}`);
  const headers: Record<string, string> = {
    'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': immutable ? IMMUTABLE : REVALIDATE,
  };
  // Files revalidated on every visit (the HTML above all) get an ETag so the answer can be a 304.
  // Weak, because compression serves the same content with different bytes.
  // compress() varies these by Accept-Encoding; declared here, a 304 (no body, no Content-Type, so
  // compress() skips it) carries the same Vary as the 200 it stands for.
  if (COMPRESSIBLE_CONTENT_TYPE_REGEX.test(headers['Content-Type'] ?? '')) headers.Vary = 'Accept-Encoding';
  if (!immutable) headers.ETag = `W/"${createHash('sha256').update(body).digest('base64url')}"`;
  if (ext === '.html') headers['Content-Security-Policy'] = documentCsp(new TextDecoder().decode(body));
  return { body, headers };
}

/** Loads the build at `root`. Throws if it has no SPA fallback, which means it is not a web build. */
export function loadWebBuild(root: string): WebBuild {
  const files = new Map<string, WebFile>();
  for (const path of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!path.isFile()) continue;
    const rel = relative(root, join(path.parentPath, path.name));
    if (rel.split(sep).some((part) => part.startsWith('.'))) continue;
    const url = `/${rel.split(sep).join('/')}`;
    const file = webFile(root, rel);
    files.set(url, file);
    // Prerendered pages live at <page>/index.html and are requested as /<page>.
    if (url.endsWith('/index.html') && url !== '/index.html') files.set(url.slice(0, -'/index.html'.length), file);
  }
  const fallback = files.get('/index.html');
  if (!fallback) throw new Error(`web build at ${root} has no index.html`);
  return { files, fallback };
}

/** Whether an If-None-Match header names `etag`, compared weakly as RFC 9110 requires. */
function matchesEtag(ifNoneMatch: string | undefined, etag: string | undefined): boolean {
  if (!ifNoneMatch || !etag) return false;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, '');
  return ifNoneMatch.split(',').some((tag) => tag.trim() === '*' || opaque(tag) === opaque(etag));
}

export function webRoutes(build: WebBuild): Hono {
  const web = new Hono();

  web.get(
    '/',
    languageDetector({ supportedLanguages: [...LOCALES], fallbackLanguage: DEFAULT_LOCALE, order: ['header'], caches: false }),
    (c) => {
      c.header('Vary', 'Accept-Language');
      c.header('Cache-Control', 'no-store');
      return c.redirect(`/${c.get('language')}`, 302);
    },
  );

  web.get('*', (c) => {
    const { path } = c.req;
    if (path.length > 1 && path.endsWith('/')) {
      // Built from the encoded pathname: `c.req.path` is decoded, and a decoded tab, newline or
      // backslash (`/%09/evil.com/`) is dropped or turned into a slash when the browser reads
      // Location, which would make it protocol-relative. Leading slashes collapse to one for the
      // same reason (`//evil.com/`), and a target that still resolves elsewhere is not followed.
      const url = new URL(c.req.url);
      const location = `/${url.pathname.replace(/^[/\\]+/, '').replace(/\/+$/, '')}${url.search}`;
      if (new URL(location, url).origin !== url.origin) return c.body(build.fallback.body, 404, build.fallback.headers);
      return c.redirect(location, 308);
    }
    // The authenticated app is a SPA: any path under /app hydrates from the fallback.
    const file =
      build.files.get(path) ?? (path === '/app' || path.startsWith('/app/') ? build.fallback : undefined);
    if (!file) return c.body(build.fallback.body, 404, build.fallback.headers);
    if (matchesEtag(c.req.header('If-None-Match'), file.headers.ETag)) {
      const headers = { ...file.headers };
      delete headers['Content-Type'];
      return c.body(null, 304, headers);
    }
    return c.body(file.body, 200, file.headers);
  });

  return web;
}
