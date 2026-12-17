import type { MiddlewareHandler } from 'hono';
import type { AuthErrorResponse } from '@mezq/contracts/auth';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const JSON_TYPE = /^application\/json\s*(;|$)/i;
const BINARY_TYPE = /^application\/octet-stream\s*$/i;

/**
 * CSRF protection of the API (decision 0013, IDN-D9). A request that may change state must say it
 * comes from one of Mezq's own origins (`Origin`), must not be marked by the browser as coming from
 * elsewhere (`Sec-Fetch-Site`, when sent) and must be JSON, which no HTML form can send without a
 * CORS preflight that Mezq never grants. Hono's csrf() only inspects form content types and accepts
 * either header alone, so with a JSON-only API it would never act; this check replaces it.
 *
 * `binaryUploads` are the paths that take a file's bytes instead (decision 0014): a PUT to one of
 * them must be `application/octet-stream`, and nothing else is. A form can send neither PUT nor that
 * type, and a cross-origin script needs a preflight for both; the origin checks still apply.
 */
export function csrfGuard(origins: readonly string[], binaryUploads: readonly RegExp[] = []): MiddlewareHandler {
  // A pattern that matches part of a path would open the exception to other paths (an alternation
  // escapes the anchors too); g and y make test() depend on the previous call.
  for (const path of binaryUploads) {
    const anchored = path.source.startsWith('^') && path.source.endsWith('$') && !path.source.endsWith('\\$') && !path.source.includes('|');
    if (!anchored || path.global || path.sticky) throw new TypeError(`binary upload paths are anchored (^…$) and without g or y: ${String(path)}`);
  }
  const allowed = new Set(origins.map((o) => new URL(o).origin));
  return async (c, next) => {
    if (SAFE.has(c.req.method)) return next();
    const origin = c.req.header('origin');
    const site = c.req.header('sec-fetch-site');
    if (origin === undefined || !allowed.has(origin) || (site !== undefined && site !== 'same-origin')) {
      return c.json<AuthErrorResponse>({ error: 'forbidden' }, 403);
    }
    const binary = c.req.method === 'PUT' && binaryUploads.some((path) => path.test(c.req.path));
    if (!(binary ? BINARY_TYPE : JSON_TYPE).test(c.req.header('content-type') ?? '')) return c.json<AuthErrorResponse>({ error: 'invalid_request' }, 415);
    await next();
  };
}