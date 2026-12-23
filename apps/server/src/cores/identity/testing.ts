import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import pg from 'pg';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import { schemaDb } from '../../kernel/db.ts';
import { urls } from '../../kernel/testing/db.ts';
import { accountKey, ipGuardKey } from './guards.ts';
import type { Identity } from './identity.ts';
import type { Locale } from './mail.ts';
import { newSessionToken, sessionTokenHash } from './tokens.ts';

// Helpers for the identity tests (here and in the http composition): TOTP codes, and direct access
// to identity's tables as the owner, to move time forward or read state the channels do not expose.

function base32(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...text.replace(/=+$/, '')].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(Array.from({ length: Math.floor(bits.length / 8) }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2)));
}

/** RFC 6238: SHA-1, 6 digits, 30-second steps (what Supabase enrolls). */
function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', base32(secret)).update(counter).digest();
  const offset = (mac[mac.length - 1] as number) & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/**
 * Valid codes for one secret, never the same step twice: Mezq refuses a spent code (IDN-D7). Auth
 * accepts the current step and its neighbours; the previous one is skipped because a request near
 * the end of a step could reach Auth in the next, when it is two steps old.
 */
export function totpCodes(secret: string): () => Promise<string> {
  const used = new Set<number>();
  return async () => {
    for (;;) {
      const step = Math.floor(Date.now() / 30_000);
      const free = [step, step + 1].find((s) => !used.has(s));
      if (free !== undefined) {
        used.add(free);
        return totpAt(secret, free);
      }
      await sleep(30_000 - (Date.now() % 30_000) + 100);
    }
  };
}

/**
 * A real account of the local Supabase Auth with TOTP enrolled and an active session, made through
 * the core as an accepted invitation and a first login would, for the tests of the cores above it
 * that re-authenticate someone (E5's signatures). `code()` yields fresh codes; the enrollment spent
 * the first one.
 */
export async function enrolledAccount(identity: Identity, options: { displayName?: string; locale?: Locale } = {}) {
  const ctx = { ip: null, requestId: null };
  const email = `t-${randomUUID()}@example.test`;
  const password = 'una frase de paso larga 1';
  const created = await identity.provisionUser({ email, password, displayName: options.displayName ?? 'Ana Prueba', locale: options.locale ?? 'es' }, ctx);
  if (!created.ok) throw new Error(`provisioning failed: ${created.error}`);
  const login = await identity.login(email, password, ctx, { mailboxProven: true });
  if (!login.ok || login.state !== 'mfa_enroll') throw new Error('unexpected login answer');
  const enrollment = await identity.enrollTotp(login.token, ctx);
  if (!enrollment || enrollment === 'mailbox_proof_required') throw new Error('unexpected enrollment answer');
  const code = totpCodes(enrollment.secret);
  const verified = await identity.verifyTotp(login.token, await code(), ctx);
  if (!verified?.ok || verified.state !== 'active') throw new Error('unexpected verification answer');
  return { id: created.userId, email, password, code, sessionToken: verified.token };
}

const owner = () => {
  const pool = new pg.Pool({ connectionString: urls.admin, max: 1 });
  return { db: schemaDb<IdentityDB>(pool, 'identity'), end: () => pool.end() };
};

async function asOwner<T>(fn: (db: ReturnType<typeof owner>['db']) => Promise<T>): Promise<T> {
  const o = owner();
  try {
    return await fn(o.db);
  } finally {
    await o.end();
  }
}

/**
 * An account written directly (auth.users and identity.users), without Auth's API, for the tests of
 * the cores above identity that check a member's account status.
 */
export const addAccount = (userId: string, status: 'active' | 'locked' | 'deactivated' = 'active') =>
  asOwner(async (db) => {
    const email = `${userId}@example.test`;
    await sql`insert into auth.users (id, email, aud, role) values (${userId}::uuid, ${email}, 'authenticated', 'authenticated')`.execute(db);
    await db.insertInto('users').values({ id: userId, email, display_name: 'Test', locale: 'es', status }).execute();
  });

/** Sets an account's interface language, as setLocale would, without its event. */
export const setAccountLocale = (userId: string, locale: Locale) => asOwner((db) => db.updateTable('users').set({ locale }).where('id', '=', userId).execute());

/** Sets an account's status, as the operator's commands would. */
export const setAccountStatus = (userId: string, status: 'active' | 'locked' | 'deactivated') =>
  asOwner((db) => db.updateTable('users').set({ status }).where('id', '=', userId).execute());

/**
 * A live recovery link of the account, as its mail job leaves it, whose token this returns: the tests of
 * what a link does need no mail.
 */
export const liveRecoveryLink = (userId: string) =>
  asOwner(async (db) => {
    const token = newSessionToken();
    await db
      .updateTable('users')
      .set({ recovery_requested_at: sql<Date>`now()`, recovery_job: randomUUID(), recovery_token_hash: sessionTokenHash(token), recovery_token_until: sql<Date>`now() + interval '1 hour'` })
      .where('id', '=', userId)
      .execute();
    return token;
  });

