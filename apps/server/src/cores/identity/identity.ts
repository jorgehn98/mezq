import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { hasVisibleText, reasonText } from '@mezq/contracts/auth';
import { displayName } from '@mezq/contracts/orgs';
import { sql, type Kysely, type Transaction } from 'kysely';
import type pg from 'pg';
import { now } from '../../kernel/clock.ts';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import { schemaDb } from '../../kernel/db.ts';
import { errorCode } from '../../kernel/error-code.ts';
import { sha256Hex } from '../../kernel/hash.ts';
import { enqueue, HOUR_OF_ATTEMPTS } from '../../kernel/jobs/queue.ts';
import { JobError, type JobHandler } from '../../kernel/jobs/worker.ts';
import { linkUnconfirmed, sendFromJob, sendLinkFromJob, type Mailer } from '../../kernel/mail/mailer.ts';
import { withUser } from '../../kernel/tenant.ts';
import type { AuditActor, AuditEvent } from '../audit/index.ts';
import { audit, NO_ENROLL_LINK, NO_RECOVERY_LINK, normalizeEmail, reopenAccount, revokeAll, scheduleBanSync, SYNC_BAN_JOB, SYSTEM, type RequestContext, type Trx } from './accounts.ts';
import { actions } from './actions.ts';
import { authGateway, type AuthConfig, type AuthSession } from './auth-client.ts';
import { IdentityError } from './errors.ts';
import { admit, clearRefusals, countRefusal, INVALID, LOCK_AFTER, loginGuards, recoveryGuards, release, type Refusal } from './guards.ts';
import { enrollMail, lockedMail, recoveryMail, type Locale } from './mail.ts';
import { accountStandings } from './profiles.ts';
import { newSessionToken, seal, sessionTokenHash, unseal } from './tokens.ts';

/** Inactivity and absolute limits of an active session, and the life of a pending one (decision 0013). */
export const IDLE_MS = 15 * 60_000;
export const ABSOLUTE_MS = 12 * 60 * 60_000;
export const PENDING_MS = 10 * 60_000;
/** Supabase accepts a TOTP code for up to 90 s (the current step and its neighbours): spent codes are refused for longer (IDN-D7). */
const TOTP_REUSE_MS = 2 * 60_000;
/** At most one enrollment mail per user and window (IDN-D14). */
const MAIL_WINDOW_MS = 5 * 60_000;
/**
 * A new request for a recovery changes nothing for this long after the last one, nor while its link is
 * younger, unless it was spent (IDN-D8): anybody may ask for anybody's, and each new link voids the last.
 */
const RECOVERY_WINDOW_MS = 15 * 60_000;
/** How long an enrollment link (IDN-D14) and a recovery link (IDN-D8) work. */
const LINK_MS = 60 * 60_000;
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
const CALLS = { signIn: 1, upgrade: 5, openRecovery: 2, setPassword: 1, setBanned: 1, enroll: MAX_FACTORS + 2, deleteFactors: MAX_FACTORS + 1 } as const;

export const RECOVERY_MAIL_JOB = 'identity.recovery_mail';
export const LOCKED_MAIL_JOB = 'identity.locked_mail';
/** Mails the single-use link that proves the mailbox before a TOTP enrollment (IDN-D14). */
export const ENROLL_MAIL_JOB = 'identity.enroll_mail';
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

/** The platform operator who runs a command (IDN-D10). */
export type OperatorActor = AuditActor & { userId: string };

const ANONYMOUS: AuditActor = { userId: null, name: null, email: null, role: 'anonymous' };

type UserRow = { id: string; email: string; display_name: string; locale: string; status: string };

/** The account lease an operation holds (IDN-D12), with the credential generation it started from. */
interface Lease {
  token: string;
  user: UserRow;
  generation: number;
}

/** The leased account row as the settling transaction sees it, locked until that transaction ends. */
type LeasedRow = UserRow & { failed_attempts: number; credential_generation: number; enroll_token_until: Date | null };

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

