import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { AuthErrorResponse, SessionState } from '@mezq/contracts/auth';
import { POLL_HEADER, REQUEST_ID_HEADER } from '@mezq/contracts/auth';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Identity, RequestContext, SessionView } from '../cores/identity/index.ts';

/** The opaque session cookie (decision 0013): 256 random bits, readable only by the server. */
export const SESSION_COOKIE = '__Host-mezq_sid';

export type SessionEnv = { Variables: { ctx: RequestContext; session: SessionView } };

export const sessionToken = (c: Context) => getCookie(c, SESSION_COOKIE);

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, { secure: true, httpOnly: true, path: '/', sameSite: 'Lax' });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { secure: true, httpOnly: true, path: '/', sameSite: 'Lax' });
}

/**
 * The client's IP. Behind a proxy that overwrites `ipHeader` (Railway's edge sets X-Real-IP) the
 * header must hold exactly one IP address: a list or anything else is not trusted. Without a
 * configured header (local development) the socket's address. Null when there is none to trust.
 */
export function clientIp(c: Context, ipHeader: string | undefined): string | null {
  let raw: string | undefined;
  if (ipHeader) raw = c.req.header(ipHeader)?.trim();
  else {
    try {
      raw = getConnInfo(c).remote.address;
    } catch {
      raw = undefined; // no socket: an in-process request (tests)
    }
  }
  return raw !== undefined && isIP(raw) !== 0 ? raw : null;
}

/**
 * Gives every API request one context, set once: its id (also sent back in X-Request-Id, and the
 * one its audit events carry) and the client IP. A request without a trusted IP is counted by the
 * login guards under one `unknown` key, and logged with its id only.
 */
export function requestScope(ipHeader: string | undefined): MiddlewareHandler<SessionEnv> {
  return async (c, next) => {
    const ctx: RequestContext = { ip: clientIp(c, ipHeader), requestId: randomUUID() };
    if (ctx.ip === null && ipHeader) console.warn(`client ip missing or not one address request=${ctx.requestId}`);
    c.set('ctx', ctx);
    c.header(REQUEST_ID_HEADER, ctx.requestId as string);
    await next();
  };
}

/**
 * Lets the request through only with an open session in one of `states` (`active` by default).
 * A missing or ended session answers 401 and clears the cookie; a pending session on a route that
 * needs another state answers 403. Polls (POLL_HEADER: 1) do not extend the session.
 */
export function requireSession(identity: Identity, states: readonly SessionState[] = ['active']): MiddlewareHandler<SessionEnv> {
  return async (c, next) => {
    const session = await identity.resolveSession(sessionToken(c), c.get('ctx'), c.req.header(POLL_HEADER) === '1');
    if (!session) {
      clearSessionCookie(c);
      return c.json<AuthErrorResponse>({ error: 'unauthenticated' }, 401);
    }
    if (!states.includes(session.state)) return c.json<AuthErrorResponse>({ error: 'forbidden' }, 403);
    c.set('session', session);
    await next();
  };
}