/** Moves the user's last recovery request and its link `minutes` into the past, or only the request. */
export const ageRecovery = (userId: string, minutes: number, only?: 'request') =>
  asOwner((db) =>
    db
      .updateTable('users')
      .set({
        recovery_requested_at: sql`recovery_requested_at - make_interval(mins => ${minutes})`,
        ...(only ? {} : { recovery_token_until: sql`recovery_token_until - make_interval(mins => ${minutes})` }),
      })
      .where('id', '=', userId)
      .execute(),
  );

/** An operator of its own, without Auth's API, as the audited actor of the commands a test calls on the core. */
export async function operatorActor(userId: string = randomUUID()) {
  await addAccount(userId);
  await makeOperator(userId);
  return { userId, name: 'Olga', email: `${userId}@example.test`, role: 'operator' };
}

/** Withdraws the operator role as a concurrent command would (account row first), in a transaction left open until `end()`. */
export const holdOperatorEnd = (userId: string) =>
  holding([
    ['select id from identity.users where id = $1 for update', [userId]],
    ['delete from identity.platform_operators where user_id = $1', [userId]],
  ]);

/** Sets an account's status in a transaction left open until `end()`. */
export const holdAccountStatus = (userId: string, status: 'active' | 'locked' | 'deactivated') => holding([['update identity.users set status = $2 where id = $1', [userId, status]]]);

export const makeOperator = (userId: string) =>
  asOwner((db) => db.insertInto('platform_operators').values({ user_id: userId }).execute());

export const userStatus = (userId: string) =>
  asOwner(async (db) => (await db.selectFrom('users').select('status').where('id', '=', userId).executeTakeFirstOrThrow()).status);

/** Consecutive wrong secrets confirmed by Auth: the count that locks the account. */
export const accountFailures = (email: string) =>
  asOwner(async (db) => (await db.selectFrom('users').select('failed_attempts').where('email', '=', email).executeTakeFirstOrThrow()).failed_attempts);

/** Refused login answers counted on the email by the throttle. */
export const refusals = (email: string) =>
  asOwner(async (db) => (await db.selectFrom('login_guards').select('failures').where('key', '=', accountKey(email)).executeTakeFirst())?.failures ?? 0);

/** When the email was last refused, as the wait counts it. */
export const lastRefusalAt = (email: string) =>
  asOwner(async (db) => (await db.selectFrom('login_guards').select('last_failure_at').where('key', '=', accountKey(email)).executeTakeFirst())?.last_failure_at ?? null);

/** Takes the factor of the user's sessions waiting to enroll, as another session's enrollment does. */
export const forgetFactors = (userId: string) =>
  asOwner((db) => db.updateTable('sessions').set({ factor_id: null }).where('user_id', '=', userId).where('state', '=', 'mfa_enroll').execute());

/** Moves the email's last refusal one hour back, so its progressive delay has passed (the count stays). */
export const elapseDelay = (email: string) =>
  asOwner((db) =>
    db
      .updateTable('login_guards')
      .set({ last_failure_at: sql`last_failure_at - interval '14 minutes 59 seconds'` })
      .where('key', '=', accountKey(email))
      .execute(),
  );

/** The user's open sessions. */
export const openSessions = (userId: string) =>
  asOwner((db) =>
    db.selectFrom('sessions').select(['id', 'state', 'last_seen_at', 'expires_at']).where('user_id', '=', userId).where('ended_at', 'is', null).execute(),
  );

/** Moves the user's open sessions `minutes` into the past: last activity, creation and expiry. */
export const ageSessions = (userId: string, minutes: number) =>
  asOwner((db) =>
    db
      .updateTable('sessions')
      .set({
        last_seen_at: sql`last_seen_at - make_interval(mins => ${minutes})`,
        created_at: sql`created_at - make_interval(mins => ${minutes})`,
        expires_at: sql`expires_at - make_interval(mins => ${minutes})`,
      })
      .where('user_id', '=', userId)
      .where('ended_at', 'is', null)
      .execute(),
  );

/** Moves only the last activity of the user's open sessions `minutes` into the past. */
export const idleSessions = (userId: string, minutes: number) =>
  asOwner((db) =>
    db
      .updateTable('sessions')
      .set({ last_seen_at: sql`last_seen_at - make_interval(mins => ${minutes})` })
      .where('user_id', '=', userId)
      .where('ended_at', 'is', null)
      .execute(),
  );

/** How sessions of the user ended, oldest first. */
export const endReasons = (userId: string) =>
  asOwner(async (db) =>
    (await db.selectFrom('sessions').select('end_reason').where('user_id', '=', userId).where('ended_at', 'is not', null).orderBy('created_at').execute()).map(
      (r) => r.end_reason,
    ),
  );
/** Sets the account's count of confirmed wrong secrets. */
export const setFailures = (email: string, failures: number) =>
  asOwner((db) => db.updateTable('users').set({ failed_attempts: failures }).where('email', '=', email).execute());

/** Failures counted for the client network of `ip`. */
/**
 * Makes the network guard of `ip` (null: the shared `unknown` key) look idle for `minutes`, as
 * after a pause between runs; a guard that does not exist yet stays absent.
 */
