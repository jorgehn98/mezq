import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { reasonText } from '@mezq/contracts/auth';
import { sql, type Kysely, type Transaction } from 'kysely';
import type pg from 'pg';
import { now } from '../../kernel/clock.ts';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import { schemaDb } from '../../kernel/db.ts';
import { errorCode } from '../../kernel/error-code.ts';
import { sha256Hex } from '../../kernel/hash.ts';
import { enqueue, HOUR_OF_ATTEMPTS } from '../../kernel/jobs/queue.ts';
import { JobError, type JobHandler } from '../../kernel/jobs/worker.ts';
import { sendFromJob, type Mailer } from '../../kernel/mail/mailer.ts';
import { withUser } from '../../kernel/tenant.ts';
import { record, type AuditActor, type AuditEvent } from '../audit/index.ts';
import { actions } from './actions.ts';
import { authGateway, type AuthConfig, type AuthSession } from './auth-client.ts';
import { IdentityError } from './errors.ts';
import { clearRefusals, countRefusal, INVALID, LOCK_AFTER, throttleWait, type Refusal } from './guards.ts';
import { enrollMail, lockedMail, recoveryMail, type Locale } from './mail.ts';
import { newSessionToken, seal, sessionTokenHash, unseal } from './tokens.ts';

/** Inactivity and absolute limits of an active session, and the life of a pending one (decision 0013). */
export const IDLE_MS = 15 * 60_000;
export const ABSOLUTE_MS = 12 * 60 * 60_000;
export const PENDING_MS = 10 * 60_000;
/** Supabase accepts a TOTP code for up to 90 s (the current step and its neighbours): spent codes are refused for longer (IDN-D7). */
const TOTP_REUSE_MS = 2 * 60_000;
/** At most one recovery mail per user in each window (IDN-D8), and one enrollment link (IDN-D14). */
const RECOVERY_WINDOW_MS = 5 * 60_000;
/** How long an enrollment link works (IDN-D14). */
const ENROLL_LINK_MS = 60 * 60_000;
/** How long after a link was mailed the user may ask for a new one, which voids it (IDN-D14). */
const ENROLL_RENEW_MS = 10 * 60_000;
/** supabase/config.jsonc mfa.max_enrolled_factors: the most factors an enrollment or a reset may delete. */
const MAX_FACTORS = 10;
/** Added to the worst case of an operation's calls to Auth (database work, scheduling). */
const LEASE_MARGIN_MS = 5_000;
/**
 * Calls to Auth each step makes while it holds the account lease, for its TTL (IDN-D12). `upgrade`
 * is the TOTP challenge, asked twice when the first fails unexpectedly (IDN-D18), its verification
 * and the token check of getClaims, which may fetch the JWKS and, when that yields no key, call
 * getUser too (auth-js fetchJwk); `enroll` lists, deletes
 * up to MAX_FACTORS leftovers and enrolls. The sessions involved are fresh, so auth-js never
 * refreshes one on the way.
 */
const CALLS = { signIn: 1, upgrade: 5, setPassword: 1, setBanned: 1, enroll: MAX_FACTORS + 2, deleteFactors: MAX_FACTORS + 1 } as const;
/** With the worker's backoff (capped at 15 minutes) this keeps retrying a ban for about half a day. */
const SYNC_BAN_ATTEMPTS = 60;

export const RECOVERY_MAIL_JOB = 'identity.recovery_mail';
export const LOCKED_MAIL_JOB = 'identity.locked_mail';
/** Applies the current Mezq status of a user to its Auth ban (IDN-D5). */
export const SYNC_BAN_JOB = 'identity.sync_ban';
/** Mails the single-use link that proves the mailbox before a TOTP enrollment (IDN-D14). */
export const ENROLL_MAIL_JOB = 'identity.enroll_mail';
/**
 * Queued with every access event about a user (subject_id is the user): the notice upper cores
 * handle to react to access events, such as copying them to organization streams (IDN-D11).
 * Identity registers no handler for it; the composition does.
 */
export const ACCESS_EVENT_JOB = 'identity.access_event';
/** Records on the platform stream the access events an actor's transaction left pending (IDN-D10). */
export const PENDING_EVENTS_JOB = 'identity.pending_events';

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
  /** Whether the session proved the account's mailbox, which a TOTP enrollment needs first (IDN-D14). */
  mailboxProven: boolean;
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
type LeasedRow = UserRow & { failed_attempts: number; credential_generation: number; enroll_token_until: Date | null };

/** Supabase Auth stores emails trimmed and in lowercase; Mezq compares them the same way (IDN-D2). */
const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Mezq's password policy (IDN-D6): 12 characters at least, 72 bytes at most (bcrypt). Auth checks it too. */
const passwordAllowed = (password: string) => [...password].length >= 12 && Buffer.byteLength(password, 'utf8') <= 72;

const USER_COLUMNS = ['id', 'email', 'display_name', 'locale', 'status'] as const;
const userView = (u: UserRow): UserView => ({ id: u.id, email: u.email, displayName: u.display_name, locale: u.locale as Locale });
const actorOf = (u: UserRow | undefined): AuditActor =>
  u ? { userId: u.id, name: u.display_name, email: u.email, role: 'user' } : ANONYMOUS;

