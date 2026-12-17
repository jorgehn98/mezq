import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { reasonText } from '@mezq/contracts/auth';
import { sql, type Kysely, type Transaction } from 'kysely';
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
import { clearRefusals, countRefusal, INVALID, LOCK_AFTER, throttleWait, type Refusal } from './guards.ts';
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
/** supabase/config.jsonc mfa.max_enrolled_factors: the most factors an enrollment or a reset may delete. */
const MAX_FACTORS = 10;
/** Added to the worst case of an operation's calls to Auth (database work, scheduling). */
const LEASE_MARGIN_MS = 5_000;
/** With the worker's backoff (capped at 15 minutes) this keeps retrying a ban for about half a day. */
const SYNC_BAN_ATTEMPTS = 60;

export const RECOVERY_MAIL_JOB = 'identity.recovery_mail';
export const LOCKED_MAIL_JOB = 'identity.locked_mail';
/** Applies the current Mezq status of a user to its Auth ban (IDN-D5). */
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

/** The account lease an operation holds (IDN-D12), with the credential generation it started from. */
interface Lease {
  token: string;
  user: UserRow;
  generation: number;
}

/** The leased account row as the settling transaction sees it, locked until that transaction ends. */
type LeasedRow = UserRow & { failed_attempts: number; credential_generation: number };

/** Supabase Auth stores emails trimmed and in lowercase; Mezq compares them the same way (IDN-D2). */
const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Mezq's password policy (IDN-D6): 12 characters at least, 72 bytes at most (bcrypt). Auth checks it too. */
const passwordAllowed = (password: string) => [...password].length >= 12 && Buffer.byteLength(password, 'utf8') <= 72;

const USER_COLUMNS = ['id', 'email', 'display_name', 'locale', 'status'] as const;
const userView = (u: UserRow): UserView => ({ id: u.id, email: u.email, displayName: u.display_name, locale: u.locale as Locale });
const actorOf = (u: UserRow | undefined): AuditActor =>
  u ? { userId: u.id, name: u.display_name, email: u.email, role: 'user' } : ANONYMOUS;

/** Logs an identity incident with identifiers only: never an email, a token or an answer from Auth. */
function warn(event: string, ctx: RequestContext, userId: string | null, error?: unknown): void {
  const code = error instanceof IdentityError ? error.code : error === undefined ? null : 'unexpected';
  console.warn(`identity ${event} request=${ctx.requestId ?? '-'} user=${userId ?? '-'}${code ? ` code=${code}` : ''}`);
}

const busy = () => new IdentityError('state_conflict', 'another operation holds the account');

export type Identity = ReturnType<typeof createIdentity>;