export const ageIpGuard = (ip: string | null, minutes: number) =>
  asOwner((db) =>
    db
      .updateTable('login_guards')
      .set({ last_failure_at: sql<Date>`clock_timestamp() - make_interval(mins => ${minutes})` })
      .where('key', '=', ipGuardKey(ip))
      .execute(),
  );

export const ipFailures = (ip: string | null) =>
  asOwner(async (db) => (await db.selectFrom('login_guards').select('failures').where('key', '=', ipGuardKey(ip)).executeTakeFirst())?.failures ?? 0);

/** When the network of `ip` was last refused, or null: another attempt giving its own count back never takes this one's. */
export const ipRefusedAt = (ip: string | null) =>
  asOwner(async (db) => (await db.selectFrom('login_guards').select('last_failure_at').where('key', '=', ipGuardKey(ip)).executeTakeFirst())?.last_failure_at ?? null);

/** Holds a transaction open as the owner after running `statements`, until `end()` commits it. */
async function holding(statements: [string, unknown[]][]) {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
  await client.query('begin');
  for (const [text, values] of statements) await client.query(text, values);
  return {
    /** The holding connection's backend, to wait for the transactions it blocks. */
    pid,
    async end() {
      await client.query('commit');
      await client.end();
    },
  };
}

/** Ends the user's open sessions (a logout, or a revocation with `locking`) in a transaction left open until `end()`. */
export const holdSessionEnd = (userId: string, locking = false) =>
  holding([
    ...(locking ? [["update identity.users set status = 'locked' where id = $1", [userId]] as [string, unknown[]]] : []),
    ["update identity.sessions set ended_at = now(), end_reason = 'logout' where user_id = $1 and ended_at is null", [userId]],
  ]);

/**
 * Gives the account lease to another operation, as a concurrent request would: `expired` leaves it
 * abandoned in the past instead. Returns the token it set.
 */
export const takeLease = (userId: string, expired = false) =>
  asOwner(async (db) => {
    const token = crypto.randomUUID();
    await db
      .updateTable('users')
      .set({ lease_token: token, lease_until: expired ? sql<Date>`now() - interval '1 second'` : sql<Date>`now() + interval '1 minute'` })
      .where('id', '=', userId)
      .execute();
    return token;
  });

/** Milliseconds the account's lease still has, by the database clock. */
export const leaseRemainingMs = (userId: string) =>
  asOwner(async (db) =>
    Number(
      (
        await db
          .selectFrom('users')
          .select(sql<string>`extract(epoch from lease_until - clock_timestamp()) * 1000`.as('ms'))
          .where('id', '=', userId)
          .executeTakeFirstOrThrow()
      ).ms,
    ),
  );

/** Lets the account lease run out while its holder still works (token unchanged). */
export const expireLease = (userId: string) =>
  asOwner((db) => db.updateTable('users').set({ lease_until: sql<Date>`now() - interval '1 second'` }).where('id', '=', userId).where('lease_token', 'is not', null).execute());

/** The account's credential generation now (IDN-D12). */
export const credentialGeneration = (userId: string) =>
  asOwner(async (db) => (await db.selectFrom('users').select('credential_generation').where('id', '=', userId).executeTakeFirstOrThrow()).credential_generation);

/** Starts a new credential generation, as a password change elsewhere would. */
export const bumpGeneration = (userId: string) =>
  asOwner((db) => db.updateTable('users').set((eb) => ({ credential_generation: eb('credential_generation', '+', 1) })).where('id', '=', userId).execute());

/** Rows an actor left in identity.pending_events. */
export const pendingEventsOf = (actorUserId: string) =>
  asOwner(async (db) => (await db.selectFrom('pending_events').select('id').where('actor_user_id', '=', actorUserId).execute()).length);

/** Holds the account row as another transaction would (`for no key update`) until `end()` commits. */
export const holdAccount = (userId: string) => holding([['select id from identity.users where id = $1 for no key update', [userId]]]);

/** Whether no transaction holds the account row now. */
export const accountIsFree = (userId: string) =>
  asOwner(async (db) => (await db.selectFrom('users').select('id').where('id', '=', userId).forUpdate().skipLocked().executeTakeFirst()) !== undefined);

/** Moves the minting of the user's live enrollment link `minutes` into the past. */
export const ageEnrollLink = (userId: string, minutes: number) =>
  asOwner((db) =>
    db.updateTable('users').set({ enroll_token_until: sql<Date>`enroll_token_until - make_interval(mins => ${minutes})` }).where('id', '=', userId).execute(),
  );

/** Supabase Auth sessions of the user still open in the local stack. */
export async function supabaseSessions(userId: string): Promise<number> {
  const pool = new pg.Pool({ connectionString: urls.admin, max: 1 });
  try {
    const { rows } = await pool.query<{ n: number }>('select count(*)::int as n from auth.sessions where user_id = $1', [userId]);
    return rows[0]?.n ?? 0;
  } finally {
    await pool.end();
  }
}
