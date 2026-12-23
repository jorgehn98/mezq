import {
  loginRequest,
  mailboxProofRequest,
  mfaVerifyRequest,
  passwordChangeRequest,
  profileUpdateRequest,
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
import { clearSessionCookie, requireSession, sessionToken, setSessionCookie, type SessionEnv } from './session.ts';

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
export function authRoutes(identity: Identity): Hono<SessionEnv> {
  const auth = new Hono<SessionEnv>();
  const ctxOf = (c: Context<SessionEnv>) => c.get('ctx');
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
    if (enrollment === 'mailbox_proof_required') return fail(c, enrollment, 403);
    return c.json<MfaEnrollResponse>(enrollment);
  });

  // A new enrollment link on the user's request (a lost mail), ten minutes after the last one (IDN-D14).
  auth.post('/mfa/link', async (c) => {
    const result = await identity.requestEnrollLink(sessionToken(c) ?? '');
    if (!result) return fail(c, 'unauthenticated', 401);
    if (!result.ok) return refused(c, { ok: false, error: 'too_many_attempts', retryAfter: result.retryAfter });
    return c.body(null, 202);
  });

  // The enrollment link's token, posted by the page it opens from a session waiting to enroll.
  auth.post('/mfa/proof', async (c) => {
    const body = await readBody(c, mailboxProofRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    if (!(await identity.proveMailbox(sessionToken(c) ?? '', body.token, ctxOf(c)))) return fail(c, 'invalid_proof', 400);
    return c.body(null, 204);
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

  auth.get('/session', requireSession(identity, ['mfa_enroll', 'mfa_verify', 'active']), async (c) => {
    const s = c.get('session');
    // Between password and TOTP nothing of the profile is shown (IDN-D4).
    if (s.state === 'mfa_enroll') return c.json<SessionResponse>({ state: s.state, expiresAt: s.expiresAt.toISOString(), mailboxProven: s.mailboxProven });
    if (s.state !== 'active') return c.json<SessionResponse>({ state: s.state, expiresAt: s.expiresAt.toISOString() });
    const isOperator = await identity.isOperator(s.user.id);
    // What is left, so the page never compares its clock with the server's.
    const left = (end: Date) => Math.max(0, end.getTime() - Date.now());
    return c.json<SessionResponse>({ state: s.state, user: s.user, isOperator, idleLeftMs: left(s.idleExpiresAt), leftMs: left(s.expiresAt) });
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
    return result.error === 'invalid_recovery' ? fail(c, 'invalid_recovery', 400) : fail(c, result.error, 422);
  });

  // The account's language (T09): the app switches to it at sign-in and mails follow it.
  auth.patch('/me', requireSession(identity), async (c) => {
    const body = await readBody(c, profileUpdateRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const session = c.get('session');
    const result = await identity.setLocale(session.user.id, body.locale, session.id, ctxOf(c));
    return result === 'not_found' ? fail(c, 'unauthenticated', 401) : c.body(null, 204);
  });

  auth.post('/password', requireSession(identity), async (c) => {
    const body = await readBody(c, passwordChangeRequest);
    if (!body) return fail(c, 'invalid_request', 400);
    const result = await identity.changePassword(c.get('session').user.id, body.currentPassword, body.newPassword, body.code, ctxOf(c));
    if (result.ok) {
      clearSessionCookie(c);
      return c.body(null, 204);
    }
    if (result.error === 'weak_password' || result.error === 'same_password') return fail(c, result.error, 422);
    // What is left is a refusal; TypeScript does not narrow a member whose error is a union of literals.
    return refused(c, result as Refusal);
  });

  return auth;
}