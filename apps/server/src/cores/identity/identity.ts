import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { reasonText } from '@mezq/contracts/auth';
import type { Kysely, Transaction } from 'kysely';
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
import { authGateway, type AuthConfig, type AuthSession } from './auth-client.ts';
import { IdentityError } from './errors.ts';
import {
  countIpFailure,
  INVALID,
  LOCK_AFTER,
  lockAccount,
  releaseAttempt,
  reserveAttempt,
  resetAccount,
  type Refusal,
  type Reservation,
} from './guards.ts';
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
/** Longer than the Auth calls an MFA change makes (each bounded by the gateway's timeout). */
const MFA_LEASE_MS = 60_000;

export const RECOVERY_MAIL_JOB = 'identity.recovery_mail';
export const LOCKED_MAIL_JOB = 'identity.locked_mail';
/** Brings the Auth ban of a user in line with the Mezq status (IDN-D5). */
export const SYNC_BAN_JOB = 'identity.sync_ban';

export interface IdentityOptions {
  /** The `mezq_app` pool. */
  pool: pg.Pool;
  auth: AuthConfig;
  /** The origin users open Mezq on; recovery links point at it. */
  publicOrigin: string;
  /** Minimum duration of a refused login, MFA, recovery or re-authentication answer (IDN-D5). */
  failureFloorMs?: number;
}

/**
 * Who is calling and from where, once per request; both go into the access events. `ip` is an IP
 * address or null when the request carried none we trust.
 */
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
  /** For a pending session, its expiry. */
  idleExpiresAt: Date;
}

export type { Refusal };
export type StepResult = { ok: true; token: string; state: SessionState } | Refusal;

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

/** Logs an identity incident with identifiers only: never an email, a token or an answer from Auth. */
function warn(event: string, ctx: RequestContext, userId: string | null, error?: unknown): void {
  const code = error instanceof IdentityError ? error.code : error === undefined ? null : 'unexpected';
  console.warn(`identity ${event} request=${ctx.requestId ?? '-'} user=${userId ?? '-'}${code ? ` code=${code}` : ''}`);
}

export type Identity = ReturnType<typeof createIdentity>;

/*
 * Ordering rule of every command (IDN-D13): validate everything the local writes need (reason, event
 * data); commit the local effects that must stand (revoking sessions, counting a failure, a lock);
 * only then call Auth, with no row lock and no audit head held; and record the outcome in its own
 * transaction. A failure in Auth never undoes what is already committed, and closing a Supabase
 * session is best effort.
 */
