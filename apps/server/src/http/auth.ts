import {
  loginRequest,
  mfaVerifyRequest,
  passwordChangeRequest,
  recoveryConfirmRequest,
  recoveryRequest,
  type AuthErrorCode,
  type AuthErrorResponse,
  type AuthStepResponse,
  type MfaEnrollResponse,
  type SessionResponse,
} from '@mezq/contracts/auth';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Identity, Refusal } from '../cores/identity/index.ts';
import { clearSessionCookie, requestContext, requireSession, sessionToken, setSessionCookie, type SessionEnv } from './session.ts';

type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

/** The JSON body validated by `schema`, or undefined when it is missing, malformed or invalid. */
export async function readBody<T>(c: Context, schema: Schema<T>): Promise<T | undefined> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export const fail = (c: Context, error: AuthErrorCode, status: ContentfulStatusCode) => c.json<AuthErrorResponse>({ error }, status);

/** 401 for refused secrets, 429 with Retry-After while a guard makes the caller wait. */
function refused(c: Context, refusal: Refusal) {
  if (refusal.error === 'too_many_attempts') {
    c.header('Retry-After', String(refusal.retryAfter));
    return fail(c, 'too_many_attempts', 429);
  }
  return fail(c, 'invalid_credentials', 401);
}

/**
 * /api/auth (decision 0013): the login steps, the session, logout, recovery and password change.
 * Every answer is `no-store`; refusals are generic (contracts' AuthErrorCode).
 */
export function authRoutes(identity: Identity, ipHeader: string | undefined): Hono<SessionEnv> {
  const auth = new Hono<SessionEnv>();
  const ctxOf = (c: Context) => requestContext(c, ipHeader);
  auth.use(bodyLimit({ maxSize: 16 * 1024, onError: (c) => fail(c, 'invalid_request', 413) }));
  auth.use(async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  auth.post('/login', async (c) => {
    const body = await readBody(c, loginRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const ctx = ctxOf(c);
    const result = await identity.login(body.email, body.password, ctx);
    if (!result.ok) return refused(c, result);
    // A browser that signs in again leaves no older session of its own behind.
    await identity.logout(sessionToken(c), ctx);
    setSessionCookie(c, result.token);
    return c.json<AuthStepResponse>({ state: result.state });
  });

  auth.post('/mfa/enroll', async (c) => {
    const enrollment = await identity.enrollTotp(sessionToken(c) ?? '', ctxOf(c));
    if (!enrollment) return fail(c, 'unauthenticated', 401);
    return c.json<MfaEnrollResponse>(enrollment);
  });

  auth.post('/mfa/verify', async (c) => {
    const body = await readBody(c, mfaVerifyRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const result = await identity.verifyTotp(sessionToken(c) ?? '', body.code, ctxOf(c));
    if (!result) return fail(c, 'unauthenticated', 401);
    if (!result.ok) return refused(c, result);
    setSessionCookie(c, result.token);
    return c.json<AuthStepResponse>({ state: result.state });
  });

  auth.post('/logout', async (c) => {
    await identity.logout(sessionToken(c), ctxOf(c));
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  auth.get('/session', requireSession(identity, ipHeader, ['mfa_enroll', 'mfa_verify', 'active']), (c) => {
    const s = c.get('session');
    return c.json<SessionResponse>({
      state: s.state,
      user: s.user,
      expiresAt: s.expiresAt.toISOString(),
      idleExpiresAt: s.idleExpiresAt.toISOString(),
    });
  });

  // Always 202, whether or not the account exists.
  auth.post('/recovery', async (c) => {
    const body = await readBody(c, recoveryRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    await identity.requestRecovery(body.email, ctxOf(c));
    return c.body(null, 202);
  });

  auth.post('/recovery/confirm', async (c) => {
    const body = await readBody(c, recoveryConfirmRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const result = await identity.confirmRecovery(body.token, body.password, body.code, ctxOf(c));
    if (result.ok) {
      clearSessionCookie(c);
      return c.body(null, 204);
    }
    if (result.error === 'too_many_attempts') return refused(c, result);
    return result.error === 'weak_password' ? fail(c, 'weak_password', 422) : fail(c, 'invalid_recovery', 400);
  });

  auth.post('/password', requireSession(identity, ipHeader), async (c) => {
    const body = await readBody(c, passwordChangeRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const result = await identity.changePassword(c.get('session').user.id, body.currentPassword, body.newPassword, body.code, ctxOf(c));
    if (result.ok) {
      clearSessionCookie(c);
      return c.body(null, 204);
    }
    return result.error === 'weak_password' ? fail(c, 'weak_password', 422) : refused(c, result);
  });

  return auth;
}