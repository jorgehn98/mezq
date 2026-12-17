import type { MiddlewareHandler } from 'hono';
import type { AuthErrorResponse } from '@mezq/contracts/auth';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const JSON_TYPE = /^application\/json\s*(;|$)/i;

/**
 * CSRF protection of the API (decision 0013, IDN-D9). A request that may change state must say it
 * comes from one of Mezq's own origins (`Origin`), must not be marked by the browser as coming from
 * elsewhere (`Sec-Fetch-Site`, when sent) and must be JSON, which no HTML form can send without a
 * CORS preflight that Mezq never grants. Hono's csrf() only inspects form content types and accepts
 * either header alone, so with a JSON-only API it would never act; this check replaces it.
 */
export function csrfGuard(origins: readonly string[]): MiddlewareHandler {
  const allowed = new Set(origins.map((o) => new URL(o).origin));
  return async (c, next) => {
    if (SAFE.has(c.req.method)) return next();
    const origin = c.req.header('origin');
    const site = c.req.header('sec-fetch-site');
    if (origin === undefined || !allowed.has(origin) || (site !== undefined && site !== 'same-origin')) {
      return c.json<AuthErrorResponse>({ error: 'forbidden' }, 403);
    }
    if (!JSON_TYPE.test(c.req.header('content-type') ?? '')) return c.json<AuthErrorResponse>({ error: 'invalid_request' }, 415);
    await next();
  };
}