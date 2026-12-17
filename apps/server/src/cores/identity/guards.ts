import { isIP } from 'node:net';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import { sha256Hex } from '../../kernel/hash.ts';

/**
 * Login guards (IDN-D5). Every attempt that checks a secret (password, TOTP, re-authentication,
 * the TOTP of a recovery) counts against two keys: the account (the SHA-256 of the normalized
 * email, whether or not an account has it, so known and unknown emails behave the same) and the
 * client network.
 *
 * - Account: consecutive failures, reset only by a complete success or an unlock. From the second
 *   failure each attempt waits 1, 2, 4 s; the fifth locks the account, and an email with five
 *   failures and no account answers exactly like a locked one. The attempt is counted before
 *   Auth is called (reserveAttempt) and handed back if the secret was right, so parallel requests
 *   cannot slip past the delays or the lock while one is waiting on Auth.
 * - Network: failures within 15 minutes of the previous one. Ten are free (offices share an IP),
 *   then 1, 2, 4… s up to 15 minutes. IPv6 counts per /64; a request without a client IP counts
 *   under one fixed `unknown` key.
 *
 * No row lock is held while Auth is called: each step is its own short transaction.
 */
export const LOCK_AFTER = 5;
const IP_FREE_FAILURES = 10;
const IP_WINDOW_MS = 15 * 60_000;
const MAX_DELAY_S = 15 * 60;

/** A refused attempt. Never says whether the account exists, is locked, or which secret was wrong. */
export type Refusal = { ok: false; error: 'invalid_credentials' } | { ok: false; error: 'too_many_attempts'; retryAfter: number };
export const INVALID: Refusal = { ok: false, error: 'invalid_credentials' };

export type GuardKind = 'account' | 'ip';

export interface Guard {
  key: string;
  kind: GuardKind;
  failures: number;
  lastFailureAt: Date | null;
}

/** An account attempt counted ahead of Auth's answer. */
export interface Reservation {
  key: string;
  /** The account's count with this attempt included. */
  failures: number;
  at: Date;
  previous: { failures: number; lastFailureAt: Date | null };
}

export const accountKey = (email: string) => `account:${sha256Hex(email)}`;

/** The eight groups of an IPv6 address, lowercase and without leading zeros. */
function ipv6Groups(ip: string): string[] {
  let text = ip.toLowerCase().replace(/%.*$/, '');
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail = ''] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === '' ? [] : tail.split(':');
  const fill = text.includes('::') ? Array<string>(8 - left.length - right.length).fill('0') : [];
  return [...left, ...fill, ...right].map((g) => g.replace(/^0+(?=.)/, ''));
}

/** The guard key of a client IP: IPv4 as is (also IPv4-mapped IPv6), IPv6 by its /64, no IP as `unknown`. */
export function ipGuardKey(ip: string | null): string {
  let network = 'unknown';
  if (ip !== null && isIP(ip) === 4) network = ip;
  else if (ip !== null && isIP(ip) === 6) {
    const groups = ipv6Groups(ip);
    const mapped = groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff';
    network = mapped
      ? [groups[6], groups[7]].flatMap((g) => [parseInt(g as string, 16) >> 8, parseInt(g as string, 16) & 255]).join('.')
      : `${groups.slice(0, 4).join(':')}::/64`;
  }
  return `ip:${sha256Hex(network)}`;
}

/** Seconds an attempt must wait after `failures` counted failures of a key. */
export function delaySeconds(kind: GuardKind, failures: number): number {
  const free = kind === 'account' ? 1 : IP_FREE_FAILURES;
  return failures <= free ? 0 : Math.min(2 ** (failures - free - 1), MAX_DELAY_S);
}

/** IP failures older than the window no longer count. */
function counted(guard: Guard, now: Date): number {
  if (guard.kind === 'ip' && guard.lastFailureAt && now.getTime() - guard.lastFailureAt.getTime() > IP_WINDOW_MS) return 0;
  return guard.failures;
}