export function createIdentity(options: IdentityOptions) {
  const db: Kysely<IdentityDB> = schemaDb<IdentityDB>(options.pool, 'identity');
  const auth = authGateway(options.auth);
  const floorMs = options.failureFloorMs ?? 400;
  const origin = new URL(options.publicOrigin).origin;

  const audit = (trx: Trx, ctx: RequestContext, event: Omit<AuditEvent, 'organizationId' | 'ip' | 'requestId'>) =>
    record(trx, { organizationId: null, ip: ctx.ip, requestId: ctx.requestId, ...event });

  /** Refusals take at least `floorMs`, so an answer given without Auth is not faster than one with it. */
  async function padded<T extends { ok: boolean }>(started: number, result: T): Promise<T> {
    const wait = floorMs - (performance.now() - started);
    if (!result.ok && wait > 0) await sleep(wait);
    return result;
  }

  /** Runs a remote step whose failure must not change the answer (closing a Supabase session, syncing a ban). */
  async function bestEffort(event: string, ctx: RequestContext, userId: string, step: () => Promise<unknown>): Promise<void> {
    try {
      await step();
    } catch (error) {
      warn(event, ctx, userId, error);
    }
  }

  const findUser = (trx: Trx | Kysely<IdentityDB>, where: { id: string } | { email: string }) =>
    trx
      .selectFrom('users')
      .select(['id', 'email', 'display_name', 'locale', 'status'])
      .where('id' in where ? 'id' : 'email', '=', 'id' in where ? where.id : where.email)
      .executeTakeFirst();

  async function endOpenSessions(trx: Trx, userId: string, at: Date): Promise<void> {
    await trx
      .updateTable('sessions')
      .set({ ended_at: at, end_reason: 'revoked', pending_auth: null })
      .where('user_id', '=', userId)
      .where('ended_at', 'is', null)
      .execute();
  }

  /** Brings the Auth ban in line with the Mezq status: banned unless active. Idempotent. */
  async function syncBan(userId: string): Promise<void> {
    const user = await findUser(db, { id: userId });
    if (user) await auth.setBanned(user.id, user.status !== 'active');
  }

  const scheduleBanSync = (trx: Trx, userId: string, at: Date) =>
    enqueue(trx, { kind: SYNC_BAN_JOB, idempotencyKey: `${SYNC_BAN_JOB}:${userId}:${at.getTime()}`, subjectId: userId });

  /** Hands an admitted attempt back, in its own short transaction. */
  const release = (r: Reservation) => db.transaction().execute((trx) => releaseAttempt(trx, r));

  /**
   * Records a refused secret whose account attempt is already counted: counts the network, and the
   * attempt that reached the lock threshold locks the account (once: only an active account
   * changes). The lock revokes every session in the same transaction and leaves the Auth ban and
   * the mail to jobs (outbox); the ban is also tried at once.
   */
  async function fail(user: UserRow | undefined, email: string, r: Reservation, ctx: RequestContext, failed: typeof actions.loginFailed, stage: string): Promise<Refusal> {
    const at = now();
    const locked = await db.transaction().execute(async (trx) => {
      await lockAccount(trx, email);
      const locking =
        user !== undefined &&
        r.failures >= LOCK_AFTER &&
        (await trx.updateTable('users').set({ status: 'locked', updated_at: at }).where('id', '=', user.id).where('status', '=', 'active').returning('id').executeTakeFirst()) !== undefined;
      if (locking) {
        await endOpenSessions(trx, user.id, at);
        await enqueue(trx, { kind: LOCKED_MAIL_JOB, idempotencyKey: `${LOCKED_MAIL_JOB}:${user.id}:${at.getTime()}`, subjectId: user.id });
        await scheduleBanSync(trx, user.id, at);
      }
      await countIpFailure(trx, ctx.ip, at);
      await audit(trx, ctx, {
        actor: actorOf(user),
        action: failed,
        object: { type: 'user', id: user?.id ?? null },
        newValues: user ? { stage } : { stage, email_hash: sha256Hex(email) },
      });
      if (locking) await audit(trx, ctx, { actor: SYSTEM, action: actions.accountLocked, object: { type: 'user', id: user.id }, newValues: { failures: r.failures } });
      return locking;
    });
    if (locked && user) await bestEffort('ban_failed', ctx, user.id, () => syncBan(user.id));
    return INVALID;
  }

  /** Records a TOTP code as spent; false when the user already spent it in the last two minutes (IDN-D7). */
  const spendCode = (userId: string, code: string) =>
    withUser(db, userId, async (trx) => {
      const at = now();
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
    });

  /**
   * An MFA change in progress on one account (IDN-D12): enrolling, verifying a new factor or a
   * reset. Taken in one statement, held across the Auth calls without any row lock, released at the
   * end; a second change meanwhile is refused (409) instead of interleaving with it.
   */
  async function takeMfaLease(userId: string): Promise<string | undefined> {
    const lease = randomUUID();
    const at = now();
    const taken = await db
      .updateTable('users')
      .set({ mfa_lease: lease, mfa_lease_until: new Date(at.getTime() + MFA_LEASE_MS) })
      .where('id', '=', userId)
      .where((w) => w.or([w('mfa_lease', 'is', null), w('mfa_lease_until', '<', at)]))
      .returning('id')
      .executeTakeFirst();
    return taken && lease;
  }

  const holdsMfaLease = async (trx: Trx, userId: string, lease: string) =>
    (await trx.selectFrom('users').select('id').where('id', '=', userId).where('mfa_lease', '=', lease).where('mfa_lease_until', '>', now()).executeTakeFirst()) !== undefined;

  const releaseMfaLease = (userId: string, lease: string, ctx: RequestContext) =>
    bestEffort('mfa_lease_release_failed', ctx, userId, () =>
      db.updateTable('users').set({ mfa_lease: null, mfa_lease_until: null }).where('id', '=', userId).where('mfa_lease', '=', lease).execute(),
    );

  /**
   * Password and TOTP of a signed-in user, counted by the guards (E5 re-authentication, password
   * change). Returns the open aal2 Supabase session, which the caller closes.
   */
  async function reauthenticate(user: UserRow, password: string, code: string, ctx: RequestContext): Promise<{ ok: true; session: AuthSession } | Refusal> {
    const admitted = await reserveAttempt(db, user.email, ctx.ip, now());
    if (!admitted.ok) return admitted;
    const r = admitted.reservation;
    let opened: AuthSession | null | 'banned';
    try {
      opened = user.status === 'active' ? await auth.signInWithPassword(user.email, password, ctx.ip) : null;
    } catch (error) {
      await release(r);
      throw error;
    }
    if (opened === 'banned') {
      // Mezq says active but the Auth ban is not lifted yet: an incident, not a wrong secret.
      await release(r);
      warn('auth_ban_out_of_sync', ctx, user.id);
      return INVALID;
    }
    if (!opened || opened.userId !== user.id) return fail(user, user.email, r, ctx, actions.reauthFailed, 'password');
    const session = opened;
    const factor = session.totpFactorId;
    let upgraded: boolean;
    try {
      upgraded = factor !== null && (await spendCode(user.id, code)) && (await session.upgrade(factor, code));
    } catch (error) {
      await release(r);
      await bestEffort('auth_sign_out_failed', ctx, user.id, () => session.signOut('local'));
      throw error;
    }
    if (!upgraded) {
      const refusal = await fail(user, user.email, r, ctx, actions.reauthFailed, 'totp');
      await bestEffort('auth_sign_out_failed', ctx, user.id, () => session.signOut('local'));
      return refusal;
    }
    await db.transaction().execute(async (trx) => {
      await lockAccount(trx, user.email);
      await resetAccount(trx, user.email);
    });
    return { ok: true, session };
  }

  /** Revokes every Mezq session of the user, committed before Auth is asked to change anything. */
  const revokeSessions = (user: { id: string; email: string }, alsoReset: boolean) =>
    db.transaction().execute(async (trx) => {
      await lockAccount(trx, user.email);
      if (alsoReset) await resetAccount(trx, user.email);
      await endOpenSessions(trx, user.id, now());
    });

  const openSession = (trx: Trx | Kysely<IdentityDB>, hash: string) =>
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
  async function pendingSession(token: string): Promise<(OpenSession & { pending_auth: string }) | undefined> {
    const hash = sessionTokenHash(token);
    const session = hash ? await openSession(db, hash) : undefined;
    if (!session || session.state === 'active' || session.pending_auth === null) return undefined;
    if (now() >= session.expires_at || session.status !== 'active') return undefined;
    return { ...session, pending_auth: session.pending_auth };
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
     * An account at the lock threshold, a locked or unknown one never reaches Auth. When Auth fails
     * or limits, the answer is the generic refusal, uncounted (IDN-D5), so an incident reveals nothing.
     */
    async login(rawEmail: string, password: string, ctx: RequestContext): Promise<StepResult> {
      const started = performance.now();
      const email = normalizeEmail(rawEmail);
      const user = await findUser(db, { email });
      const admitted = await reserveAttempt(db, email, ctx.ip, now());
      if (!admitted.ok) return padded(started, admitted);
      const r = admitted.reservation;
      if (user?.status !== 'active') return padded(started, await fail(user, email, r, ctx, actions.loginFailed, 'password'));
      let opened: AuthSession | null | 'banned';
      try {
        opened = await auth.signInWithPassword(email, password, ctx.ip);
      } catch (error) {
        if (!(error instanceof IdentityError)) throw error;
        await release(r);
        warn('login_auth_unavailable', ctx, user.id, error);
        return padded(started, INVALID);
      }
      if (opened === 'banned') {
        await release(r);
        warn('auth_ban_out_of_sync', ctx, user.id);
        return padded(started, INVALID);
      }
      if (!opened) return padded(started, await fail(user, email, r, ctx, actions.loginFailed, 'password'));
      const session = opened;
      if (session.userId !== user.id) {
        await release(r);
        await bestEffort('auth_sign_out_failed', ctx, user.id, () => session.signOut('local'));
        throw new IdentityError('state_conflict', 'auth and identity disagree on the user');
      }
      const state = session.totpFactorId ? 'mfa_verify' : 'mfa_enroll';
      const created = await db.transaction().execute(async (trx) => {
        await lockAccount(trx, email);
        await releaseAttempt(trx, r);
        if ((await findUser(trx, { id: user.id }))?.status !== 'active') return undefined;
        return createSession(trx, user.id, state, now(), ctx, { factorId: session.totpFactorId, accessToken: session.accessToken });
      });
      if (!created) {
        await bestEffort('auth_sign_out_failed', ctx, user.id, () => session.signOut('local'));
        return padded(started, INVALID);
      }
      return { ok: true, token: created.token, state };
    },

    /**
     * Starts the TOTP enrollment of an `mfa_enroll` session; undefined when the session cannot
     * enroll. Holds the account's MFA lease, so no factor is removed under a verification in flight.
     */
    async enrollTotp(token: string, ctx: RequestContext) {
      const session = await pendingSession(token);
      if (session?.state !== 'mfa_enroll') return undefined;
      const lease = await takeMfaLease(session.user_id);
      if (!lease) throw new IdentityError('state_conflict', 'another MFA change is in progress');
      try {
        const enrollment = await auth.enrollTotp(session.user_id, unseal(token, session.pending_auth), ctx.ip);
        // Checked again after Auth: the session may have ended, or the lease run out, meanwhile.
        const stored = await db.transaction().execute(async (trx) => {
          await lockAccount(trx, session.email);
          if (!(await holdsMfaLease(trx, session.user_id, lease))) return false;
          const updated = await trx
            .updateTable('sessions')
            .set({ factor_id: enrollment.factorId })
            .where('id', '=', session.id)
            .where('ended_at', 'is', null)
            .returning('id')
            .executeTakeFirst();
          return updated !== undefined;
        });
        return stored ? { qrCode: enrollment.qrCode, secret: enrollment.secret, uri: enrollment.uri } : undefined;
      } finally {
        await releaseMfaLease(session.user_id, lease, ctx);
      }
    },

    /**
     * Step 2: the TOTP code of a pending session (the first code of an enrollment, or the code of
     * an enrolled factor). On success the pending session ends and a new `active` one, with a new
     * token, replaces it. Undefined when there is no usable pending session.
     */
    async verifyTotp(token: string, code: string, ctx: RequestContext): Promise<StepResult | undefined> {
      const started = performance.now();
      const session = await pendingSession(token);
      if (!session?.factor_id) return undefined;
      const factorId = session.factor_id;
      const user = userOf(session);
      const lease = session.state === 'mfa_enroll' ? await takeMfaLease(user.id) : null;
      if (lease === undefined) throw new IdentityError('state_conflict', 'another MFA change is in progress');
      try {
        const admitted = await reserveAttempt(db, user.email, ctx.ip, now());
        if (!admitted.ok) return padded(started, admitted);
        const r = admitted.reservation;
        const supabase = auth.resume(user.id, unseal(token, session.pending_auth), factorId, ctx.ip);
        let upgraded: boolean;
        try {
          upgraded = (await spendCode(user.id, code)) && (await supabase.upgrade(factorId, code));
        } catch (error) {
          await release(r);
          throw error;
        }
        if (!upgraded) return padded(started, await fail(user, user.email, r, ctx, actions.loginFailed, 'totp'));
        // Activated under the account mutex, after checking again what Auth's answer may have outlived.
        const active = await db.transaction().execute(async (trx) => {
          await lockAccount(trx, user.email);
          const open = await trx.selectFrom('sessions').select('id').where('id', '=', session.id).where('ended_at', 'is', null).forUpdate().executeTakeFirst();
          const current = await findUser(trx, { id: user.id });
          if (!open || current?.status !== 'active' || (lease && !(await holdsMfaLease(trx, user.id, lease)))) {
            await releaseAttempt(trx, r);
            return undefined;
          }
          const at = now();
          await resetAccount(trx, user.email);
          await trx.updateTable('sessions').set({ ended_at: at, end_reason: 'rotated', pending_auth: null }).where('id', '=', session.id).execute();
          const created = await createSession(trx, user.id, 'active', at, ctx);
          const actor = actorOf(user);
          if (session.state === 'mfa_enroll') {
            await audit(trx, ctx, { actor, action: actions.mfaEnrolled, object: { type: 'user', id: user.id }, sessionRef: created.id });
          }
          await audit(trx, ctx, { actor, action: actions.loginSucceeded, object: { type: 'session', id: created.id }, sessionRef: created.id });
          return created;
        });
        await bestEffort('auth_sign_out_failed', ctx, user.id, () => supabase.signOut('local'));
        return active && { ok: true, token: active.token, state: 'active' };
      } finally {
        if (lease) await releaseMfaLease(user.id, lease, ctx);
      }
    },

    /**
     * The open session of `token`, or undefined. One statement checks and touches it, so a session
     * ended by a concurrent logout or revocation never authorizes a request. A session that went
     * idle for 15 minutes, passed its absolute limit or whose user is no longer active is ended and,
     * if it was active, the reason recorded. A poll does not count as activity.
     */
    async resolveSession(token: string | undefined, ctx: RequestContext, poll = false): Promise<SessionView | undefined> {
      const hash = sessionTokenHash(token);
      if (!hash) return undefined;
      const at = now();
      const touched = await db
        .updateTable('sessions')
        .from('users')
        .set({
          last_seen_at: (eb) =>
            poll ? eb.ref('sessions.last_seen_at') : eb.case().when('sessions.state', '=', 'active').then(at).else(eb.ref('sessions.last_seen_at')).end(),
        })
        .whereRef('users.id', '=', 'sessions.user_id')
        .where('sessions.token_hash', '=', hash)
        .where('sessions.ended_at', 'is', null)
        .where('users.status', '=', 'active')
        .where('sessions.expires_at', '>', at)
        .where((w) => w.or([w('sessions.state', '<>', 'active'), w('sessions.last_seen_at', '>', new Date(at.getTime() - IDLE_MS))]))
        .returning([
          'sessions.id',
          'sessions.state',
          'sessions.last_seen_at',
          'sessions.expires_at',
          'users.id as user_id',
          'users.email',
          'users.display_name',
          'users.locale',
          'users.status',
        ])
        .executeTakeFirst();
      if (touched) {
        const active = touched.state === 'active';
        return {
          id: touched.id,
          state: touched.state as SessionState,
          user: userView({ ...touched, id: touched.user_id }),
          expiresAt: touched.expires_at,
          idleExpiresAt: active ? new Date(touched.last_seen_at.getTime() + IDLE_MS) : touched.expires_at,
        };
      }
      // Not usable: end it if it is still open, and record why an active one ended.
      const session = await openSession(db, hash);
      if (!session) return undefined;
      const active = session.state === 'active';
      const end = session.status !== 'active' ? 'revoked' : at >= session.expires_at ? 'expired' : 'idle';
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
     * factor (counted by the guards), then the new password. Every Mezq session is revoked before
     * the password changes; Auth itself signs the user's other Supabase sessions out with the
     * change, and the recovery session is closed best effort. The token is spent even when a later
     * step fails.
     */
    async confirmRecovery(tokenHash: string, password: string, code: string | undefined, ctx: RequestContext) {
      const started = performance.now();
      type Outcome =
        | { ok: true }
        | { ok: false; error: 'invalid_recovery' | 'weak_password' | 'same_password' }
        | { ok: false; error: 'too_many_attempts'; retryAfter: number };
      if (!passwordAllowed(password)) return { ok: false, error: 'weak_password' } as Outcome;
      const opened = await auth.verifyRecovery(tokenHash, ctx.ip);
      if (!opened) return padded<Outcome>(started, { ok: false, error: 'invalid_recovery' });
      const close = () => bestEffort('auth_sign_out_failed', ctx, opened.userId, () => opened.signOut('local'));
      const invalid = { ok: false, error: 'invalid_recovery' } as const;
      const user = await findUser(db, { id: opened.userId });
      if (user?.status !== 'active') {
        await close();
        return padded<Outcome>(started, invalid);
      }
      if (opened.totpFactorId) {
        const admitted = await reserveAttempt(db, user.email, ctx.ip, now());
        if (!admitted.ok) {
          await close();
          return padded<Outcome>(started, admitted.error === 'too_many_attempts' ? admitted : invalid);
        }
        const r = admitted.reservation;
        let upgraded: boolean;
        try {
          upgraded = code !== undefined && (await spendCode(user.id, code)) && (await opened.upgrade(opened.totpFactorId, code));
        } catch (error) {
          await release(r);
          await close();
          throw error;
        }
        if (!upgraded) {
          await fail(user, user.email, r, ctx, actions.loginFailed, 'recovery_totp');
          await close();
          return padded<Outcome>(started, invalid);
        }
      }
      let changed: Awaited<ReturnType<AuthSession['setPassword']>>;
      try {
        await revokeSessions(user, true);
        changed = await opened.setPassword(password);
      } finally {
        await close();
      }
      if (changed !== 'ok') return padded<Outcome>(started, { ok: false, error: changed });
      await db.transaction().execute((trx) => audit(trx, ctx, { actor: actorOf(user), action: actions.passwordReset, object: { type: 'user', id: user.id } }));
      return { ok: true } as Outcome;
    },

    /**
     * Changes the password of a signed-in user: current password and TOTP (counted by the guards),
     * then the new password. Every Mezq session of the user, this one included, is revoked before
     * the password changes.
     */
    async changePassword(userId: string, currentPassword: string, newPassword: string, code: string, ctx: RequestContext) {
      const started = performance.now();
      type Outcome = { ok: true } | Refusal | { ok: false; error: 'weak_password' | 'same_password' };
      if (!passwordAllowed(newPassword)) return { ok: false, error: 'weak_password' } as Outcome;
      const user = await findUser(db, { id: userId });
      if (!user) return padded<Outcome>(started, INVALID);
      const checked = await reauthenticate(user, currentPassword, code, ctx);
      if (!checked.ok) return padded<Outcome>(started, checked);
      const close = () => bestEffort('auth_sign_out_failed', ctx, user.id, () => checked.session.signOut('local'));
      let changed: Awaited<ReturnType<AuthSession['setPassword']>>;
      try {
        await revokeSessions(user, false);
        changed = await checked.session.setPassword(newPassword);
      } finally {
        await close();
      }
      if (changed !== 'ok') return padded<Outcome>(started, { ok: false, error: changed });
      await db.transaction().execute((trx) => audit(trx, ctx, { actor: actorOf(user), action: actions.passwordChanged, object: { type: 'user', id: user.id } }));
      return { ok: true } as Outcome;
    },

    /**
     * Re-authentication for an electronic signature (E5, decision 0008): password and TOTP on a
     * Supabase session that is closed before returning. Failures count towards the lock like a login.
     */
    async verifyCredentials(userId: string, password: string, code: string, ctx: RequestContext): Promise<{ ok: true } | Refusal> {
      const started = performance.now();
      const user = await findUser(db, { id: userId });
      if (!user) return padded(started, INVALID);
      const checked = await reauthenticate(user, password, code, ctx);
      if (!checked.ok) return padded(started, checked);
      await bestEffort('auth_sign_out_failed', ctx, user.id, () => checked.session.signOut('local'));
      return { ok: true };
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
     * Unlocks a locked account, with a mandatory reason (contracts' reasonText). `actor` is the
     * operator or an organization administrator; the caller has authorized them. The Auth ban is
     * lifted after the commit, at once and by a job.
     */
    async unlockAccount(actor: AuditActor, userId: string, reason: string, ctx: RequestContext): Promise<'unlocked' | 'not_locked' | 'not_found' | 'invalid_reason'> {
      const valid = reasonText.safeParse(reason);
      if (!valid.success) return 'invalid_reason';
      const user = await findUser(db, { id: userId });
      if (!user) return 'not_found';
      const outcome = await db.transaction().execute(async (trx) => {
        await lockAccount(trx, user.email);
        const current = await trx.selectFrom('users').select('status').where('id', '=', user.id).forUpdate().executeTakeFirstOrThrow();
        if (current.status !== 'locked') return 'not_locked' as const;
        const at = now();
        await trx.updateTable('users').set({ status: 'active', updated_at: at }).where('id', '=', user.id).execute();
        await resetAccount(trx, user.email);
        await scheduleBanSync(trx, user.id, at);
        await audit(trx, ctx, { actor, action: actions.accountUnlocked, object: { type: 'user', id: user.id }, reason: valid.data });
        return 'unlocked' as const;
      });
      if (outcome === 'unlocked') await bestEffort('unban_failed', ctx, user.id, () => syncBan(user.id));
      return outcome;
    },

    /**
     * Removes the user's TOTP factors after a lost device, with a mandatory reason: every Mezq
     * session is revoked first, then Auth removes the factors, then the reset is recorded. The next
     * login asks to enroll again. The operator runs it at an administrator's request.
     */
    async resetMfa(actor: AuditActor, userId: string, reason: string, ctx: RequestContext): Promise<'reset' | 'not_found' | 'invalid_reason' | 'busy'> {
      const valid = reasonText.safeParse(reason);
      if (!valid.success) return 'invalid_reason';
      const user = await findUser(db, { id: userId });
      if (!user) return 'not_found';
      const lease = await takeMfaLease(user.id);
      if (!lease) return 'busy';
      try {
        await revokeSessions(user, false);
        const factors = await auth.deleteFactors(user.id);
        await db.transaction().execute((trx) =>
          audit(trx, ctx, { actor, action: actions.mfaReset, object: { type: 'user', id: user.id }, newValues: { factors }, reason: valid.data }),
        );
        return 'reset';
      } finally {
        await releaseMfaLease(user.id, lease, ctx);
      }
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
        async [SYNC_BAN_JOB](job) {
          if (job.subjectId) await syncBan(job.subjectId).catch(unavailable);
        },
      };
    },
  };
}