/*
 * How every command that checks a secret or changes credentials or MFA runs (IDN-D12, IDN-D13):
 * validate what its local writes will need; take the account lease (one statement, no row lock);
 * call Auth; then settle in one transaction that applies the outcome only while the lease token
 * and the credential generation are still the ones it started with. Effects that must stand
 * (revoking sessions) are settled before Auth is asked to change anything, and closing a Supabase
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
      .select(USER_COLUMNS)
      .where('id' in where ? 'id' : 'email', '=', 'id' in where ? where.id : where.email)
      .executeTakeFirst();

  /** Answers a refused login step: counts it on the throttle, waits the floor. */
  async function refused(started: number, email: string, ctx: RequestContext): Promise<Refusal> {
    await countRefusal(db, email, ctx.ip, now());
    return padded(started, INVALID);
  }

  /** The throttle's answer when the email or the network must still wait, uncounted. */
  async function throttled(started: number, email: string, ctx: RequestContext): Promise<Refusal | undefined> {
    const wait = await throttleWait(db, email, ctx.ip, now());
    return wait > 0 ? padded<Refusal>(started, { ok: false, error: 'too_many_attempts', retryAfter: wait }) : undefined;
  }

  /**
   * Takes the account lease for an operation that makes up to `calls` calls to Auth, if no other
   * operation holds an unexpired one, and runs `operation` with it. Returns `busy` otherwise. The
   * lease lasts for the worst case of those calls (each bounded by the gateway's timeout) and is
   * released at the end; an abandoned one just expires. Times come from the database clock.
   */
  async function leased<T>(userId: string, calls: number, operation: (lease: Lease) => Promise<T>): Promise<T | 'busy'> {
    const token = randomUUID();
    const ttlMs = calls * auth.timeoutMs + LEASE_MARGIN_MS;
    const taken = await db
      .updateTable('users')
      .set({ lease_token: token, lease_until: sql<Date>`clock_timestamp() + ${ttlMs}::int * interval '1 millisecond'` })
      .where('id', '=', userId)
      .where((w) => w.or([w('lease_until', 'is', null), w('lease_until', '<', sql<Date>`clock_timestamp()`)]))
      .returning([...USER_COLUMNS, 'credential_generation'])
      .executeTakeFirst();
    if (!taken) return 'busy';
    try {
      return await operation({ token, user: taken, generation: taken.credential_generation });
    } finally {
      await db.updateTable('users').set({ lease_token: null, lease_until: null }).where('id', '=', userId).where('lease_token', '=', token).execute();
    }
  }

  /**
   * Applies an operation's outcome in one transaction, fenced: only while the account still carries
   * this lease's token and the credential generation it started from. Otherwise nothing is applied
   * and `fenced` is returned. Every transaction that changes one account locks its user row first,
   * then sessions, then the audit head, so they cannot deadlock.
   */
  function settle<T>(lease: Lease, apply: (trx: Trx, user: LeasedRow) => Promise<T>, fenced: T): Promise<T> {
    return db.transaction().execute(async (trx) => {
      const user = await trx
        .selectFrom('users')
        .select([...USER_COLUMNS, 'failed_attempts', 'credential_generation'])
        .where('id', '=', lease.user.id)
        .where('lease_token', '=', lease.token)
        .forUpdate()
        .executeTakeFirst();
      if (!user || user.credential_generation !== lease.generation) return fenced;
      return apply(trx, user);
    });
  }

  /** Revokes every session of the user and starts a new credential generation, in `trx`. */
  async function revokeAll(trx: Trx, userId: string, at: Date): Promise<void> {
    await trx
      .updateTable('users')
      .set((eb) => ({ credential_generation: eb('credential_generation', '+', 1), updated_at: at }))
      .where('id', '=', userId)
      .execute();
    await trx
      .updateTable('sessions')
      .set({ ended_at: at, end_reason: 'revoked', pending_auth: null })
      .where('user_id', '=', userId)
      .where('ended_at', 'is', null)
      .execute();
  }

  /** Applies the current Mezq status to the Auth ban: banned unless active. Idempotent, so order does not matter. */
  async function syncBan(userId: string): Promise<void> {
    const user = await findUser(db, { id: userId });
    if (user) await auth.setBanned(user.id, user.status !== 'active');
  }

  /** Queues syncBan. `key` dedupes: a state change gets its own, a reconciliation one per user and minute. */
  const scheduleBanSync = (trx: Trx | Kysely<IdentityDB>, userId: string, key: string) =>
    enqueue(trx as Trx, { kind: SYNC_BAN_JOB, idempotencyKey: `${SYNC_BAN_JOB}:${userId}:${key}`, subjectId: userId, maxAttempts: SYNC_BAN_ATTEMPTS });

  /**
   * Settles a wrong secret that Auth confirmed: the fifth in a row locks the account (status,
   * a new credential generation that revokes every session, mail and ban jobs), once, because only
   * the lease holder can settle. The ban is also tried at once. Not applied when fenced.
   */
  async function confirmWrongSecret(lease: Lease, ctx: RequestContext, failed: typeof actions.loginFailed, stage: string): Promise<void> {
    const locked = await settle(
      lease,
      async (trx, user) => {
        const at = now();
        const failures = user.failed_attempts + 1;
        const locking = failures >= LOCK_AFTER && user.status === 'active';
        await trx
          .updateTable('users')
          .set({ failed_attempts: failures, ...(locking ? { status: 'locked', updated_at: at } : {}) })
          .where('id', '=', user.id)
          .execute();
        if (locking) {
          await revokeAll(trx, user.id, at);
          await enqueue(trx, { kind: LOCKED_MAIL_JOB, idempotencyKey: `${LOCKED_MAIL_JOB}:${user.id}:${at.getTime()}`, subjectId: user.id });
          await scheduleBanSync(trx, user.id, String(at.getTime()));
        }
        await audit(trx, ctx, { actor: actorOf(user), action: failed, object: { type: 'user', id: user.id }, newValues: { stage } });
        if (locking) await audit(trx, ctx, { actor: SYSTEM, action: actions.accountLocked, object: { type: 'user', id: user.id }, newValues: { failures } });
        return locking;
      },
      false,
    );
    if (locked) await bestEffort('ban_failed', ctx, lease.user.id, () => syncBan(lease.user.id));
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
   * Password and TOTP of a signed-in user under `lease` (E5 re-authentication, password change):
   * 4 calls to Auth. Returns the open aal2 Supabase session, which the caller closes, or `refused`.
   */
  async function checkSecrets(lease: Lease, password: string, code: string, ctx: RequestContext): Promise<AuthSession | 'refused'> {
    const { user } = lease;
    const opened = user.status === 'active' ? await auth.signInWithPassword(user.email, password, ctx.ip) : null;
    if (opened === 'banned') {
      await scheduleBanSync(db, user.id, String(Math.floor(now().getTime() / 60_000)));
      throw new IdentityError('auth_unavailable', 'auth ban out of sync with the account');
    }
    if (!opened || opened.userId !== user.id) {
      if (opened) await bestEffort('auth_sign_out_failed', ctx, user.id, () => opened.signOut('local'));
      await confirmWrongSecret(lease, ctx, actions.reauthFailed, 'password');
      return 'refused';
    }
    const factor = opened.totpFactorId;
    const upgraded = factor !== null && (await spendCode(user.id, code)) && (await opened.upgrade(factor, code));
    if (!upgraded) {
      await bestEffort('auth_sign_out_failed', ctx, user.id, () => opened.signOut('local'));
      await confirmWrongSecret(lease, ctx, actions.reauthFailed, 'totp');
      return 'refused';
    }
    return opened;
  }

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
     * Every other outcome is the same generic refusal, counted by the throttle and padded to the
     * floor: a wrong password, an unknown, locked or busy account, and any trouble with Auth (an
     * outage, a rate limit, an unexpected ban or answer), which also leaves the lock count alone.
     */
    async login(rawEmail: string, password: string, ctx: RequestContext): Promise<StepResult> {
      const started = performance.now();
      const email = normalizeEmail(rawEmail);
      const wait = await throttled(started, email, ctx);
      if (wait) return wait;
      const user = await findUser(db, { email });
      if (user?.status !== 'active') {
        await db.transaction().execute((trx) =>
          audit(trx, ctx, {
            actor: actorOf(user),
            action: actions.loginFailed,
            object: { type: 'user', id: user?.id ?? null },
            newValues: user ? { stage: 'password' } : { stage: 'password', email_hash: sha256Hex(email) },
          }),
        );
        return refused(started, email, ctx);
      }
      const outcome = await leased(user.id, 1, async (lease) => {
        let opened: AuthSession | null | 'banned';
        try {
          opened = await auth.signInWithPassword(email, password, ctx.ip);
        } catch (error) {
          warn('login_auth_failed', ctx, user.id, error);
          return undefined;
        }
        if (opened === 'banned') {
          // Mezq says active, Auth says banned: bring the ban in line (token.go answers the ban before the password).
          warn('auth_ban_out_of_sync', ctx, user.id);
          await scheduleBanSync(db, user.id, String(Math.floor(now().getTime() / 60_000)));
          return undefined;
        }
        if (!opened) {
          await confirmWrongSecret(lease, ctx, actions.loginFailed, 'password');
          return undefined;
        }
        const session = opened;
        const state = session.totpFactorId ? ('mfa_verify' as const) : ('mfa_enroll' as const);
        const created =
          session.userId === user.id
            ? await settle(
                lease,
                (trx) => createSession(trx, user.id, state, now(), ctx, { factorId: session.totpFactorId, accessToken: session.accessToken }),
                undefined,
              )
            : undefined;
        if (!created) {
          warn(session.userId === user.id ? 'login_fenced' : 'login_state_conflict', ctx, user.id);
          await bestEffort('auth_sign_out_failed', ctx, user.id, () => session.signOut('local'));
          return undefined;
        }
        return { ok: true as const, token: created.token, state };
      });
      return outcome && outcome !== 'busy' ? outcome : refused(started, email, ctx);
    },

    /** Starts the TOTP enrollment of an `mfa_enroll` session; undefined when the session cannot enroll. 409 while the account is busy. */
    async enrollTotp(token: string, ctx: RequestContext) {
      const session = await pendingSession(token);
      if (session?.state !== 'mfa_enroll') return undefined;
      const outcome = await leased(session.user_id, MAX_FACTORS + 2, async (lease) => {
        const enrollment = await auth.enrollTotp(session.user_id, unseal(token, session.pending_auth), ctx.ip);
        const stored = await settle(
          lease,
          async (trx) =>
            (await trx
              .updateTable('sessions')
              .set({ factor_id: enrollment.factorId })
              .where('id', '=', session.id)
              .where('ended_at', 'is', null)
              .returning('id')
              .executeTakeFirst()) !== undefined,
          false,
        );
        return stored ? { qrCode: enrollment.qrCode, secret: enrollment.secret, uri: enrollment.uri } : undefined;
      });
      if (outcome === 'busy') throw busy();
      return outcome;
    },

    /**
     * Step 2: the TOTP code of a pending session (the first code of an enrollment, or the code of
     * an enrolled factor). On success the pending session ends and a new `active` one, with a new
     * token, replaces it. Undefined when there is no usable pending session; 409 while the account is busy.
     */
    async verifyTotp(token: string, code: string, ctx: RequestContext): Promise<StepResult | undefined> {
      const started = performance.now();
      const session = await pendingSession(token);
      if (!session?.factor_id) return undefined;
      const factorId = session.factor_id;
      const user = userOf(session);
      const wait = await throttled(started, user.email, ctx);
      if (wait) return wait;
      const supabase = auth.resume(user.id, unseal(token, session.pending_auth), factorId, ctx.ip);
      const outcome = await leased(user.id, 3, async (lease) => {
        const upgraded = (await spendCode(user.id, code)) && (await supabase.upgrade(factorId, code));
        if (!upgraded) {
          await confirmWrongSecret(lease, ctx, actions.loginFailed, 'totp');
          return 'refused' as const;
        }
        return settle(
          lease,
          async (trx, current) => {
            const open = await trx.selectFrom('sessions').select('id').where('id', '=', session.id).where('ended_at', 'is', null).forUpdate().executeTakeFirst();
            if (!open || current.status !== 'active') return undefined;
            const at = now();
            await trx.updateTable('users').set({ failed_attempts: 0 }).where('id', '=', user.id).execute();
            await clearRefusals(trx, user.email);
            await trx.updateTable('sessions').set({ ended_at: at, end_reason: 'rotated', pending_auth: null }).where('id', '=', session.id).execute();
            const created = await createSession(trx, user.id, 'active', at, ctx);
            const actor = actorOf(user);
            if (session.state === 'mfa_enroll') {
              await audit(trx, ctx, { actor, action: actions.mfaEnrolled, object: { type: 'user', id: user.id }, sessionRef: created.id });
            }
            await audit(trx, ctx, { actor, action: actions.loginSucceeded, object: { type: 'session', id: created.id }, sessionRef: created.id });
            return created;
          },
          undefined,
        );
      });
      if (outcome === 'busy') throw busy();
      if (outcome !== 'refused') await bestEffort('auth_sign_out_failed', ctx, user.id, () => supabase.signOut('local'));
      if (outcome === 'refused') return refused(started, user.email, ctx);
      return outcome && { ok: true, token: outcome.token, state: 'active' };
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
     * factor (a wrong one counts towards the lock), then the new password. Every Mezq session is
     * revoked before the password changes; Auth itself signs the user's other Supabase sessions out
     * with the change, and the recovery session is closed best effort. The token is spent even when
     * a later step fails; 409 while the account is busy.
     */
    async confirmRecovery(tokenHash: string, password: string, code: string | undefined, ctx: RequestContext) {
      const started = performance.now();
      type Outcome = { ok: true } | { ok: false; error: 'invalid_recovery' | 'weak_password' | 'same_password' };
      if (!passwordAllowed(password)) return { ok: false, error: 'weak_password' } as Outcome;
      const opened = await auth.verifyRecovery(tokenHash, ctx.ip);
      if (!opened) return padded<Outcome>(started, { ok: false, error: 'invalid_recovery' });
      const invalid = { ok: false, error: 'invalid_recovery' } as const;
      try {
        const user = await findUser(db, { id: opened.userId });
        if (user?.status !== 'active') return await padded<Outcome>(started, invalid);
        const outcome = await leased(user.id, 4, async (lease): Promise<Outcome> => {
          const factor = opened.totpFactorId;
          if (factor && !(code !== undefined && (await spendCode(user.id, code)) && (await opened.upgrade(factor, code)))) {
            await confirmWrongSecret(lease, ctx, actions.loginFailed, 'recovery_totp');
            return invalid;
          }
          const revoked = await settle(
            lease,
            async (trx) => {
              await trx.updateTable('users').set({ failed_attempts: 0 }).where('id', '=', user.id).execute();
              await revokeAll(trx, user.id, now());
              return true;
            },
            false,
          );
          if (!revoked) return invalid;
          const changed = await opened.setPassword(password);
          if (changed !== 'ok') return { ok: false, error: changed };
          await db.transaction().execute((trx) => audit(trx, ctx, { actor: actorOf(user), action: actions.passwordReset, object: { type: 'user', id: user.id } }));
          return { ok: true };
        });
        if (outcome === 'busy') throw busy();
        return await padded(started, outcome);
      } finally {
        await bestEffort('auth_sign_out_failed', ctx, opened.userId, () => opened.signOut('local'));
      }
    },

    /**
     * Changes the password of a signed-in user: current password and TOTP (a wrong one counts towards
     * the lock), then the new password. Every Mezq session, this one included, is revoked before the
     * password changes. 409 while the account is busy.
     */
    async changePassword(userId: string, currentPassword: string, newPassword: string, code: string, ctx: RequestContext) {
      const started = performance.now();
      type Outcome = { ok: true } | Refusal | { ok: false; error: 'weak_password' | 'same_password' };
      if (!passwordAllowed(newPassword)) return { ok: false, error: 'weak_password' } as Outcome;
      const user = await findUser(db, { id: userId });
      if (!user) return padded<Outcome>(started, INVALID);
      const wait = await throttled(started, user.email, ctx);
      if (wait) return wait as Outcome;
      const outcome = await leased(user.id, 5, async (lease): Promise<Outcome> => {
        const checked = await checkSecrets(lease, currentPassword, code, ctx);
        if (checked === 'refused') return INVALID;
        try {
          const revoked = await settle(
            lease,
            async (trx) => {
              await trx.updateTable('users').set({ failed_attempts: 0 }).where('id', '=', user.id).execute();
              await revokeAll(trx, user.id, now());
              return true;
            },
            false,
          );
          if (!revoked) return INVALID;
          const changed = await checked.setPassword(newPassword);
          if (changed !== 'ok') return { ok: false, error: changed };
        } finally {
          await bestEffort('auth_sign_out_failed', ctx, user.id, () => checked.signOut('local'));
        }
        await db.transaction().execute((trx) => audit(trx, ctx, { actor: actorOf(user), action: actions.passwordChanged, object: { type: 'user', id: user.id } }));
        return { ok: true };
      });
      if (outcome === 'busy') throw busy();
      if (!outcome.ok && outcome.error === 'invalid_credentials') return refused(started, user.email, ctx);
      return outcome;
    },

    /**
     * Re-authentication for an electronic signature (E5, decision 0008): password and TOTP on a
     * Supabase session that is closed before returning. Failures count towards the lock like a
     * login; 409 while the account is busy.
     */
    async verifyCredentials(userId: string, password: string, code: string, ctx: RequestContext): Promise<{ ok: true } | Refusal> {
      const started = performance.now();
      const user = await findUser(db, { id: userId });
      if (!user) return padded(started, INVALID);
      const wait = await throttled(started, user.email, ctx);
      if (wait) return wait;
      const outcome = await leased(user.id, 4, async (lease) => {
        const checked = await checkSecrets(lease, password, code, ctx);
        if (checked === 'refused') return false;
        await bestEffort('auth_sign_out_failed', ctx, user.id, () => checked.signOut('local'));
        return settle(
          lease,
          async (trx) => {
            await trx.updateTable('users').set({ failed_attempts: 0 }).where('id', '=', user.id).execute();
            return true;
          },
          false,
        );
      });
      if (outcome === 'busy') throw busy();
      return outcome ? { ok: true } : refused(started, user.email, ctx);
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
          await clearRefusals(trx, email);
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
      const outcome = await db.transaction().execute(async (trx) => {
        const user = await trx.selectFrom('users').select(['id', 'email', 'status']).where('id', '=', userId).forUpdate().executeTakeFirst();
        if (!user) return 'not_found' as const;
        if (user.status !== 'locked') return 'not_locked' as const;
        const at = now();
        await trx.updateTable('users').set({ status: 'active', failed_attempts: 0, updated_at: at }).where('id', '=', user.id).execute();
        await clearRefusals(trx, user.email);
        await scheduleBanSync(trx, user.id, String(at.getTime()));
        await audit(trx, ctx, { actor, action: actions.accountUnlocked, object: { type: 'user', id: user.id }, reason: valid.data });
        return 'unlocked' as const;
      });
      if (outcome === 'unlocked') await bestEffort('unban_failed', ctx, userId, () => syncBan(userId));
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
      return leased(user.id, MAX_FACTORS + 1, async (lease) => {
        if (!(await settle(lease, async (trx) => (await revokeAll(trx, user.id, now()), true), false))) return 'busy';
        const factors = await auth.deleteFactors(user.id);
        await db.transaction().execute((trx) =>
          audit(trx, ctx, { actor, action: actions.mfaReset, object: { type: 'user', id: user.id }, newValues: { factors }, reason: valid.data }),
        );
        return 'reset' as const;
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
        async [SYNC_BAN_JOB](job) {
          if (job.subjectId) await syncBan(job.subjectId).catch(unavailable);
        },
      };
    },
  };
}