/** Whole seconds until `guard` admits another attempt; 0 when it admits one now. */
export function retryAfter(guard: Guard, now: Date): number {
  const delay = delaySeconds(guard.kind, counted(guard, now));
  if (delay === 0 || !guard.lastFailureAt) return 0;
  const remaining = guard.lastFailureAt.getTime() + delay * 1000 - now.getTime();
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

/**
 * Admits one attempt on the account of `email` from `ip`, or refuses it: the account at the lock
 * threshold (generic refusal), or a guard still waiting. An admitted attempt is already counted on
 * the account (compare-and-set, so two parallel attempts never both pass on the same count); hand
 * it back with releaseAttempt when the secret turns out right or Auth could not answer.
 */
export function reserveAttempt(db: Kysely<IdentityDB>, email: string, ip: string | null, at: Date): Promise<{ ok: true; reservation: Reservation } | Refusal> {
  const keys = { account: accountKey(email), ip: ipGuardKey(ip) };
  return db.transaction().execute(async (trx) => {
    await trx
      .insertInto('login_guards')
      .values([{ key: keys.account }, { key: keys.ip }])
      .onConflict((oc) => oc.column('key').doNothing())
      .execute();
    const rows = await trx.selectFrom('login_guards').selectAll().where('key', 'in', [keys.account, keys.ip]).execute();
    const guard = (kind: GuardKind): Guard => {
      const row = rows.find((r) => r.key === keys[kind]) as (typeof rows)[number];
      return { key: row.key, kind, failures: row.failures, lastFailureAt: row.last_failure_at };
    };
    const account = guard('account');
    if (account.failures >= LOCK_AFTER) return INVALID;
    const wait = Math.max(retryAfter(account, at), retryAfter(guard('ip'), at));
    if (wait > 0) return { ok: false, error: 'too_many_attempts', retryAfter: wait };
    const reserved = await trx
      .updateTable('login_guards')
      .set({ failures: account.failures + 1, last_failure_at: at })
      .where('key', '=', account.key)
      .where('failures', '=', account.failures)
      .where((w) => (account.lastFailureAt ? w('last_failure_at', '=', account.lastFailureAt) : w('last_failure_at', 'is', null)))
      .executeTakeFirst();
    // Another attempt on this account was admitted first: this one waits like after a failure.
    if (reserved.numUpdatedRows === 0n) return { ok: false, error: 'too_many_attempts', retryAfter: 1 };
    return {
      ok: true,
      reservation: { key: account.key, failures: account.failures + 1, at, previous: { failures: account.failures, lastFailureAt: account.lastFailureAt } },
    };
  });
}

/** Hands back an attempt that did not fail: the count as it was, or one less if others moved it since. */
export async function releaseAttempt(trx: Transaction<IdentityDB>, r: Reservation): Promise<void> {
  const restored = await trx
    .updateTable('login_guards')
    .set({ failures: r.previous.failures, last_failure_at: r.previous.lastFailureAt })
    .where('key', '=', r.key)
    .where('failures', '=', r.failures)
    .where('last_failure_at', '=', r.at)
    .executeTakeFirst();
  if (restored.numUpdatedRows === 0n) {
    await trx.updateTable('login_guards').set({ failures: sql<number>`greatest(failures - 1, 0)` }).where('key', '=', r.key).execute();
  }
}

/** Counts one failure from the client network, in one statement: the window restarts the count. */
export async function countIpFailure(trx: Transaction<IdentityDB>, ip: string | null, at: Date): Promise<number> {
  const since = new Date(at.getTime() - IP_WINDOW_MS);
  const row = await trx
    .insertInto('login_guards')
    .values({ key: ipGuardKey(ip), failures: 1, last_failure_at: at })
    .onConflict((oc) =>
      oc.column('key').doUpdateSet({
        failures: sql<number>`case when login_guards.last_failure_at is null or login_guards.last_failure_at < ${since} then 1 else login_guards.failures + 1 end`,
        last_failure_at: at,
      }),
    )
    .returning('failures')
    .executeTakeFirstOrThrow();
  return row.failures;
}

/**
 * The per-account mutex: every transaction that changes one account's status, sessions or guard
 * takes the account's guard row first, so they all lock in one order (guard, user, sessions,
 * network guard, audit head) and cannot deadlock.
 */
export async function lockAccount(trx: Transaction<IdentityDB>, email: string): Promise<void> {
  const key = accountKey(email);
  await trx.insertInto('login_guards').values({ key }).onConflict((oc) => oc.column('key').doNothing()).execute();
  await trx.selectFrom('login_guards').select('key').where('key', '=', key).forUpdate().executeTakeFirstOrThrow();
}

/** Clears an account's consecutive failures (complete success, unlock, new account). */
export async function resetAccount(trx: Transaction<IdentityDB>, email: string): Promise<void> {
  await trx
    .insertInto('login_guards')
    .values({ key: accountKey(email), failures: 0 })
    .onConflict((oc) => oc.column('key').doUpdateSet({ failures: 0, last_failure_at: null }))
    .execute();
}