/** The organization an operator acts for, kept in the platform event: the copies of the others do not carry its reason (AUD-D3). */
const acting = (organizationId: string | null): Record<string, string> => (organizationId === null ? {} : { organization_id: organizationId });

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

  /** Refusals take at least `floorMs`, so an answer given without Auth is not faster than one with it. */
  async function padded<T extends { ok: boolean }>(started: number, result: T): Promise<T> {
    const wait = floorMs - (performance.now() - started);
    if (!result.ok && wait > 0) await sleep(wait);
    return result;
  }

  /** Runs a remote step whose failure must not change the answer (closing a Supabase session, syncing a ban). */
  async function bestEffort(event: string, ctx: RequestContext, userId: string | null, step: () => Promise<unknown>): Promise<void> {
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

  /**
   * Records a refused login step that no settled outcome recorded: a busy account, an Auth incident,
   * a fenced outcome, an inactive or unknown account, or a recovery link nobody has (without an email:
   * nothing says whose it was) (IDN-D5). Its own transaction. A database that
   * cannot record it (the platform head is locked for too long) never changes the answer, which stays
   * the refusal, equal for known and unknown accounts and counted by the throttle: the failure is logged.
   */
  const recordRefusal = async (user: UserRow | undefined, email: string | null, ctx: RequestContext, stage: string, action: AuditEvent['action'] = actions.loginFailed): Promise<void> => {
    try {
      await db.transaction().execute((trx) =>
        audit(trx, ctx, {
          actor: actorOf(user),
          action,
          object: { type: 'user', id: user?.id ?? null },
          newValues: user || email === null ? { stage } : { stage, email_hash: sha256Hex(email) },
        }),
      );
    } catch (error) {
      warn('refusal_not_recorded', ctx, user?.id ?? null, error);
    }
  };

  /**
   * Runs one attempt already counted on `guards` (IDN-D5), or answers what is left to wait. INVALID
   * from `attempt` is a refusal: its count stands, from when it started, and the answer waits the floor. Any other outcome
   * gives the count back, an error included: an incident is recorded, never held against the user.
   * The count was written before, so failing to give it back is only logged.
   */
  async function counted<T>(started: number, guards: ReturnType<typeof loginGuards>, ctx: RequestContext, attempt: () => Promise<T>): Promise<T | Refusal> {
    const taken = await admit(db, guards, now());
    if ('wait' in taken) return padded<Refusal>(started, { ok: false, error: 'too_many_attempts', retryAfter: taken.wait });
    let refused = false;
    try {
      const answer = await attempt();
      refused = answer === INVALID;
      return answer;
    } finally {
      if (refused) await padded(started, INVALID);
      else await bestEffort('throttle_not_updated', ctx, null, () => release(db, taken));
    }
  }

  /** Runs a call to Auth that checks a secret or a link; an incident is a recorded refusal, never a wrong secret (IDN-D5). */
  async function viaAuth<T>(user: UserRow, ctx: RequestContext, action: AuditEvent['action'], call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      await recordRefusal(user, user.email, ctx, 'unavailable', action);
      throw error;
    }
  }

  /**
   * The TOTP code of a session opened a moment ago, spent as Auth starts checking it. Auth having
   * dropped such a session is an incident like any other.
   */
  async function upgraded(session: AuthSession, factorId: string, userId: string, code: string): Promise<boolean> {
    const outcome = await session.upgrade(factorId, code, () => spendCode(userId, code));
    if (outcome === 'session_ended') throw new IdentityError('auth_unavailable', 'auth dropped the session it had just opened');
    return outcome;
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

  /** Records how an operation ended once its sessions were revoked; a record that fails is logged, and the operation's own error stands. */
  const recordFailure = (user: UserRow, ctx: RequestContext, event: Pick<AuditEvent, 'actor' | 'action' | 'reason' | 'newValues'>) =>
    bestEffort('outcome_not_recorded', ctx, user.id, () => db.transaction().execute((trx) => audit(trx, ctx, { ...event, object: { type: 'user', id: user.id } })));

  /**
   * Sets a new password from `session`, for a change and for a recovery (IDN-D8): every Mezq session is
   * revoked first, recorded as started in that same transaction, and every way it can end afterwards is
   * recorded: done, or failed with its stage. `unavailable` leaves unknown whether Auth changed it.
   * `fenced` when the account changed meanwhile and nothing was revoked.
   */
  async function replacePassword(
    lease: Lease,
    session: AuthSession,
    password: string,
    ctx: RequestContext,
    action: { started: AuditEvent['action']; done: AuditEvent['action']; failed: AuditEvent['action'] },
  ): Promise<'ok' | 'weak_password' | 'same_password' | 'fenced'> {
    const { user } = lease;
    const object = { type: 'user', id: user.id };
    const revoked = await settle(
      lease,
      async (trx, current) => {
        if (current.status !== 'active') return false;
        await trx.updateTable('users').set({ failed_attempts: 0 }).where('id', '=', user.id).execute();
        const sessions = await revokeAll(trx, user.id, now());
        await audit(trx, ctx, { actor: actorOf(user), action: action.started, object, newValues: { sessions } });
        return true;
      },
      false,
    );
    if (!revoked) return 'fenced';
    const failed = (stage: string) => recordFailure(user, ctx, { actor: actorOf(user), action: action.failed, newValues: { stage } });
    await renew(lease, CALLS.setPassword).catch(async (error: unknown) => {
      await failed('fenced');
      throw error;
    });
    const changed = await session.setPassword(password).catch(async (error: unknown) => {
      await failed('unavailable');
      throw error;
    });
    if (changed === 'ok') await db.transaction().execute((trx) => audit(trx, ctx, { actor: actorOf(user), action: action.done, object }));
    else await failed(changed);
    return changed;
  }

  /**
   * Applies the current Mezq status to the Auth ban (banned unless active), under the account lease
   * so no lock or unlock interleaves with it. If the status or the credential generation changed
   * while Auth was called, it queues itself again to apply the new state (IDN-D5).
   *
   * A ban that already is what it should be takes no lease: an unlock lifts it at once, and its job,
   * right behind, would refuse the sign-in of the person who has just been told. A status that changes
   * after this look queues a job of its own.
   */
  async function syncBan(userId: string): Promise<'done' | 'changed' | 'busy'> {
    const user = await findUser(db, { id: userId });
    if (!user || (await auth.isBanned(userId)) === (user.status !== 'active')) return 'done';
    const outcome = await leased(userId, CALLS.setBanned, async (lease) => {
      await auth.setBanned(userId, lease.user.status !== 'active');
      return settle(lease, (_trx, current) => Promise.resolve(current.status === lease.user.status ? ('done' as const) : ('changed' as const)), 'changed' as const);
    });
    if (outcome === 'changed') await scheduleBanSync(db, userId, String(now().getTime()));
    return outcome;
  }

  /**
   * Queues the enrollment link mail, at most one per user, credential generation and window: a reset
   * starts a new generation, so its next sign-in gets a link at once (IDN-D14).
   */
  const scheduleEnrollMail = (trx: Trx, userId: string, generation: number, at: Date) =>
    enqueue(trx, {
      kind: ENROLL_MAIL_JOB,
      idempotencyKey: `${ENROLL_MAIL_JOB}:${userId}:${generation}:${Math.floor(at.getTime() / MAIL_WINDOW_MS)}`,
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
    const opened = user.status === 'active' ? await viaAuth(user, ctx, actions.reauthFailed, () => auth.signInWithPassword(user.email, password, ctx.ip)) : null;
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
    if (factor === null || !(await viaAuth(user, ctx, actions.reauthFailed, () => upgraded(opened, factor, user.id, code)))) {
      await confirmWrongSecret(lease, ctx, actions.reauthFailed, 'totp');
      await bestEffort('auth_sign_out_failed', ctx, user.id, () => opened.signOut('local'));
      return 'refused';
    }
    return opened;
  }

  /** Whether the operator who runs a command still is one, their account held to its end: a withdrawal, a deactivation or a lock in course is waited for. */
  async function stillOperator(trx: Trx, actor: OperatorActor): Promise<boolean> {
    const standing = (await accountStandings(trx, [actor.userId], true)).get(actor.userId);
    return standing?.status === 'active' && standing.operator;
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
      // An Auth incident counts here, unlike in the later steps: its answer is the generic refusal, and
      // an unknown email, which never reaches Auth, is counted for it too (IDN-D5).
      return counted(started, loginGuards(email, ctx.ip), ctx, async (): Promise<StepResult> => {
        const user = await findUser(db, { email });
        if (user?.status !== 'active') {
          await recordRefusal(user, email, ctx, 'password');
          return INVALID;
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
        return INVALID;
      });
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
        // Enrolling deletes the unverified factors of the user's other sessions waiting to enroll: they
        // forget theirs first, whatever comes of this, so a code read from an old QR is an ended step
        // and never a wrong secret.
        const cleared = await settle(
          lease,
          async (trx) => {
            await trx.updateTable('sessions').set({ factor_id: null }).where('user_id', '=', session.user_id).where('state', '=', 'mfa_enroll').where('ended_at', 'is', null).execute();
            return true;
          },
          false,
        );
        if (!cleared) throw busy();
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
          .set(NO_ENROLL_LINK)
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
          user.enroll_token_until && user.enroll_token_until > at ? user.enroll_token_until.getTime() - LINK_MS : 0,
        );
        const wait = last + ENROLL_RENEW_MS - at.getTime();
        if (wait > 0) return { ok: false as const, retryAfter: Math.ceil(wait / 1000) };
        await trx
          .updateTable('users')
          .set({ ...NO_ENROLL_LINK, enroll_link_requested_at: at })
          .where('id', '=', session.user_id)
          .execute();
        await enqueue(trx, { kind: ENROLL_MAIL_JOB, idempotencyKey: `${ENROLL_MAIL_JOB}:${session.user_id}:requested:${randomUUID()}`, subjectId: session.user_id, maxAttempts: HOUR_OF_ATTEMPTS });
        return { ok: true as const };
      });
    },

    /**
     * Step 2: the TOTP code of a pending session (the first code of an enrollment, or the code of
     * an enrolled factor). On success the pending session ends and a new `active` one, with a new
     * token, replaces it. Undefined when there is no usable pending session, or no longer: Auth drops
     * the pending sessions of a user who completed another sign-in, and this one then ends here too,
     * without a wrong secret counted. 409 while the account is busy.
     */
    async verifyTotp(token: string, code: string, ctx: RequestContext): Promise<StepResult | undefined> {
      const started = performance.now();
      const session = await pendingSession(token);
      if (!session?.factor_id) return undefined;
      const factorId = session.factor_id;
      const user = userOf(session);
      return counted(started, loginGuards(user.email, ctx.ip), ctx, async (): Promise<StepResult | undefined> => {
        const supabase = auth.resume(user.id, unseal(token, session.pending_auth), factorId, ctx.ip);
        const outcome = await leased(user.id, CALLS.upgrade, async (lease) => {
          // Read again under the lease: an enrollment in another browser may have deleted this factor
          // while the attempt waited, and Auth's answer about it would pass for a wrong code.
          if ((await pendingSession(token))?.factor_id !== factorId) return 'replaced' as const;
          const verified = await viaAuth(user, ctx, actions.loginFailed, () => supabase.upgrade(factorId, code, () => spendCode(user.id, code)));
          if (verified === false) {
            await confirmWrongSecret(lease, ctx, actions.loginFailed, 'totp');
            return 'refused' as const;
          }
          return settle(
            lease,
            async (trx, current) => {
              const open = await trx.selectFrom('sessions').select('id').where('id', '=', session.id).where('ended_at', 'is', null).forUpdate().executeTakeFirst();
              if (!open || current.status !== 'active') return undefined;
              const at = now();
              const end = (reason: 'rotated' | 'revoked') => trx.updateTable('sessions').set({ ended_at: at, end_reason: reason, pending_auth: null }).where('id', '=', session.id).execute();
              if (verified === 'session_ended') {
                await end('revoked');
                return verified;
              }
              await trx.updateTable('users').set({ failed_attempts: 0 }).where('id', '=', user.id).execute();
              await clearRefusals(trx, user.email);
              await end('rotated');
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
        if (outcome === 'refused') return INVALID;
        if (typeof outcome !== 'object') await recordRefusal(user, user.email, ctx, outcome === 'replaced' ? 'session_ended' : (outcome ?? 'fenced'));
        if (outcome === 'replaced') return undefined;
        if (outcome === 'busy') throw busy();
        await bestEffort('auth_sign_out_failed', ctx, user.id, () => supabase.signOut('local'));
        return typeof outcome === 'object' ? { ok: true, token: outcome.token, state: 'active' } : undefined;
      });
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
     * Queues the mail of a recovery link for an active account, at most one every RECOVERY_WINDOW_MS,
     * counted from the last request and from when its link was minted, so nobody can void somebody
     * else's link sooner by asking for another; a request after the last link was spent, whatever came of
     * it, is answered at once (IDN-D8). The job of the request replaces any earlier one, and its link the
     * earlier link once it is minted.
     * Answers the same, in at least `floorMs`, whether or not the account exists.
     */
    async requestRecovery(rawEmail: string, ctx: RequestContext): Promise<void> {
      const started = performance.now();
      await db.transaction().execute(async (trx) => {
        const user = await trx
          .selectFrom('users')
          .select([...USER_COLUMNS, 'recovery_requested_at', 'recovery_token_until'])
          .where('email', '=', normalizeEmail(rawEmail))
          .where('status', '=', 'active')
          .forUpdate()
          .executeTakeFirst();
        const at = now();
        if (!user) return;
        const last = Math.max(user.recovery_requested_at?.getTime() ?? 0, user.recovery_token_until ? user.recovery_token_until.getTime() - LINK_MS : 0);
        if (at.getTime() - last < RECOVERY_WINDOW_MS) return;
        const job = await enqueue(trx, { kind: RECOVERY_MAIL_JOB, idempotencyKey: `${RECOVERY_MAIL_JOB}:${user.id}:${randomUUID()}`, subjectId: user.id, maxAttempts: HOUR_OF_ATTEMPTS });
        await trx.updateTable('users').set({ recovery_requested_at: at, recovery_job: job.id }).where('id', '=', user.id).execute();
        await audit(trx, ctx, { actor: actorOf(user), action: actions.recoveryRequested, object: { type: 'user', id: user.id } });
      });
      await padded(started, { ok: false });
    },

    /**
     * Completes a recovery (IDN-D8): the single-use link of the mail, the TOTP code when the account has
     * a factor (a wrong one counts towards the lock and on the throttle), then the new password. In order:
     * a password Mezq's policy refuses, a link nobody has (counted on the network, recorded without it)
     * and a busy account (409) spend nothing; then the link is spent, once, and only then Auth is
     * asked, so an outage from there on costs the user another link; then every Mezq session is revoked
     * and the password set (replacePassword). Auth signs the user's other Supabase sessions out with
     * the change, and the recovery session is closed best effort.
     */
    async confirmRecovery(token: string, password: string, code: string | undefined, ctx: RequestContext) {
      const started = performance.now();
      type Outcome = { ok: true } | Extract<Refusal, { error: 'too_many_attempts' }> | { ok: false; error: 'invalid_recovery' | 'weak_password' | 'same_password' };
      if (!passwordAllowed(password)) return { ok: false, error: 'weak_password' } as Outcome;
      const invalid = { ok: false, error: 'invalid_recovery' } as const;
      const hash = sessionTokenHash(token);
      const owner = await counted(started, recoveryGuards(ctx.ip), ctx, async () => {
        const found = hash
          ? await db.selectFrom('users').select(USER_COLUMNS).where('recovery_token_hash', '=', hash).where('recovery_token_until', '>', sql<Date>`clock_timestamp()`).executeTakeFirst()
          : undefined;
        if (found) return found;
        await recordRefusal(undefined, null, ctx, 'link', actions.passwordResetFailed);
        return INVALID;
      });
      if ('error' in owner) return (owner.error === 'too_many_attempts' ? owner : invalid) as Outcome;
      const user: UserRow = owner;
      const outcome = await leased(user.id, CALLS.openRecovery + CALLS.upgrade, async (lease): Promise<Outcome> => {
        const spent = await settle(
          lease,
          async (trx, current) =>
            current.status === 'active' &&
            (await trx
              .updateTable('users')
              .set(NO_RECOVERY_LINK)
              .where('id', '=', user.id)
              .where('recovery_token_hash', '=', hash)
              .where('recovery_token_until', '>', sql<Date>`clock_timestamp()`)
              .returning('id')
              .executeTakeFirst()) !== undefined,
          false,
        );
        if (!spent) {
          await recordRefusal(user, user.email, ctx, 'link', actions.passwordResetFailed);
          return invalid;
        }
        const opened = await viaAuth(user, ctx, actions.passwordResetFailed, async () => {
          const session = await auth.openRecovery(user.email, ctx.ip);
          if (session === 'banned') {
            await scheduleBanSync(db, user.id, String(Math.floor(now().getTime() / 60_000)));
            throw new IdentityError('auth_unavailable', 'auth ban out of sync with the account');
          }
          return session;
        });
        try {
          if (opened.userId !== user.id) throw new IdentityError('auth_unavailable', 'auth has another user for the email');
          const factor = opened.totpFactorId;
          if (factor && !(code !== undefined && (await viaAuth(user, ctx, actions.passwordResetFailed, () => upgraded(opened, factor, user.id, code))))) {
            await confirmWrongSecret(lease, ctx, actions.loginFailed, 'recovery_totp');
            // On the throttle too, like every other refused secret: a sign-in after it waits its turn.
            await countRefusal(db, user.email, ctx.ip, now());
            return invalid;
          }
          const changed = await replacePassword(lease, opened, password, ctx, { started: actions.passwordResetStarted, done: actions.passwordReset, failed: actions.passwordResetFailed });
          if (changed === 'ok') return { ok: true };
          if (changed !== 'fenced') return { ok: false, error: changed };
          await recordRefusal(user, user.email, ctx, 'fenced', actions.passwordResetFailed);
          return invalid;
        } finally {
          await bestEffort('auth_sign_out_failed', ctx, user.id, () => opened.signOut('local'));
        }
      });
      if (outcome === 'busy') {
        await recordRefusal(user, user.email, ctx, 'busy', actions.passwordResetFailed);
        throw busy();
      }
      return padded(started, outcome);
    },

    /**
     * Changes the password of a signed-in user: current password and TOTP (a wrong one counts towards
     * the lock), then the new password. Every Mezq session, this one included, is revoked before the
     * password changes (replacePassword). 409 while the account is busy.
     */
    async changePassword(userId: string, currentPassword: string, newPassword: string, code: string, ctx: RequestContext) {
      const started = performance.now();
      type Outcome = { ok: true } | Refusal | { ok: false; error: 'weak_password' | 'same_password' };
      if (!passwordAllowed(newPassword)) return { ok: false, error: 'weak_password' } as Outcome;
      const user = await findUser(db, { id: userId });
      if (!user) return padded<Outcome>(started, INVALID);
      return counted(started, loginGuards(user.email, ctx.ip), ctx, async (): Promise<Outcome> => {
        const outcome = await leased(user.id, CALLS.signIn + CALLS.upgrade, async (lease): Promise<Outcome> => {
          const checked = await checkSecrets(lease, currentPassword, code, ctx);
          if (checked === 'refused') return INVALID;
          try {
            const changed = await replacePassword(lease, checked, newPassword, ctx, { started: actions.passwordChangeStarted, done: actions.passwordChanged, failed: actions.passwordChangeFailed });
            if (changed === 'ok') return { ok: true };
            if (changed !== 'fenced') return { ok: false, error: changed };
            await recordRefusal(user, user.email, ctx, 'fenced', actions.reauthFailed);
            return INVALID;
          } finally {
            await bestEffort('auth_sign_out_failed', ctx, user.id, () => checked.signOut('local'));
          }
        });
        if (outcome !== 'busy') return outcome;
        await recordRefusal(user, user.email, ctx, 'busy', actions.reauthFailed);
        throw busy();
      });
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
      return counted(started, loginGuards(user.email, ctx.ip), ctx, async (): Promise<{ ok: true; credentialGeneration: number } | Refusal> => {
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
        return outcome !== false ? { ok: true, credentialGeneration: outcome } : INVALID;
      });
    },

    /**
     * Creates an account: the Supabase user (after Mezq's password policy) and its identity row, in
     * that order. Used when an invitation is accepted (composed in http). An Auth user without a row is
     * what an earlier attempt left when it was cut in between (Auth's answer lost, the process gone, a
     * clean-up that failed): the Auth project is Mezq's alone (deploy.md), so it is adopted, and nothing
     * of that attempt can open it: its factors go and its password is the one given now.
     *
     * The row decides whose the account is, whatever attempts run at once, in whatever order: it is
     * written before an adoption touches Auth, in the same transaction, so an attempt that finds it taken
     * answers `email_exists` having changed nothing. That transaction is the one that stays open while Auth
     * is called (IDN-D13): all it holds is the row nobody else sees yet, for which only another attempt
     * with the same email waits.
     */
    async provisionUser(input: { email: string; password: string; displayName: string; locale: Locale }, ctx: RequestContext) {
      const email = normalizeEmail(input.email);
      const name = input.displayName.trim();
      // Callers validate input against the contracts; this is the last guard for the mail header.
      if (!hasVisibleText(name) || /[\p{Cc}]/u.test(name)) throw new TypeError('displayName must be one line with something to see');
      if (!passwordAllowed(input.password)) return { ok: false as const, error: 'weak_password' as const };
      const exists = { ok: false as const, error: 'email_exists' as const };
      const created = await auth.createUser(email, input.password);
      let userId: string;
      if ('userId' in created) userId = created.userId;
      else {
        if (created.refused !== 'email_exists') return { ok: false as const, error: created.refused };
        if (await findUser(db, { email })) return exists;
        const orphan = await auth.userIdOf(email);
        if (orphan === null) throw new IdentityError('auth_unavailable', 'the user of the email is gone');
        userId = orphan;
      }
      const user: UserRow = { id: userId, email, display_name: name, locale: input.locale, status: 'active' };
      const adopted = !('userId' in created);
      try {
        await db.transaction().execute(async (trx) => {
          await trx.insertInto('users').values(user).execute();
          if (adopted && (await auth.resetUser(userId, input.password)) !== 'ok') throw new Rollback();
          await clearRefusals(trx, email);
          await audit(trx, ctx, { actor: actorOf(user), action: actions.userCreated, object: { type: 'user', id: user.id }, newValues: adopted ? { adopted } : null });
        });
      } catch (error) {
        if (error instanceof Rollback) return { ok: false as const, error: 'weak_password' as const };
        const code = errorCode(error);
        // Another attempt wrote the row first: the Auth user is its own now.
        if (code === '23505') return exists;
        // Best effort, and refused by Auth's database if the account is another attempt's: what is left
        // behind is adopted by the next one.
        if (!adopted) await bestEffort('auth_user_left', ctx, userId, () => auth.deleteUser(userId));
        // Another attempt still holds the email (55P03), or its clean-up took the Auth user (23503).
        if (code !== '55P03' && code !== '23503') throw error;
        warn('account_not_written', ctx, userId, error);
        throw busy();
      }
      if (adopted) warn('auth_user_adopted', ctx, userId);
      return { ok: true as const, userId };
    },
    /**
     * Unlocks a locked account inside the caller's transaction `trx` (IDN-D10): an organization's
     * command commits it with its own event, or nothing. No call to Auth. The account row is locked
     * until that transaction ends, after any row the caller locked first (organization → user,
     * IDN-D13); an account whose lease another operation holds answers `busy` with no effect
     * (reopenAccount does the rest). The platform event waits in identity.pending_events for
     * PENDING_EVENTS_JOB, because the caller's transaction records on another stream (AUD-D2). `actor`
     * must be a user (the operator or an organization administrator) whom the caller authorized; the
     * row is written in that user's scope (`app.user_id`). `actingFor` is the organization an operator
     * acts for (IDN-D10). After the commit, liftBan lifts the Auth ban at once.
     */
    async unlockAccountIn<DB>(
      trx: Transaction<DB>,
      actor: AuditActor & { userId: string },
      userId: string,
      reason: string,
      ctx: RequestContext,
      actingFor: string | null = null,
    ): Promise<'unlocked' | 'not_locked' | 'not_found' | 'invalid_reason' | 'busy'> {
      const valid = reasonText.safeParse(reason);
      if (!valid.success) return 'invalid_reason';
      // The caller's transaction seen through this schema: same connection, so it commits with the caller.
      const view = (trx as unknown as Trx).withoutPlugins().withSchema('identity');
      // An account that is not locked needs no lock to say so: two people who unlock each other never wait in a circle.
      if ((await findUser(view, { id: userId }))?.status === 'active') return 'not_locked';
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
      await reopenAccount(view, user, at);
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
          new_values: JSON.stringify({ status: 'active', ...acting(actingFor) }),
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
     * scope, then the immediate unban. As the operator's other commands, `forbidden` to who is one no
     * longer when it commits.
     */
    async unlockAccount(actor: OperatorActor, userId: string, reason: string, ctx: RequestContext, actingFor: string | null = null): Promise<'unlocked' | 'not_locked' | 'not_found' | 'invalid_reason' | 'busy' | 'forbidden'> {
      const outcome = await withUser(db, actor.userId, async (trx) => ((await stillOperator(trx, actor)) ? this.unlockAccountIn(trx, actor, userId, reason, ctx, actingFor) : ('forbidden' as const)));
      // Postgres writes UUIDs in lowercase; the caller's spelling may differ.
      if (outcome === 'unlocked') await this.liftBan(userId.toLowerCase(), ctx);
      return outcome;
    },

    /**
     * Removes the user's TOTP factors after a lost device, with a mandatory reason: every Mezq session
     * is revoked first, recorded with the reason in that same transaction, then Auth removes the
     * factors, and the outcome is recorded: done, or failed with its stage, where `unavailable` leaves
     * unknown whether Auth removed any (IDN-D13). The next login asks to enroll again. `actingFor` is
     * the organization the operator acts for (IDN-D10).
     */
    async resetMfa(actor: OperatorActor, userId: string, reason: string, ctx: RequestContext, actingFor: string | null = null): Promise<'reset' | 'not_found' | 'invalid_reason' | 'busy' | 'forbidden'> {
      const valid = reasonText.safeParse(reason);
      if (!valid.success) return 'invalid_reason';
      const user = await findUser(db, { id: userId });
      if (!user) return 'not_found';
      const by = { actor, object: { type: 'user', id: user.id }, reason: valid.data };
      return leased(user.id, 0, async (lease) => {
        const revoked = await settle<boolean | 'forbidden'>(
          lease,
          async (trx) => {
            if (!(await stillOperator(trx, actor))) return 'forbidden';
            const sessions = await revokeAll(trx, user.id, now());
            // A pending enrollment link dies with the factors it would replace (IDN-D14).
            await trx.updateTable('users').set(NO_ENROLL_LINK).where('id', '=', user.id).execute();
            await audit(trx, ctx, { ...by, action: actions.mfaResetStarted, newValues: { sessions, ...acting(actingFor) } });
            return true;
          },
          false,
        );
        if (revoked === 'forbidden') return revoked;
        if (!revoked) return 'busy';
        const failed = (stage: string) => recordFailure(user, ctx, { ...by, action: actions.mfaResetFailed, newValues: { stage, ...acting(actingFor) } });
        await renew(lease, CALLS.deleteFactors).catch(async (error: unknown) => {
          await failed('fenced');
          throw error;
        });
        const factors = await auth.deleteFactors(user.id).catch(async (error: unknown) => {
          await failed('unavailable');
          throw error;
        });
        await db.transaction().execute((trx) => audit(trx, ctx, { ...by, action: actions.mfaReset, newValues: { factors, ...acting(actingFor) } }));
        return 'reset' as const;
      });
    },

    /**
     * Corrects the name of an account, with a mandatory reason: the operator's alone, because the name
     * is the same in every organization of the person (IDN-D21). Signatures keep the name they were
     * made with. Locks the account row before the platform head (IDN-D13); takes no lease, since it
     * touches no secret.
     */
    async renameAccount(actor: OperatorActor, userId: string, newName: string, reason: string, ctx: RequestContext, actingFor: string | null = null): Promise<'done' | 'unchanged' | 'not_found' | 'invalid' | 'forbidden'> {
      const valid = reasonText.safeParse(reason);
      const name = displayName.safeParse(newName);
      if (!valid.success || !name.success) return 'invalid';
      return db.transaction().execute(async (trx) => {
        const user = await trx.selectFrom('users').select(USER_COLUMNS).where('id', '=', userId).forUpdate().executeTakeFirst();
        if (!user) return 'not_found';
        if (!(await stillOperator(trx, actor))) return 'forbidden';
        if (user.display_name === name.data) return 'unchanged';
        await trx.updateTable('users').set({ display_name: name.data, updated_at: now() }).where('id', '=', user.id).execute();
        await audit(trx, ctx, {
          actor,
          action: actions.userRenamed,
          object: { type: 'user', id: user.id },
          oldValues: { display_name: user.display_name },
          newValues: { display_name: name.data, ...acting(actingFor) },
          reason: valid.data,
        });
        return 'done';
      });
    },

    /**
     * Makes the account of `email` a platform operator (the first one included), creating the
     * account if it does not exist, with an unguessable password and a recovery mail to choose a real
     * one (IDN-D16). Needs a pool whose role may write identity.platform_operators (the migrator):
     * mezq_app may only read it, so the application itself can never grant it. `refuseIf` runs in the
     * granting transaction with the account row locked (accountStandings waits for it): the command
     * passes the organizations' check that the account is no active member (ORG-D8). A deactivated
     * account gets no role.
     */
    async grantOperator(
      input: { email: string; displayName: string; locale: Locale },
      ctx: RequestContext,
      options: { refuseIf?: (trx: Trx, userId: string) => Promise<boolean> } = {},
    ): Promise<{ status: 'granted' | 'already_operator' | 'refused' | 'deactivated'; userId: string }> {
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
        const account = await trx.selectFrom('users').select('status').where('id', '=', userId).forNoKeyUpdate().executeTakeFirst();
        if (account?.status === 'deactivated') return 'deactivated' as const;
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
          const factors = await auth.hasTotp(job.subjectId as string).catch(unavailable);
          // The job mints the token it sends and keeps only its hash. Once a newer request took its place
          // or its link was spent, it mints and sends nothing; one that finds the link of an earlier
          // attempt of its own ends there, because it may have been delivered (IDN-D8).
          const mine = () => db.updateTable('users').where('id', '=', job.subjectId as string).where('recovery_job', '=', job.id);
          const token = newSessionToken();
          const minted = await mine()
            .set({ recovery_token_hash: sessionTokenHash(token), recovery_token_until: sql<Date>`clock_timestamp() + ${LINK_MS}::int * interval '1 millisecond'`, recovery_token_job: job.id })
            .where('recovery_token_job', 'is distinct from', job.id)
            .returning('id')
            .executeTakeFirst();
          // The fragment never reaches a server log; `totp=1` tells the page to ask for the code.
          if (minted) {
            await sendLinkFromJob(mailer, recoveryMail(to, `${origin}/app/recover#token=${token}${factors ? '&totp=1' : ''}`), () =>
              mine().set({ recovery_token_hash: null, recovery_token_until: null, recovery_token_job: null }).where('recovery_token_job', '=', job.id).execute(),
            );
          } else if (await db.selectFrom('users').select('id').where('id', '=', job.subjectId as string).where('recovery_token_job', '=', job.id).executeTakeFirst()) throw linkUnconfirmed();
        },
        async [ENROLL_MAIL_JOB](job) {
          const to = await recipient(job.subjectId);
          if (to?.status !== 'active') return;
          // The job mints the token it sends and keeps only its hash. While another job's link is
          // live it mints and sends nothing, so a sign-in never voids the link the user is about to
          // open; nor while one of its own is, which an earlier attempt may have delivered (IDN-D14).
          const token = newSessionToken();
          const minted = await db
            .updateTable('users')
            .set({
              enroll_token_hash: sessionTokenHash(token),
              enroll_token_until: sql<Date>`clock_timestamp() + ${LINK_MS}::int * interval '1 millisecond'`,
              enroll_token_job: job.id,
            })
            .where('id', '=', job.subjectId as string)
            .where((w) => w.or([w('enroll_token_until', 'is', null), w('enroll_token_until', '<=', sql<Date>`clock_timestamp()`)]))
            .returning('id')
            .executeTakeFirst();
          const own = db.selectFrom('users').select('id').where('id', '=', job.subjectId as string).where('enroll_token_job', '=', job.id);
          if (minted) {
            await sendLinkFromJob(mailer, enrollMail(to, `${origin}/app/enroll#token=${token}`), () =>
              db.updateTable('users').set(NO_ENROLL_LINK).where('id', '=', job.subjectId as string).where('enroll_token_job', '=', job.id).execute(),
            );
          } else if (await own.executeTakeFirst()) throw linkUnconfirmed();
        },
        async [LOCKED_MAIL_JOB](job) {
          const to = await recipient(job.subjectId);
          if (to) await sendFromJob(mailer, lockedMail(to));
        },
      };
    },
  };
}