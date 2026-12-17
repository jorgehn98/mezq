import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Transaction } from 'kysely';
import type pg from 'pg';
import { now } from '../../kernel/clock.ts';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import { schemaDb } from '../../kernel/db.ts';
import { sha256Hex } from '../../kernel/hash.ts';
import { enqueue } from '../../kernel/jobs/queue.ts';
import { JobError, type JobHandler } from '../../kernel/jobs/worker.ts';
import { MailError, type Mailer, type MailMessage } from '../../kernel/mail/mailer.ts';
import { withUser } from '../../kernel/tenant.ts';
import { record, type AuditActor, type AuditEvent } from '../audit/index.ts';
import { actions } from './actions.ts';
import { authGateway, type AuthConfig } from './auth-client.ts';
import { IdentityError } from './errors.ts';
import { countFailure, LOCK_AFTER, lockGuards, resetAccount, retryAfter, type Guard } from './guards.ts';
import { lockedMail, recoveryMail, type Locale } from './mail.ts';
import { newSessionToken, seal, sessionTokenHash, unseal } from './tokens.ts';

/** Inactivity and absolute limits of an active session, and the life of a pending one (decision 0013). */
export const IDLE_MS = 15 * 60_000;
export const ABSOLUTE_MS = 12 * 60 * 60_000;
export const PENDING_MS = 10 * 60_000;
/** Supabase accepts a TOTP code for up to 90 s (the current step and its neighbours): spent codes are refused for longer (IDN-D7). */
const TOTP_REUSE_MS = 2 * 60_000;
/** At most one recovery mail per user in each window (IDN-D8). */
const RECOVERY_WINDOW_MS = 5 * 60_000;

export const RECOVERY_MAIL_JOB = 'identity.recovery_mail';
export const LOCKED_MAIL_JOB = 'identity.locked_mail';

export interface IdentityOptions {
  /** The `mezq_app` pool. */
  pool: pg.Pool;
  auth: AuthConfig;
  /** The origin users open Mezq on; recovery links point at it. */
  publicOrigin: string;
  /** Minimum duration of a refused login, MFA, recovery or re-authentication answer (IDN-D5). */
  failureFloorMs?: number;
}

/** Who is calling and from where; both go into the access events. `ip` must be an IP address or null. */
export interface RequestContext {
  ip: string | null;
  requestId: string | null;
}

export type SessionState = 'mfa_enroll' | 'mfa_verify' | 'active';

export interface UserView {
  id: string;
  email: string;
  displayName: string;
  locale: Locale;
}

export interface SessionView {
  id: string;
  state: SessionState;
  user: UserView;
  expiresAt: Date;
  idleExpiresAt: Date;
}

/** A refused attempt. Never says whether the account exists, is locked, or which secret was wrong. */
export type Refusal = { ok: false; error: 'invalid_credentials' } | { ok: false; error: 'too_many_attempts'; retryAfter: number };
export type StepResult = { ok: true; token: string; state: SessionState } | Refusal;

const INVALID: Refusal = { ok: false, error: 'invalid_credentials' };
const SYSTEM: AuditActor = { userId: null, name: null, email: null, role: 'system' };
const ANONYMOUS: AuditActor = { userId: null, name: null, email: null, role: 'anonymous' };

type UserRow = { id: string; email: string; display_name: string; locale: string; status: string };
type Trx = Transaction<IdentityDB>;

/** Supabase Auth stores emails trimmed and in lowercase; Mezq compares them the same way (IDN-D2). */
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Mezq's password policy (IDN-D6): 12 characters at least, 72 bytes at most (bcrypt). Auth checks it too. */
export const passwordAllowed = (password: string) => [...password].length >= 12 && Buffer.byteLength(password, 'utf8') <= 72;

const userView = (u: UserRow): UserView => ({ id: u.id, email: u.email, displayName: u.display_name, locale: u.locale as Locale });
const actorOf = (u: UserRow | undefined): AuditActor =>
  u ? { userId: u.id, name: u.display_name, email: u.email, role: 'user' } : ANONYMOUS;

