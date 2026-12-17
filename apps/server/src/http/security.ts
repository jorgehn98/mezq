import { createHash } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

/*
 * Every security header the server sends, in one place (decision 0007, T04).
 *
 * HTML documents get a strict CSP whose script-src lists the SHA-256 of each inline script in
 * that document. The web build is static (React Router prerender + SPA fallback), so the hashes
 * are computed once when the build is loaded and no 'unsafe-inline' or nonce rewriting is needed.
 * Everything else (API responses, assets) gets a CSP that allows nothing.
 */

const BASE_HEADERS: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  // 'same-origin', not 'no-referrer': with no-referrer browsers send `Origin: null` on same-origin
  // POSTs, which would break the Origin check of the CSRF protection (decision 0002).
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy':
    'accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const NON_DOCUMENT_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;

/** CSP for one HTML document: only same-origin resources, plus the document's own inline scripts by hash. */
export function documentCsp(html: string): string {
  const hashes = [...html.matchAll(INLINE_SCRIPT)]
    .map(([, body]) => `'sha256-${createHash('sha256').update(body ?? '').digest('base64')}'`);
  return [
    "default-src 'self'",
    `script-src 'self' ${[...new Set(hashes)].join(' ')}`.trimEnd(),
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Adds the base headers to every response, and the restrictive CSP when a route set none. */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  for (const [name, value] of Object.entries(BASE_HEADERS)) c.res.headers.set(name, value);
  if (!c.res.headers.has('Content-Security-Policy')) c.res.headers.set('Content-Security-Policy', NON_DOCUMENT_CSP);
};