/** Logs an identity incident with identifiers and codes only: never an email, a token or an answer from Auth. */
function warn(event: string, ctx: RequestContext, userId: string | null, error?: unknown): void {
  const code = error === undefined ? null : errorCode(error);
  console.warn(`identity ${event} request=${ctx.requestId ?? '-'} user=${userId ?? '-'}${code ? ` code=${code}` : ''}`);
}

const busy = () => new IdentityError('state_conflict', 'another operation holds the account');

/** Thrown inside a transaction to roll it back on purpose. */
class Rollback extends Error {}

/**
 * The minimum duration of a refused login answer from MEZQ_LOGIN_FLOOR_MS (whole milliseconds,
 * 0 to 10000), or undefined for the default; anything else stops the server at start (IDN-D5).
 */
export function loginFloorFromEnv(env: Record<string, string | undefined> = process.env): number | undefined {
  const raw = env.MEZQ_LOGIN_FLOOR_MS;
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) > 10_000) throw new Error('MEZQ_LOGIN_FLOOR_MS must be whole milliseconds from 0 to 10000');
  return Number(raw);
}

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

  /**
   * Records an access event on the platform stream and, when it is about a known user (the object's
   * account, or else the actor), queues ACCESS_EVENT_JOB for them, before the platform head is locked.
   */
  async function audit(trx: Trx, ctx: RequestContext, event: Omit<AuditEvent, 'organizationId' | 'ip' | 'requestId'>) {
    const subject = event.object.type === 'user' ? event.object.id : event.actor.userId;
    if (subject) await enqueue(trx, { kind: ACCESS_EVENT_JOB, idempotencyKey: `${ACCESS_EVENT_JOB}:${randomUUID()}`, subjectId: subject, maxAttempts: HOUR_OF_ATTEMPTS });
    return record(trx, { organizationId: null, ip: ctx.ip, requestId: ctx.requestId, ...event });
  }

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

  /**
   * Records a refused login step that no settled outcome recorded: a busy account, an Auth incident,
   * a fenced outcome, an inactive or unknown account (IDN-D5). Its own transaction. A database that
   * cannot record it (the platform head is locked for too long) never changes the answer, which stays
   * the refusal, equal for known and unknown accounts and counted by the throttle: the failure is logged.
   */
  const recordRefusal = async (user: UserRow | undefined, email: string, ctx: RequestContext, stage: string, action = actions.loginFailed): Promise<void> => {
    try {
      await db.transaction().execute((trx) =>
        audit(trx, ctx, {
          actor: actorOf(user),
          action,
          object: { type: 'user', id: user?.id ?? null },
          newValues: user ? { stage } : { stage, email_hash: sha256Hex(email) },
        }),
      );
    } catch (error) {
      warn('refusal_not_recorded', ctx, user?.id ?? null, error);
    }
  };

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
  const leaseUntil = (calls: number) => sql<Date>`clock_timestamp() + ${calls * auth.timeoutMs + LEASE_MARGIN_MS}::int * interval '1 millisecond'`;

  async function leased<T>(userId: string, calls: number, operation: (lease: Lease) => Promise<T>): Promise<T | 'busy'> {
    const token = randomUUID();
    const taken = await db
      .updateTable('users')
      .set({ lease_token: token, lease_until: leaseUntil(calls) })
      .where('id', '=', userId)
      .where((w) => w.or([w('lease_until', 'is', null), w('lease_until', '<', sql<Date>`clock_timestamp()`)]))
      .returning([...USER_COLUMNS, 'credential_generation'])
      .executeTakeFirst();
    if (!taken) return 'busy';
    try {
      return await operation({ token, user: taken, generation: taken.credential_generation });
    } finally {
      // Best effort: the operation's outcome stands, and a lease that could not be released expires.
      await db
        .updateTable('users')
        .set({ lease_token: null, lease_until: null })
        .where('id', '=', userId)
        .where('lease_token', '=', token)
        .execute()
        .catch((error: unknown) => console.warn(`identity lease_not_released user=${userId} code=${errorCode(error)}`));
    }
  }

  /**
   * Extends a lease that is still this operation's and unexpired to cover `calls` more calls to
   * Auth, right before an effect Auth cannot undo (setting a password, deleting factors). Otherwise
   * the operation stops there with 409 and nothing remote happens.
   */
  async function renew(lease: Lease, calls: number): Promise<void> {
    const renewed = await db
      .updateTable('users')
      .set({ lease_until: leaseUntil(calls) })
      .where('id', '=', lease.user.id)
      .where('lease_token', '=', lease.token)
      .where('lease_until', '>', sql<Date>`clock_timestamp()`)
      .returning('id')
      .executeTakeFirst();
    if (!renewed) throw busy();
  }

  /**
   * Applies an operation's outcome in one transaction, fenced: only while the account still carries
   * this lease's token, unexpired, and the credential generation it started from. Otherwise nothing is applied
   * and `fenced` is returned. Every transaction that changes one account locks its user row first,
   * then sessions, then the audit head, so they cannot deadlock.
   */
  function settle<T>(lease: Lease, apply: (trx: Trx, user: LeasedRow) => Promise<T>, fenced: T): Promise<T> {
    return db.transaction().execute(async (trx) => {
      const user = await trx
        .selectFrom('users')
        .select([...USER_COLUMNS, 'failed_attempts', 'credential_generation', 'enroll_token_until'])
        .where('id', '=', lease.user.id)
        .where('lease_token', '=', lease.token)
        .where('lease_until', '>', sql<Date>`clock_timestamp()`)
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

  /**
   * Applies the current Mezq status to the Auth ban (banned unless active), under the account lease
   * so no lock or unlock interleaves with it. If the status or the credential generation changed
   * while Auth was called, it queues itself again to apply the new state (IDN-D5).
   */
  async function syncBan(userId: string): Promise<'done' | 'changed' | 'busy'> {
    const outcome = await leased(userId, CALLS.setBanned, async (lease) => {
      await auth.setBanned(userId, lease.user.status !== 'active');
      return settle(lease, (_trx, current) => Promise.resolve(current.status === lease.user.status ? ('done' as const) : ('changed' as const)), 'changed' as const);
    });
    if (outcome === 'changed') await scheduleBanSync(db, userId, String(now().getTime()));
    return outcome;
  }

  /** Queues syncBan. `key` dedupes: a state change gets its own, a reconciliation one per user and minute. */
  const scheduleBanSync = (trx: Trx | Kysely<IdentityDB>, userId: string, key: string) =>
    enqueue(trx as Trx, { kind: SYNC_BAN_JOB, idempotencyKey: `${SYNC_BAN_JOB}:${userId}:${key}`, subjectId: userId, maxAttempts: SYNC_BAN_ATTEMPTS });

  /**
   * Queues the enrollment link mail, at most one per user, credential generation and window: a reset
   * starts a new generation, so its next sign-in gets a link at once (IDN-D14).
   */
  const scheduleEnrollMail = (trx: Trx, userId: string, generation: number, at: Date) =>
    enqueue(trx, {
      kind: ENROLL_MAIL_JOB,
      idempotencyKey: `${ENROLL_MAIL_JOB}:${userId}:${generation}:${Math.floor(at.getTime() / RECOVERY_WINDOW_MS)}`,
      subjectId: userId,
      maxAttempts: HOUR_OF_ATTEMPTS,
    });

  /**
   * Settles a wrong secret that Auth confirmed: the fifth in a row locks the account (status,
   * a new credential generation that revokes every session, mail and ban jobs), once, because only
   * the lease holder can settle. When fenced nothing is applied and the refusal is recorded as such.
   * When the count cannot be written (a lock held for longer than lock_timeout), the failure is logged
   * and the caller still refuses and counts the refusal on the throttle, a table of its own; if that
   * fails too, the answer is an error, never a sign-in.
   */
  async function confirmWrongSecret(lease: Lease, ctx: RequestContext, failed: typeof actions.loginFailed, stage: string): Promise<void> {
    const applied = await countWrongSecret(lease, ctx, failed, stage).catch((error: unknown) => {
      warn('wrong_secret_not_counted', ctx, lease.user.id, error);
      return true;
    });
    if (!applied) await recordRefusal(lease.user, lease.user.email, ctx, 'fenced', failed);
  }

  /** The transaction of confirmWrongSecret; false when fenced. */
  const countWrongSecret = (lease: Lease, ctx: RequestContext, failed: typeof actions.loginFailed, stage: string): Promise<boolean> =>
    settle(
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
          await enqueue(trx, { kind: LOCKED_MAIL_JOB, idempotencyKey: `${LOCKED_MAIL_JOB}:${user.id}:${at.getTime()}`, subjectId: user.id, maxAttempts: HOUR_OF_ATTEMPTS });
          await scheduleBanSync(trx, user.id, String(at.getTime()));
        }
        await audit(trx, ctx, { actor: actorOf(user), action: failed, object: { type: 'user', id: user.id }, newValues: { stage } });
        if (locking) await audit(trx, ctx, { actor: SYSTEM, action: actions.accountLocked, object: { type: 'user', id: user.id }, newValues: { failures } });
        return true;
      },
      false,
    );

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
   * up to CALLS.signIn + CALLS.upgrade calls to Auth. Returns the open aal2 Supabase session, which
   * the caller closes, or `refused`.
   */
  async function checkSecrets(lease: Lease, password: string, code: string, ctx: RequestContext): Promise<AuthSession | 'refused'> {
    const { user } = lease;
    // An Auth incident is a recorded refusal, never a wrong secret.
    const viaAuth = async <T>(call: () => Promise<T>): Promise<T> => {
      try {
        return await call();
      } catch (error) {
        await recordRefusal(user, user.email, ctx, 'unavailable', actions.reauthFailed);
        throw error;
      }
    };
    const opened = user.status === 'active' ? await viaAuth(() => auth.signInWithPassword(user.email, password, ctx.ip)) : null;
    if (opened === 'banned') {
      await recordRefusal(user, user.email, ctx, 'ban_out_of_sync', actions.reauthFailed);
      await scheduleBanSync(db, user.id, String(Math.floor(now().getTime() / 60_000)));
      throw new IdentityError('auth_unavailable', 'auth ban out of sync with the account');
    }
    if (!opened || opened.userId !== user.id) {
      await confirmWrongSecret(lease, ctx, actions.reauthFailed, 'password');
      if (opened) await bestEffort('auth_sign_out_failed', ctx, user.id, () => opened.signOut('local'));
      return 'refused';
    }
    const factor = opened.totpFactorId;
    const upgraded = factor !== null && (await spendCode(user.id, code)) && (await viaAuth(() => opened.upgrade(factor, code)));
    if (!upgraded) {
      await confirmWrongSecret(lease, ctx, actions.reauthFailed, 'totp');
      await bestEffort('auth_sign_out_failed', ctx, user.id, () => opened.signOut('local'));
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
        'sessions.mailbox_proven',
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

  async function createSession(
    trx: Trx,
    userId: string,
    state: SessionState,
    at: Date,
    ctx: RequestContext,
    pending?: { factorId: string | null; accessToken: string; mailboxProven: boolean },
  ) {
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
        mailbox_proven: pending?.mailboxProven ?? false,
        ip: ctx.ip,
        created_at: at,
        last_seen_at: at,
        expires_at: new Date(at.getTime() + (state === 'active' ? ABSOLUTE_MS : PENDING_MS)),
      })
      .execute();
    return { id, token };
  }

  return {
    /**
     * Step 1 of the login: email and password. A known, active account that Auth accepts gets a
     * pending session: `mfa_verify` when it has a TOTP factor, `mfa_enroll` when it must create one.
     * Every other outcome is the same generic refusal, counted by the throttle and padded to the
     * floor: a wrong password, an unknown, locked or busy account, and any trouble with Auth (an
     * outage, a rate limit, an unexpected ban or answer), which also leaves the lock count alone.
     *
     * `mailboxProven` is for the invitation acceptance alone, whose token proved the mailbox: its
     * `mfa_enroll` session may enroll at once. Any other `mfa_enroll` session needs the link that
     * this login mails to the user (IDN-D14).
     */
    async login(rawEmail: string, password: string, ctx: RequestContext, options: { mailboxProven?: boolean } = {}): Promise<StepResult> {
      const started = performance.now();
      const email = normalizeEmail(rawEmail);
      const wait = await throttled(started, email, ctx);
      if (wait) return wait;
      const user = await findUser(db, { email });
      if (user?.status !== 'active') {
        await recordRefusal(user, email, ctx, 'password');
        return refused(started, email, ctx);
      }
      // A string outcome is the stage of a refusal still to record; undefined, one already recorded.
      const outcome = await leased(user.id, CALLS.signIn, async (lease) => {
        // The status read with the lease decides: the account may have been locked since findUser.
        if (lease.user.status !== 'active') return 'password';
        let opened: AuthSession | null | 'banned';
        try {
          opened = await auth.signInWithPassword(email, password, ctx.ip);
        } catch (error) {
          warn('login_auth_failed', ctx, user.id, error);
          return 'unavailable';
        }
        if (opened === 'banned') {
          // Mezq says active, Auth says banned: bring the ban in line (token.go answers the ban before the password).
          await scheduleBanSync(db, user.id, String(Math.floor(now().getTime() / 60_000)));
          return 'ban_out_of_sync';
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
                async (trx, current) => {
                  if (current.status !== 'active') return undefined;
                  const mailboxProven = options.mailboxProven === true;
                  const at = now();
                  // A live link stays the one to open: no new mail replaces it (IDN-D14).
                  const linkLive = current.enroll_token_until !== null && current.enroll_token_until > at;
                  if (state === 'mfa_enroll' && !mailboxProven && !linkLive) await scheduleEnrollMail(trx, user.id, current.credential_generation, at);
                  return createSession(trx, user.id, state, at, ctx, { factorId: session.totpFactorId, accessToken: session.accessToken, mailboxProven });
                },
                undefined,
              )
            : undefined;
        if (!created) {
          await bestEffort('auth_sign_out_failed', ctx, user.id, () => session.signOut('local'));
          return session.userId === user.id ? 'fenced' : 'state_conflict';
        }
        return { ok: true as const, token: created.token, state };
      });
      if (typeof outcome === 'object') return outcome;
      if (outcome !== undefined) await recordRefusal(user, email, ctx, outcome);
      return refused(started, email, ctx);
    },

    /**
     * Starts the TOTP enrollment of an `mfa_enroll` session; undefined when the session cannot enroll,
     * `mailbox_proof_required` until the session proved the mailbox (IDN-D14). 409 while the account is busy.
     */
    async enrollTotp(token: string, ctx: RequestContext) {
      const session = await pendingSession(token);
      if (session?.state !== 'mfa_enroll') return undefined;
      if (!session.mailbox_proven) return 'mailbox_proof_required' as const;
      const outcome = await leased(session.user_id, 0, async (lease) => {
        await renew(lease, CALLS.enroll);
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
     * Proves the mailbox of an `mfa_enroll` session with the single-use link mailed to its user
     * (IDN-D14): the link's token is spent and the session may enroll. False when the session cannot
     * enroll or the token is not this user's live one.
     */
    async proveMailbox(token: string, linkToken: string, ctx: RequestContext): Promise<boolean> {
      const session = await pendingSession(token);
      const linkHash = sessionTokenHash(linkToken);
      if (session?.state !== 'mfa_enroll' || !linkHash) return false;
      return db.transaction().execute(async (trx) => {
        // The user row first, then the session, then the audit head (IDN-D13).
        const spent = await trx
          .updateTable('users')
          .set({ enroll_token_hash: null, enroll_token_until: null, enroll_token_job: null })
          .where('id', '=', session.user_id)
          .where('enroll_token_hash', '=', linkHash)
          .where('enroll_token_until', '>', sql<Date>`clock_timestamp()`)
          .returning('id')
          .executeTakeFirst();
        if (!spent) return false;
        const proven = await trx
          .updateTable('sessions')
          .set({ mailbox_proven: true })
          .where('id', '=', session.id)
          .where('ended_at', 'is', null)
          .returning('id')
          .executeTakeFirst();
        // The session ended meanwhile: keep the link unspent.
        if (!proven) throw new Rollback();
        await audit(trx, ctx, { actor: actorOf(userOf(session)), action: actions.mailboxVerified, object: { type: 'user', id: session.user_id }, sessionRef: session.id });
        return true;
      }).catch((error: unknown) => {
        if (error instanceof Rollback) return false;
        throw error;
      });
    },

    /**
     * Mails a new enrollment link on the user's request (a lost or filtered mail), voiding the live
     * one, when the last link was requested or mailed at least ten minutes ago, mailed or not yet,
     * so requests in a row queue one job; a sign-in never does (IDN-D14).
     * Undefined when the session cannot enroll or needs no link.
     */
    async requestEnrollLink(token: string): Promise<{ ok: true } | { ok: false; retryAfter: number } | undefined> {
      const session = await pendingSession(token);
      if (session?.state !== 'mfa_enroll' || session.mailbox_proven) return undefined;
      return db.transaction().execute(async (trx) => {
        const user = await trx
          .selectFrom('users')
          .select(['enroll_token_until', 'enroll_link_requested_at'])
          .where('id', '=', session.user_id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const at = now();
        // The last link: the one requested (mailed or not yet) or the live one's mailing, whichever is later.
        const last = Math.max(
          user.enroll_link_requested_at?.getTime() ?? 0,
          user.enroll_token_until && user.enroll_token_until > at ? user.enroll_token_until.getTime() - ENROLL_LINK_MS : 0,
        );
        const wait = last + ENROLL_RENEW_MS - at.getTime();
        if (wait > 0) return { ok: false as const, retryAfter: Math.ceil(wait / 1000) };
        await trx
          .updateTable('users')
          .set({ enroll_token_hash: null, enroll_token_until: null, enroll_token_job: null, enroll_link_requested_at: at })
          .where('id', '=', session.user_id)
          .execute();
        await enqueue(trx, { kind: ENROLL_MAIL_JOB, idempotencyKey: `${ENROLL_MAIL_JOB}:${session.user_id}:requested:${randomUUID()}`, subjectId: session.user_id, maxAttempts: HOUR_OF_ATTEMPTS });
        return { ok: true as const };
      });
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
      const outcome = await leased(user.id, CALLS.upgrade, async (lease) => {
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
      if (outcome === 'refused') return refused(started, user.email, ctx);
      if (outcome === 'busy' || outcome === undefined) await recordRefusal(user, user.email, ctx, outcome ?? 'fenced');
      if (outcome === 'busy') throw busy();
      await bestEffort('auth_sign_out_failed', ctx, user.id, () => supabase.signOut('local'));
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
          'sessions.mailbox_proven',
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
          mailboxProven: touched.mailbox_proven,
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

    /**
     * Sets the account's language, which the app and every mail to the user follow (T09). Locks the
     * account row before the platform head (IDN-D13) and records the change with the old and new
     * values; the same language again changes and records nothing.
     */
    async setLocale(userId: string, locale: Locale, sessionId: string, ctx: RequestContext): Promise<'done' | 'unchanged' | 'not_found'> {
      return db.transaction().execute(async (trx) => {
        const user = await trx.selectFrom('users').select(USER_COLUMNS).where('id', '=', userId).forUpdate().executeTakeFirst();
        if (!user) return 'not_found';
        if (user.locale === locale) return 'unchanged';
        await trx.updateTable('users').set({ locale }).where('id', '=', user.id).execute();
        await audit(trx, ctx, {
          actor: actorOf(user),
          action: actions.localeChanged,
          object: { type: 'user', id: user.id },
          oldValues: { locale: user.locale },
          newValues: { locale },
          sessionRef: sessionId,
        });
        return 'done';
      });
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
          const job = await enqueue(trx, { kind: RECOVERY_MAIL_JOB, idempotencyKey: `${RECOVERY_MAIL_JOB}:${user.id}:${window}`, subjectId: user.id, maxAttempts: HOUR_OF_ATTEMPTS });
          if (job.created) await audit(trx, ctx, { actor: actorOf(user), action: actions.recoveryRequested, object: { type: 'user', id: user.id } });
        });
      }
      await padded(started, { ok: false });
    },

    /**
     * Completes a recovery: the single-use token of the mail, the TOTP code when the account has a
     * factor (a wrong one counts towards the lock and on the throttle), then the new password. Every Mezq session is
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
        const outcome = await leased(user.id, CALLS.upgrade, async (lease): Promise<Outcome> => {
          if (lease.user.status !== 'active') return invalid;
          const factor = opened.totpFactorId;
          if (factor && !(code !== undefined && (await spendCode(user.id, code)) && (await opened.upgrade(factor, code)))) {
            await confirmWrongSecret(lease, ctx, actions.loginFailed, 'recovery_totp');
            // On the throttle too, like every other refused secret: a sign-in after it waits its turn.
            await countRefusal(db, user.email, ctx.ip, now());
            return invalid;
          }
          const revoked = await settle(
            lease,
            async (trx, current) => {
              if (current.status !== 'active') return false;
              await trx.updateTable('users').set({ failed_attempts: 0 }).where('id', '=', user.id).execute();
              await revokeAll(trx, user.id, now());
              return true;
            },
            false,
          );
          if (!revoked) return invalid;
          await renew(lease, CALLS.setPassword);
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
      const outcome = await leased(user.id, CALLS.signIn + CALLS.upgrade, async (lease): Promise<Outcome> => {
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
          if (!revoked) {
            await recordRefusal(user, user.email, ctx, 'fenced', actions.reauthFailed);
            return INVALID;
          }
          // Every session is revoked from here on: a password that does not change is recorded too.
          const changeFailed = (stage: string) =>
            db.transaction().execute((trx) => audit(trx, ctx, { actor: actorOf(user), action: actions.passwordChangeFailed, object: { type: 'user', id: user.id }, newValues: { stage } }));
          await renew(lease, CALLS.setPassword).catch(async (error: unknown) => {
            await changeFailed('fenced');
            throw error;
          });
          const changed = await checked.setPassword(newPassword).catch(async (error: unknown) => {
            await changeFailed('unavailable');
            throw error;
          });
          if (changed !== 'ok') {
            await changeFailed(changed);
            return { ok: false, error: changed };
          }
        } finally {
          await bestEffort('auth_sign_out_failed', ctx, user.id, () => checked.signOut('local'));
        }
        await db.transaction().execute((trx) => audit(trx, ctx, { actor: actorOf(user), action: actions.passwordChanged, object: { type: 'user', id: user.id } }));
        return { ok: true };
      });
      if (outcome === 'busy') {
        await recordRefusal(user, user.email, ctx, 'busy', actions.reauthFailed);
        throw busy();
      }
      if (!outcome.ok && outcome.error === 'invalid_credentials') return refused(started, user.email, ctx);
      return outcome;
    },

    /**
     * Re-authentication for an electronic signature (E5, decision 0008): password and TOTP on a
     * Supabase session that is closed before returning. Failures count towards the lock like a
     * login; 409 while the account is busy. On success it gives the credential generation read
     * when the lease was taken, the one its settling checked (IDN-D12): the signature's transaction
     * passes it to signerStillValid, so a lock, a password change, a recovery or an MFA reset that
     * lands between verifying and signing refuses the signature (IDN-D19).
     */
    async verifyCredentials(userId: string, password: string, code: string, ctx: RequestContext): Promise<{ ok: true; credentialGeneration: number } | Refusal> {
      const started = performance.now();
      const user = await findUser(db, { id: userId });
      if (!user) return padded(started, INVALID);
      const wait = await throttled(started, user.email, ctx);
      if (wait) return wait;
      const outcome = await leased(user.id, CALLS.signIn + CALLS.upgrade, async (lease) => {
        const checked = await checkSecrets(lease, password, code, ctx);
        if (checked === 'refused') return false;
        const settled = await settle(
          lease,
          async (trx) => {
            await trx.updateTable('users').set({ failed_attempts: 0 }).where('id', '=', user.id).execute();
            return true;
          },
          false,
        );
        if (!settled) await recordRefusal(user, user.email, ctx, 'fenced', actions.reauthFailed);
        await bestEffort('auth_sign_out_failed', ctx, user.id, () => checked.signOut('local'));
        // Settled only while the generation was still the lease's: the one the signature compares.
        return settled ? lease.generation : false;
      });
      if (outcome === 'busy') {
        await recordRefusal(user, user.email, ctx, 'busy', actions.reauthFailed);
        throw busy();
      }
      return outcome !== false ? { ok: true, credentialGeneration: outcome } : refused(started, user.email, ctx);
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
     * Unlocks a locked account inside the caller's transaction `trx` (IDN-D10): an organization's
     * command commits it with its own event, or nothing. No call to Auth. The account row is locked
     * until that transaction ends, after any row the caller locked first (organization → user,
     * IDN-D13); an account whose lease another operation holds answers `busy` with no effect, and
     * the new credential generation fences out any operation that took the lease before. The status
     * goes back to `active`, counters and the email's throttle are cleared and identity.sync_ban is
     * queued. The platform event waits in identity.pending_events for PENDING_EVENTS_JOB, because
     * the caller's transaction records on another stream (AUD-D2). `actor` must be a user (the
     * operator or an organization administrator) whom the caller authorized; the row is written in
     * that user's scope (`app.user_id`). After the commit, liftBan lifts the Auth ban at once.
     */
    async unlockAccountIn<DB>(
      trx: Transaction<DB>,
      actor: AuditActor & { userId: string },
      userId: string,
      reason: string,
      ctx: RequestContext,
    ): Promise<'unlocked' | 'not_locked' | 'not_found' | 'invalid_reason' | 'busy'> {
      const valid = reasonText.safeParse(reason);
      if (!valid.success) return 'invalid_reason';
      // The caller's transaction seen through this schema: same connection, so it commits with the caller.
      const view = (trx as unknown as Trx).withoutPlugins().withSchema('identity');
      const user = await view
        .selectFrom('users')
        .select([...USER_COLUMNS, sql<boolean>`lease_until is not null and lease_until > clock_timestamp()`.as('leased')])
        .where('id', '=', userId)
        .forUpdate()
        .executeTakeFirst();
      if (!user) return 'not_found';
      if (user.leased) return 'busy';
      if (user.status !== 'locked') return 'not_locked';
      // From here the account's id as Postgres returns it, never the caller's spelling: the event's
      // object_id is compared as text (AUD-D3).
      const at = now();
      await view
        .updateTable('users')
        .set((eb) => ({ status: 'active', failed_attempts: 0, credential_generation: eb('credential_generation', '+', 1), updated_at: at }))
        .where('id', '=', user.id)
        .execute();
      await clearRefusals(view, user.email);
      await scheduleBanSync(view, user.id, String(at.getTime()));
      const pending = randomUUID();
      await view
        .insertInto('pending_events')
        .values({
          id: pending,
          actor_user_id: actor.userId,
          actor_name: actor.name,
          actor_email: actor.email,
          actor_role: actor.role,
          action: actions.accountUnlocked.name,
          object_type: 'user',
          object_id: user.id,
          old_values: JSON.stringify({ status: 'locked' }),
          new_values: JSON.stringify({ status: 'active' }),
          reason: valid.data,
          ip: ctx.ip,
          request_id: ctx.requestId,
          occurred_at: at,
        })
        .execute();
      await enqueue(view, { kind: PENDING_EVENTS_JOB, idempotencyKey: `${PENDING_EVENTS_JOB}:${pending}`, subjectId: actor.userId, maxAttempts: HOUR_OF_ATTEMPTS });
      return 'unlocked';
    },

    /** Lifts the Auth ban of an account just unlocked, best effort and holding no lock; the queued sync_ban covers a failure. */
    async liftBan(userId: string, ctx: RequestContext): Promise<void> {
      await bestEffort('unban_failed', ctx, userId, () => syncBan(userId));
    },

    /**
     * The operator's unlock (IDN-D10): unlockAccountIn in its own transaction, in the operator's
     * scope, then the immediate unban.
     */
    async unlockAccount(actor: AuditActor, userId: string, reason: string, ctx: RequestContext): Promise<'unlocked' | 'not_locked' | 'not_found' | 'invalid_reason' | 'busy'> {
      if (actor.userId === null) throw new TypeError('an unlock is done by a user');
      const by = { ...actor, userId: actor.userId };
      const outcome = await withUser(db, by.userId, (trx) => this.unlockAccountIn(trx, by, userId, reason, ctx));
      // Postgres writes UUIDs in lowercase; the caller's spelling may differ.
      if (outcome === 'unlocked') await this.liftBan(userId.toLowerCase(), ctx);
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
      return leased(user.id, 0, async (lease) => {
        const revoked = await settle(
          lease,
          async (trx) => {
            await revokeAll(trx, user.id, now());
            // A pending enrollment link dies with the factors it would replace (IDN-D14).
            await trx.updateTable('users').set({ enroll_token_hash: null, enroll_token_until: null, enroll_token_job: null }).where('id', '=', user.id).execute();
            return true;
          },
          false,
        );
        if (!revoked) return 'busy';
        await renew(lease, CALLS.deleteFactors);
        const factors = await auth.deleteFactors(user.id);
        await db.transaction().execute((trx) =>
          audit(trx, ctx, { actor, action: actions.mfaReset, object: { type: 'user', id: user.id }, newValues: { factors }, reason: valid.data }),
        );
        return 'reset' as const;
      });
    },

    /**
     * Makes the account of `email` a platform operator (the first one included), creating the
     * account if it does not exist, with an unguessable password and a recovery mail to choose a real
     * one (IDN-D16). Needs a pool whose role may write identity.platform_operators (the migrator):
     * mezq_app may only read it, so the application itself can never grant it. `refuseIf` runs in the
     * granting transaction with the account row locked (the lock lockOperatorRole takes): the command
     * passes the organizations' check that the account is no active member (ORG-D8).
     */
    async grantOperator(
      input: { email: string; displayName: string; locale: Locale },
      ctx: RequestContext,
      options: { refuseIf?: (trx: Trx, userId: string) => Promise<boolean> } = {},
    ): Promise<{ status: 'granted' | 'already_operator' | 'refused'; userId: string }> {
      const email = normalizeEmail(input.email);
      let user = await findUser(db, { email });
      if (!user) {
        const created = await this.provisionUser({ ...input, email, password: newSessionToken() }, ctx);
        if (!created.ok) throw new IdentityError('state_conflict', `the account could not be created: ${created.error}`);
        user = await findUser(db, { email });
        await this.requestRecovery(email, ctx);
      }
      const userId = (user as UserRow).id;
      const status = await db.transaction().execute(async (trx) => {
        await trx.selectFrom('users').select('id').where('id', '=', userId).forNoKeyUpdate().executeTakeFirst();
        if (await options.refuseIf?.(trx, userId)) return 'refused' as const;
        const granted = await trx.insertInto('platform_operators').values({ user_id: userId }).onConflict((oc) => oc.column('user_id').doNothing()).returning('user_id').executeTakeFirst();
        if (!granted) return 'already_operator' as const;
        await audit(trx, ctx, { actor: SYSTEM, action: actions.operatorGranted, object: { type: 'user', id: userId }, newValues: { operator: true } });
        return 'granted' as const;
      });
      return { status, userId };
    },

    /** Whether the user is a platform operator. */
    async isOperator(userId: string): Promise<boolean> {
      const row = await withUser(db, userId, (trx) =>
        trx.selectFrom('platform_operators').select('user_id').where('user_id', '=', userId).executeTakeFirst(),
      );
      return row !== undefined;
    },

    /**
     * The job handlers of this core, to register in the worker. Without a mailer the mail jobs wait
     * in the queue; the ban sync and the pending platform events still run.
     */
    jobHandlers(mailer: Mailer | undefined): Record<string, JobHandler> {
      const recipient = async (userId: string | null) => {
        const user = userId ? await findUser(db, { id: userId }) : undefined;
        return user && { email: user.email, name: user.display_name, locale: user.locale as Locale, status: user.status };
      };
      const unavailable = (error: unknown) => {
        if (error instanceof IdentityError) throw new JobError(error.code, error.code === 'auth_unavailable');
        throw error;
      };
      const system: Record<string, JobHandler> = {
        async [PENDING_EVENTS_JOB](job) {
          const actorId = job.subjectId;
          if (!actorId) return;
          // Exactly once: the rows are deleted and recorded on the platform stream in one transaction
          // (their email, address and reason then live in the trail only). A concurrent run waits on
          // the deleted rows and then finds none; a failed record rolls the deletion back.
          await withUser(db, actorId, async (trx) => {
            const deleted = await trx.deleteFrom('pending_events').where('actor_user_id', '=', actorId).returningAll().execute();
            const rows = deleted.sort((x, y) => x.occurred_at.getTime() - y.occurred_at.getTime() || (x.id < y.id ? -1 : 1));
            for (const row of rows) {
              const action = Object.values(actions).find((a) => a.name === row.action);
              if (!action) throw new JobError('unknown_action', false);
              await audit(trx, { ip: row.ip, requestId: row.request_id }, {
                actor: { userId: row.actor_user_id, name: row.actor_name, email: row.actor_email, role: row.actor_role },
                action,
                object: { type: row.object_type, id: row.object_id },
                oldValues: row.old_values as AuditEvent['oldValues'],
                newValues: row.new_values as AuditEvent['newValues'],
                reason: row.reason,
                occurredAt: row.occurred_at,
              });
            }
          });
        },
        async [SYNC_BAN_JOB](job) {
          if (!job.subjectId) return;
          // A busy account is retried with the worker's backoff; a changed state has queued a new job.
          if ((await syncBan(job.subjectId).catch(unavailable)) === 'busy') throw new JobError('account_busy', true);
        },
      };
      if (!mailer) return system;
      return {
        ...system,
        async [RECOVERY_MAIL_JOB](job) {
          const to = await recipient(job.subjectId);
          if (to?.status !== 'active') return;
          const token = await auth.recoveryToken(to.email).catch(unavailable);
          if (!token) return;
          const factors = await auth.hasTotp(job.subjectId as string).catch(unavailable);
          // The fragment never reaches a server log; `totp=1` tells the page to ask for the code.
          const link = `${origin}/app/recover#token=${token}${factors ? '&totp=1' : ''}`;
          await sendFromJob(mailer, recoveryMail(to, link));
        },
        async [ENROLL_MAIL_JOB](job) {
          const to = await recipient(job.subjectId);
          if (to?.status !== 'active') return;
          // The job mints the token it sends and keeps only its hash. While another job's link is
          // live it mints and sends nothing, so a sign-in never voids the link the user is about to
          // open; a retry of this job replaces its own token (IDN-D14).
          const token = newSessionToken();
          const minted = await db
            .updateTable('users')
            .set({
              enroll_token_hash: sessionTokenHash(token),
              enroll_token_until: sql<Date>`clock_timestamp() + ${ENROLL_LINK_MS}::int * interval '1 millisecond'`,
              enroll_token_job: job.id,
            })
            .where('id', '=', job.subjectId as string)
            .where((w) => w.or([w('enroll_token_until', 'is', null), w('enroll_token_until', '<=', sql<Date>`clock_timestamp()`), w('enroll_token_job', '=', job.id)]))
            .returning('id')
            .executeTakeFirst();
          if (minted) await sendFromJob(mailer, enrollMail(to, `${origin}/app/enroll#token=${token}`));
        },
        async [LOCKED_MAIL_JOB](job) {
          const to = await recipient(job.subjectId);
          if (to) await sendFromJob(mailer, lockedMail(to));
        },
      };
    },
  };
}