export type Identity = ReturnType<typeof createIdentity>;

export function createIdentity(options: IdentityOptions) {
  const db = schemaDb<IdentityDB>(options.pool, 'identity');
  const auth = authGateway(options.auth);
  const floorMs = options.failureFloorMs ?? 400;
  const origin = new URL(options.publicOrigin).origin;

  const audit = (trx: Trx, ctx: RequestContext, event: Omit<AuditEvent, 'organizationId' | 'ip' | 'requestId'>) =>
    record(trx, { organizationId: null, ip: ctx.ip, requestId: ctx.requestId, ...event });

  /** Refusals take at least `floorMs`, so a locked or unknown account (answered without Auth) is not faster. */
  async function padded<T extends { ok: boolean }>(started: number, result: T): Promise<T> {
    const wait = floorMs - (performance.now() - started);
    if (!result.ok && wait > 0) await sleep(wait);
    return result;
  }

  /** Refuses before any secret is checked: an account at the lock threshold, or a guard still waiting. */
  function gate(guards: Guard[], at: Date): Refusal | null {
    if ((guards[0] as Guard).failures >= LOCK_AFTER) return INVALID;
    const wait = Math.max(...guards.map((g) => retryAfter(g, at)));
    return wait > 0 ? { ok: false, error: 'too_many_attempts', retryAfter: wait } : null;
  }

  async function endOpenSessions(trx: Trx, userId: string, reason: 'revoked', at: Date): Promise<void> {
    await trx
      .updateTable('sessions')
      .set({ ended_at: at, end_reason: reason, pending_auth: null })
      .where('user_id', '=', userId)
      .where('ended_at', 'is', null)
      .execute();
  }

  /**
   * Counts a failed secret and records it; on the fifth consecutive failure of an active account,
   * locks it: status, Auth ban, every Mezq session revoked and a mail job (IDN-D5). The audit
   * events go last, as record() requires.
   */
  async function refuse(trx: Trx, guards: Guard[], user: UserRow | undefined, email: string, ctx: RequestContext, failed: typeof actions.loginFailed, stage: string): Promise<Refusal> {
    const at = now();
    // The account row is locked, so its count cannot move under us. The ban (a call to Auth) goes
    // before countFailure, which locks the IP row other attempts from the same network share.
    const locking = user?.status === 'active' && (guards[0] as Guard).failures + 1 >= LOCK_AFTER;
    if (locking) await auth.setBanned(user.id, true);
    const failures = await countFailure(trx, guards, at);
    if (locking) {
      await trx.updateTable('users').set({ status: 'locked', updated_at: at }).where('id', '=', user.id).execute();
      await endOpenSessions(trx, user.id, 'revoked', at);
      await enqueue(trx, { kind: LOCKED_MAIL_JOB, idempotencyKey: `${LOCKED_MAIL_JOB}:${user.id}:${at.getTime()}`, subjectId: user.id });
    }
    await audit(trx, ctx, {
      actor: actorOf(user),
      action: failed,
      object: { type: 'user', id: user?.id ?? null },
      newValues: user ? { stage } : { stage, email_hash: sha256Hex(email) },
    });
    if (locking) await audit(trx, ctx, { actor: SYSTEM, action: actions.accountLocked, object: { type: 'user', id: user.id }, newValues: { failures } });
    return INVALID;
  }

  /** Records a TOTP code as spent; false when the user already spent it in the last two minutes (IDN-D7). */
  async function spendCode(trx: Trx, userId: string, code: string, at: Date): Promise<boolean> {
    const spent = await trx
      .insertInto('totp_uses')
      .values({ user_id: userId, code_hash: sha256Hex(`${userId}:${code}`), used_at: at })
      .onConflict((oc) =>
        oc
          .columns(['user_id', 'code_hash'])
          .doUpdateSet({ used_at: at })
          .where('totp_uses.used_at', '<', new Date(at.getTime() - TOTP_REUSE_MS)),
      )
      .returning('user_id')
      .executeTakeFirst();
    return spent !== undefined;
  }

  /**
   * Password and TOTP of a signed-in user, counted by the guards (E5 re-authentication, password
   * change). The aal2 Supabase session is closed unless `keepOpen`, in which case the caller closes it.
   */
  async function reauthenticate(trx: Trx, user: UserRow, password: string, code: string, ctx: RequestContext, keepOpen: boolean) {
    const guards = await lockGuards(trx, user.email, ctx.ip);
    const gated = gate(guards, now());
    if (gated) return gated;
    const opened = user.status === 'active' ? await auth.signInWithPassword(user.email, password, ctx.ip) : null;
    const factor = opened?.userId === user.id ? opened.totpFactorId : null;
    const fresh = factor !== null && (await spendCode(trx, user.id, code, now()));
    const upgraded = opened !== null && factor !== null && fresh && (await opened.upgrade(factor, code));
    if (!opened || !upgraded) {
      if (opened) await opened.signOut('local');
      return refuse(trx, guards, user, user.email, ctx, actions.reauthFailed, opened ? 'totp' : 'password');
    }
    await resetAccount(trx, user.email);
    if (!keepOpen) await opened.signOut('local');
    return { ok: true as const, session: opened };
  }

  const findUser = (trx: Trx | typeof db, where: { id: string } | { email: string }) =>
    trx
      .selectFrom('users')
      .select(['id', 'email', 'display_name', 'locale', 'status'])
      .where('id' in where ? 'id' : 'email', '=', 'id' in where ? where.id : where.email)
      .executeTakeFirst();

  /** The open session of `token` with its user, or undefined. */
  const openSession = (trx: Trx | typeof db, hash: string) =>
    trx
      .selectFrom('sessions')
      .innerJoin('users', 'users.id', 'sessions.user_id')
      .select([
        'sessions.id',
        'sessions.state',
        'sessions.factor_id',
        'sessions.pending_auth',
        'sessions.last_seen_at',
        'sessions.expires_at',
        'users.id as user_id',
        'users.email',
        'users.display_name',
        'users.locale',
        'users.status',
      ])
      .where('sessions.token_hash', '=', hash)
      .where('sessions.ended_at', 'is', null)
      .executeTakeFirst();

  type OpenSession = NonNullable<Awaited<ReturnType<typeof openSession>>>;
  const userOf = (s: OpenSession): UserRow => ({ id: s.user_id, email: s.email, display_name: s.display_name, locale: s.locale, status: s.status });

  /** A pending session that is still usable, or undefined. */
  async function pendingSession(token: string): Promise<OpenSession | undefined> {
    const hash = sessionTokenHash(token);
    const session = hash ? await openSession(db, hash) : undefined;
    if (!session || session.state === 'active' || !session.pending_auth) return undefined;
    if (now() >= session.expires_at || session.status !== 'active') return undefined;
    return session;
  }

  async function createSession(trx: Trx, userId: string, state: SessionState, at: Date, ctx: RequestContext, pending?: { factorId: string | null; accessToken: string }) {
    const token = newSessionToken();
    const id = randomUUID();
    await trx
      .insertInto('sessions')
      .values({
        id,
        token_hash: sessionTokenHash(token) as string,
        user_id: userId,
        state,
        factor_id: pending?.factorId ?? null,
        pending_auth: pending ? seal(token, pending.accessToken) : null,
        ip: ctx.ip,
        created_at: at,
        last_seen_at: at,
        expires_at: new Date(at.getTime() + (state === 'active' ? ABSOLUTE_MS : PENDING_MS)),
      })
      .execute();
    return { id, token };
  }

  async function send(mailer: Mailer, message: MailMessage): Promise<void> {
    try {
      await mailer.send(message);
    } catch (error) {
      if (error instanceof MailError) throw new JobError(error.code, error.retryable);
      throw error;
    }
  }

  return {
    /**
     * Step 1 of the login: email and password. A known, active account that Auth accepts gets a
     * pending session: `mfa_verify` when it has a TOTP factor, `mfa_enroll` when it must create one.
     * An account at the lock threshold, a locked or unknown one never reaches Auth.
     */
    async login(rawEmail: string, password: string, ctx: RequestContext): Promise<StepResult> {
      const started = performance.now();
      const email = normalizeEmail(rawEmail);
      const result = await db.transaction().execute(async (trx): Promise<StepResult> => {
        const guards = await lockGuards(trx, email, ctx.ip);
        const at = now();
        const gated = gate(guards, at);
        if (gated) return gated;
        const user = await findUser(trx, { email });
        const opened = user?.status === 'active' ? await auth.signInWithPassword(email, password, ctx.ip) : null;
        if (opened && opened.userId !== user?.id) {
          await opened.signOut('local');
          throw new IdentityError('state_conflict', 'auth and identity disagree on the user');
        }
        if (!user || !opened) return refuse(trx, guards, user, email, ctx, actions.loginFailed, 'password');
        const state = opened.totpFactorId ? 'mfa_verify' : 'mfa_enroll';
        const { token } = await createSession(trx, user.id, state, at, ctx, { factorId: opened.totpFactorId, accessToken: opened.accessToken });
        return { ok: true, token, state };
      });
      return padded(started, result);
    },

    /** Starts the TOTP enrollment of an `mfa_enroll` session; undefined when the session cannot enroll. */
    async enrollTotp(token: string, ctx: RequestContext) {
      const session = await pendingSession(token);
      if (session?.state !== 'mfa_enroll' || !session.pending_auth) return undefined;
      const enrollment = await auth.enrollTotp(session.user_id, unseal(token, session.pending_auth), ctx.ip);
      await db.updateTable('sessions').set({ factor_id: enrollment.factorId }).where('id', '=', session.id).where('ended_at', 'is', null).execute();
      return { qrCode: enrollment.qrCode, secret: enrollment.secret, uri: enrollment.uri };
    },

    /**
     * Step 2: the TOTP code of a pending session (the first code of an enrollment, or the code of
     * an enrolled factor). On success the pending session ends and a new `active` one, with a new
     * token, replaces it. Undefined when there is no usable pending session.
     */
    async verifyTotp(token: string, code: string, ctx: RequestContext): Promise<StepResult | undefined> {
      const started = performance.now();
      const session = await pendingSession(token);
      if (!session?.factor_id || !session.pending_auth) return undefined;
      const { factor_id: factorId, pending_auth: sealed } = session;
      const result = await withUser(db, session.user_id, async (trx): Promise<StepResult | undefined> => {
        const current = await trx.selectFrom('sessions').select('id').where('id', '=', session.id).where('ended_at', 'is', null).forUpdate().executeTakeFirst();
        if (!current) return undefined;
        const user = userOf(session);
        const guards = await lockGuards(trx, user.email, ctx.ip);
        const at = now();
        const gated = gate(guards, at);
        if (gated) return gated;
        const supabase = auth.resume(user.id, unseal(token, sealed), factorId, ctx.ip);
        const upgraded = (await spendCode(trx, user.id, code, at)) && (await supabase.upgrade(factorId, code));
        if (!upgraded) return refuse(trx, guards, user, user.email, ctx, actions.loginFailed, 'totp');
        await supabase.signOut('local');
        await resetAccount(trx, user.email);
        await trx.updateTable('sessions').set({ ended_at: at, end_reason: 'rotated', pending_auth: null }).where('id', '=', session.id).execute();
        const active = await createSession(trx, user.id, 'active', at, ctx);
        const actor = actorOf(user);
        if (session.state === 'mfa_enroll') {
          await audit(trx, ctx, { actor, action: actions.mfaEnrolled, object: { type: 'user', id: user.id }, sessionRef: active.id });
        }
        await audit(trx, ctx, { actor, action: actions.loginSucceeded, object: { type: 'session', id: active.id }, sessionRef: active.id });
        return { ok: true, token: active.token, state: 'active' };
      });
      return result && padded(started, result);
    },

    /**
     * The open session of `token`, or undefined. Ends it, and records why, when it went idle for
     * 15 minutes, passed its absolute limit or its user is no longer active. Every call but a poll
     * counts as activity of an active session.
     */
    async resolveSession(token: string | undefined, ctx: RequestContext, poll = false): Promise<SessionView | undefined> {
      const hash = sessionTokenHash(token);
      const session = hash ? await openSession(db, hash) : undefined;
      if (!session) return undefined;
      const at = now();
      const active = session.state === 'active';
      const idleAt = active ? new Date(session.last_seen_at.getTime() + IDLE_MS) : session.expires_at;
      const end = session.status !== 'active' ? 'revoked' : at >= session.expires_at ? 'expired' : at >= idleAt ? 'idle' : null;
      if (end) {
        await db.transaction().execute(async (trx) => {
          const ended = await trx
            .updateTable('sessions')
            .set({ ended_at: at, end_reason: end, pending_auth: null })
            .where('id', '=', session.id)
            .where('ended_at', 'is', null)
            .returning('id')
            .executeTakeFirst();
          if (ended && active && end !== 'revoked') {
            await audit(trx, ctx, {
              actor: actorOf(userOf(session)),
              action: actions.sessionExpired,
              object: { type: 'session', id: session.id },
              newValues: { cause: end },
              sessionRef: session.id,
            });
          }
        });
        return undefined;
      }
      if (active && !poll) {
        await db.updateTable('sessions').set({ last_seen_at: at }).where('id', '=', session.id).where('ended_at', 'is', null).execute();
      }
      return {
        id: session.id,
        state: session.state as SessionState,
        user: userView(userOf(session)),
        expiresAt: session.expires_at,
        idleExpiresAt: active && !poll ? new Date(at.getTime() + IDLE_MS) : idleAt,
      };
    },

    /** Ends the session of `token`, whatever its state. */
    async logout(token: string | undefined, ctx: RequestContext): Promise<void> {
      const hash = sessionTokenHash(token);
      if (!hash) return;
      await db.transaction().execute(async (trx) => {
        const ended = await trx
          .updateTable('sessions')
          .set({ ended_at: now(), end_reason: 'logout', pending_auth: null })
          .where('token_hash', '=', hash)
          .where('ended_at', 'is', null)
          .returning(['id', 'user_id'])
          .executeTakeFirst();
        if (!ended) return;
        const user = await findUser(trx, { id: ended.user_id });
        await audit(trx, ctx, { actor: actorOf(user), action: actions.sessionLoggedOut, object: { type: 'session', id: ended.id }, sessionRef: ended.id });
      });
    },

    /**
     * Queues a recovery mail for an active account, at most one per user every five minutes. Answers
     * the same, in at least `floorMs`, whether or not the account exists.
     */
    async requestRecovery(rawEmail: string, ctx: RequestContext): Promise<void> {
      const started = performance.now();
      const user = await findUser(db, { email: normalizeEmail(rawEmail) });
      if (user?.status === 'active') {
        await db.transaction().execute(async (trx) => {
          const window = Math.floor(now().getTime() / RECOVERY_WINDOW_MS);
          const job = await enqueue(trx, { kind: RECOVERY_MAIL_JOB, idempotencyKey: `${RECOVERY_MAIL_JOB}:${user.id}:${window}`, subjectId: user.id });
          if (job.created) await audit(trx, ctx, { actor: actorOf(user), action: actions.recoveryRequested, object: { type: 'user', id: user.id } });
        });
      }
      await padded(started, { ok: false });
    },

    /**
     * Completes a recovery: the single-use token of the mail, the TOTP code when the account has a
     * factor (counted by the guards), then the new password. Every session, Mezq's and Supabase's,
     * ends. The token is spent even when a later step fails.
     */
    async confirmRecovery(tokenHash: string, password: string, code: string | undefined, ctx: RequestContext) {
      const started = performance.now();
      type Outcome =
        | { ok: true }
        | { ok: false; error: 'invalid_recovery' | 'weak_password' }
        | { ok: false; error: 'too_many_attempts'; retryAfter: number };
      if (!passwordAllowed(password)) return { ok: false, error: 'weak_password' } as Outcome;
      const opened = await auth.verifyRecovery(tokenHash, ctx.ip);
      if (!opened) return padded<Outcome>(started, { ok: false, error: 'invalid_recovery' });
      const result = await withUser(db, opened.userId, async (trx): Promise<Outcome> => {
        try {
          const user = await findUser(trx, { id: opened.userId });
          if (user?.status !== 'active') return { ok: false, error: 'invalid_recovery' };
          if (opened.totpFactorId) {
            const guards = await lockGuards(trx, user.email, ctx.ip);
            const gated = gate(guards, now());
            if (gated) return gated.error === 'too_many_attempts' ? gated : { ok: false, error: 'invalid_recovery' as const };
            const upgraded = code !== undefined && (await spendCode(trx, user.id, code, now())) && (await opened.upgrade(opened.totpFactorId, code));
            if (!upgraded) {
              await refuse(trx, guards, user, user.email, ctx, actions.loginFailed, 'recovery_totp');
              return { ok: false, error: 'invalid_recovery' };
            }
          }
          if ((await opened.setPassword(password)) === 'weak_password') return { ok: false, error: 'weak_password' };
          const at = now();
          await endOpenSessions(trx, user.id, 'revoked', at);
          await resetAccount(trx, user.email);
          await audit(trx, ctx, { actor: actorOf(user), action: actions.passwordReset, object: { type: 'user', id: user.id } });
          return { ok: true };
        } finally {
          // Signs every Supabase session of the user out, the recovery one included.
          await opened.signOut('global');
        }
      });
      return padded(started, result);
    },

    /**
     * Changes the password of a signed-in user: current password and TOTP (counted by the guards),
     * then the new password. Every session of the user ends, this one included.
     */
    async changePassword(userId: string, currentPassword: string, newPassword: string, code: string, ctx: RequestContext) {
      const started = performance.now();
      type Outcome = { ok: true } | Refusal | { ok: false; error: 'weak_password' };
      if (!passwordAllowed(newPassword)) return { ok: false, error: 'weak_password' } as Outcome;
      const result = await withUser(db, userId, async (trx): Promise<Outcome> => {
        const user = await findUser(trx, { id: userId });
        if (!user) return INVALID;
        const checked = await reauthenticate(trx, user, currentPassword, code, ctx, true);
        if (!checked.ok) return checked;
        try {
          if ((await checked.session.setPassword(newPassword)) === 'weak_password') return { ok: false, error: 'weak_password' };
        } finally {
          await checked.session.signOut('global');
        }
        await endOpenSessions(trx, user.id, 'revoked', now());
        await audit(trx, ctx, { actor: actorOf(user), action: actions.passwordChanged, object: { type: 'user', id: user.id } });
        return { ok: true };
      });
      return padded(started, result);
    },

    /**
     * Re-authentication for an electronic signature (E5, decision 0008): password and TOTP on a
     * Supabase session that is closed before returning. Failures count towards the lock like a login.
     */
    async verifyCredentials(userId: string, password: string, code: string, ctx: RequestContext): Promise<{ ok: true } | Refusal> {
      const started = performance.now();
      const result = await withUser(db, userId, async (trx): Promise<{ ok: true } | Refusal> => {
        const user = await findUser(trx, { id: userId });
        if (!user) return INVALID;
        const checked = await reauthenticate(trx, user, password, code, ctx, false);
        return checked.ok ? { ok: true } : checked;
      });
      return padded(started, result);
    },

    /**
     * Creates an account: the Supabase user (after Mezq's password policy) and its identity row, in
     * that order; if the row cannot be written the Supabase user is deleted again. Used when an
     * invitation is accepted (composed in http).
     */
    async provisionUser(input: { email: string; password: string; displayName: string; locale: Locale }, ctx: RequestContext) {
      const email = normalizeEmail(input.email);
      const displayName = input.displayName.trim();
      // Callers validate input against the contracts; this is the last guard for the mail header.
      if (displayName === '' || /[\p{Cc}]/u.test(displayName)) throw new TypeError('displayName must be one non-empty line');
      if (!passwordAllowed(input.password)) return { ok: false as const, error: 'weak_password' as const };
      const created = await auth.createUser(email, input.password);
      if ('refused' in created) return { ok: false as const, error: created.refused };
      const user: UserRow = { id: created.userId, email, display_name: displayName, locale: input.locale, status: 'active' };
      try {
        await db.transaction().execute(async (trx) => {
          await trx.insertInto('users').values(user).execute();
          await resetAccount(trx, email);
          await audit(trx, ctx, { actor: actorOf(user), action: actions.userCreated, object: { type: 'user', id: user.id } });
        });
      } catch (error) {
        await auth.deleteUser(created.userId);
        throw error;
      }
      return { ok: true as const, userId: created.userId };
    },

    /**
     * Unlocks a locked account, with a mandatory reason. `actor` is the operator or an organization
     * administrator; the caller has authorized them.
     */
    async unlockAccount(actor: AuditActor, userId: string, reason: string, ctx: RequestContext): Promise<'unlocked' | 'not_locked' | 'not_found'> {
      return db.transaction().execute(async (trx) => {
        const user = await trx.selectFrom('users').select(['id', 'email', 'status']).where('id', '=', userId).forUpdate().executeTakeFirst();
        if (!user) return 'not_found';
        if (user.status !== 'locked') return 'not_locked';
        await auth.setBanned(user.id, false);
        await trx.updateTable('users').set({ status: 'active', updated_at: now() }).where('id', '=', user.id).execute();
        await resetAccount(trx, user.email);
        await audit(trx, ctx, { actor, action: actions.accountUnlocked, object: { type: 'user', id: user.id }, reason });
        return 'unlocked';
      });
    },

    /**
     * Removes the user's TOTP factor after a lost device, with a mandatory reason, and ends every
     * session: the next login asks to enroll again. The operator runs it at an administrator's request.
     */
    async resetMfa(actor: AuditActor, userId: string, reason: string, ctx: RequestContext): Promise<'reset' | 'not_found'> {
      return db.transaction().execute(async (trx) => {
        const user = await trx.selectFrom('users').select('id').where('id', '=', userId).forUpdate().executeTakeFirst();
        if (!user) return 'not_found';
        const factors = await auth.deleteFactors(user.id);
        await endOpenSessions(trx, user.id, 'revoked', now());
        await audit(trx, ctx, { actor, action: actions.mfaReset, object: { type: 'user', id: user.id }, newValues: { factors }, reason });
        return 'reset';
      });
    },

    /** Whether the user is a platform operator. */
    async isOperator(userId: string): Promise<boolean> {
      const row = await withUser(db, userId, (trx) =>
        trx.selectFrom('platform_operators').select('user_id').where('user_id', '=', userId).executeTakeFirst(),
      );
      return row !== undefined;
    },

    /** The job handlers of this core, to register in the worker. */
    jobHandlers(mailer: Mailer): Record<string, JobHandler> {
      const recipient = async (userId: string | null) => {
        const user = userId ? await findUser(db, { id: userId }) : undefined;
        return user && { email: user.email, name: user.display_name, locale: user.locale as Locale, status: user.status };
      };
      const unavailable = (error: unknown) => {
        if (error instanceof IdentityError) throw new JobError(error.code, error.code === 'auth_unavailable');
        throw error;
      };
      return {
        async [RECOVERY_MAIL_JOB](job) {
          const to = await recipient(job.subjectId);
          if (to?.status !== 'active') return;
          const token = await auth.recoveryToken(to.email).catch(unavailable);
          if (!token) return;
          const factors = await auth.hasTotp(job.subjectId as string).catch(unavailable);
          // The fragment never reaches a server log; `totp=1` tells the page to ask for the code.
          const link = `${origin}/app/recover#token=${token}${factors ? '&totp=1' : ''}`;
          await send(mailer, recoveryMail(to, link));
        },
        async [LOCKED_MAIL_JOB](job) {
          const to = await recipient(job.subjectId);
          if (to) await send(mailer, lockedMail(to));
        },
      };
    },
  };
}