import { isIP } from 'node:net';
import { sql, type Kysely } from 'kysely';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import { sha256Hex } from '../../kernel/hash.ts';

/**
 * The login throttle (IDN-D5): what a caller can observe. Every refused login answer (a wrong
 * secret, an unknown or locked account, an Auth incident, a busy account) counts against two
 * keys, the email (the SHA-256 of the normalized email, whether or not an account has it) and the
 * client network, so known and unknown emails answer alike even while Auth is down.
 *
 * - Email: from the second refusal each attempt waits 1, 2, 4… s, up to 15 minutes.
 * - Network: ten refusals are free (offices share an IP), then 1, 2, 4… s up to 15 minutes. IPv6
 *   counts per /64; a request without a client IP counts under one fixed `unknown` key.
 * - Both forget refusals once 15 minutes pass without another one; a complete login clears the email.
 * - An attempt is counted before it starts, by the statement that checks the guard (`admit`), so a
 *   burst sent together never passes on the same count; one that does not end refused gives its count
 *   back (`release`). A process that dies in between leaves one refusal too many, for 15 minutes.
 * - A recovery link nobody has counts on a network key of its own (`recoveryGuards`), so old links
 *   opened from an office never delay its sign-ins.
 *
 * Locking an account is a different count, kept on identity.users (failed_attempts): only wrong
 * secrets that Auth confirmed.
 */
export const LOCK_AFTER = 5;
const FREE_REFUSALS = { account: 1, ip: 10 } as const;
const WINDOW_MS = 15 * 60_000;
const MAX_DELAY_S = 15 * 60;

/** A refused attempt. Never says whether the account exists, is locked, or which secret was wrong. */
export type Refusal = { ok: false; error: 'invalid_credentials' } | { ok: false; error: 'too_many_attempts'; retryAfter: number };
export const INVALID: Refusal = { ok: false, error: 'invalid_credentials' };

type GuardKind = 'account' | 'ip';

export interface Guard {
  kind: GuardKind;
  failures: number;
  lastFailureAt: Date | null;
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

/** The guard key of a client IP: IPv4 as is (also IPv4-mapped IPv6), IPv6 by its /64, no IP as `unknown`; `purpose` keeps a count of its own. */
export function ipGuardKey(ip: string | null, purpose: '' | 'recovery:' = ''): string {
  let network = 'unknown';
  if (ip !== null && isIP(ip) === 4) network = ip;
  else if (ip !== null && isIP(ip) === 6) {
    const groups = ipv6Groups(ip);
    const mapped = groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff';
    network = mapped
      ? [groups[6], groups[7]].flatMap((g) => [parseInt(g as string, 16) >> 8, parseInt(g as string, 16) & 255]).join('.')
      : `${groups.slice(0, 4).join(':')}::/64`;
  }
  return `ip:${sha256Hex(purpose + network)}`;
}

/** Seconds an attempt must wait after `failures` counted refusals of a key. */
export function delaySeconds(kind: GuardKind, failures: number): number {
  const free = FREE_REFUSALS[kind];
  return failures <= free ? 0 : Math.min(2 ** (failures - free - 1), MAX_DELAY_S);
}

/** Refusals older than the window no longer count. */
function counted(guard: Guard, now: Date): number {
  if (guard.lastFailureAt && now.getTime() - guard.lastFailureAt.getTime() > WINDOW_MS) return 0;
  return guard.failures;
}

/** Whole seconds until `guard` admits another attempt; 0 when it admits one now. */
export function retryAfter(guard: Guard, now: Date): number {
  const delay = delaySeconds(guard.kind, counted(guard, now));
  if (delay === 0 || !guard.lastFailureAt) return 0;
  const remaining = guard.lastFailureAt.getTime() + delay * 1000 - now.getTime();
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

interface GuardRef {
  kind: GuardKind;
  key: string;
}

/** The guards of a sign-in step or a re-authentication: the network's and the email's. */
export const loginGuards = (email: string, ip: string | null): GuardRef[] => [
  { kind: 'ip', key: ipGuardKey(ip) },
  { kind: 'account', key: accountKey(email) },
];
/** The guard of an unknown recovery link, which identifies no account. */
export const recoveryGuards = (ip: string | null): GuardRef[] => [{ kind: 'ip', key: ipGuardKey(ip, 'recovery:') }];

/** An attempt already counted: when, and what each guard said before, to give the count back. */
export interface Attempt {
  at: Date;
  taken: { key: string; previous: Date | null }[];
}

/**
 * Counts an attempt on every guard before it starts, or answers the seconds to wait, uncounted, when
 * one of them must still wait. The rule lives in retryAfter; the statement that counts holds only
 * while the guard is still the one it was decided on, and a guard another attempt changed meanwhile is
 * read again, so of a burst sent together each attempt sees the count of those before it.
 */
export async function admit(db: Kysely<IdentityDB>, guards: readonly GuardRef[], at: Date): Promise<Attempt | { wait: number }> {
  const attempt: Attempt = { at, taken: [] };
  for (const { kind, key } of guards) {
    for (;;) {
      const row = await db.selectFrom('login_guards').select(['failures', 'last_failure_at']).where('key', '=', key).executeTakeFirst();
      const guard: Guard = { kind, failures: row?.failures ?? 0, lastFailureAt: row?.last_failure_at ?? null };
      const wait = retryAfter(guard, at);
      if (wait > 0) {
        await release(db, attempt);
        return { wait };
      }
      const failures = counted(guard, at) + 1;
      const taken = row
        ? await db
            .updateTable('login_guards')
            .set({ failures, last_failure_at: at })
            .where('key', '=', key)
            .where('failures', '=', guard.failures)
            .where('last_failure_at', guard.lastFailureAt ? '=' : 'is', guard.lastFailureAt)
            .returning('key')
            .executeTakeFirst()
        : await db.insertInto('login_guards').values({ key, failures, last_failure_at: at }).onConflict((oc) => oc.column('key').doNothing()).returning('key').executeTakeFirst();
      if (!taken) continue;
      attempt.taken.push({ key, previous: guard.lastFailureAt });
      break;
    }
  }
  return attempt;
}

/** The attempt was not refused: its count goes back, and the time of the last refusal unless another attempt set a later one. */
export async function release(db: Kysely<IdentityDB>, attempt: Attempt): Promise<void> {
  for (const { key, previous } of attempt.taken) {
    await db
      .updateTable('login_guards')
      .set({
        failures: sql<number>`greatest(failures - 1, 0)`,
        last_failure_at: sql<Date | null>`case when last_failure_at = ${attempt.at}::timestamptz then ${previous}::timestamptz else last_failure_at end`,
      })
      .where('key', '=', key)
      .execute();
  }
}

/** The attempt was refused at `at`: its count stands, and the wait runs from this answer. */
export async function refusedAt(db: Kysely<IdentityDB>, attempt: Attempt, at: Date): Promise<void> {
  await db.updateTable('login_guards').set({ last_failure_at: at }).where('key', 'in', attempt.taken.map((t) => t.key)).execute();
}
/** Counts a refused secret outside a counted attempt (a recovery's TOTP code) on the email and on the network. */
export async function countRefusal(db: Kysely<IdentityDB>, email: string, ip: string | null, at: Date): Promise<void> {
  const since = new Date(at.getTime() - WINDOW_MS);
  await db
    .insertInto('login_guards')
    .values(loginGuards(email, ip).map(({ key }) => ({ key, failures: 1, last_failure_at: at })))
    .onConflict((oc) =>
      oc.column('key').doUpdateSet({
        failures: sql<number>`case when login_guards.last_failure_at is null or login_guards.last_failure_at < ${since} then 1 else login_guards.failures + 1 end`,
        last_failure_at: at,
      }),
    )
    .execute();
}

/** Clears the email's refusals (a complete login, an unlock, a new account). */
export async function clearRefusals(db: Pick<Kysely<IdentityDB>, 'insertInto'>, email: string): Promise<void> {
  await db
    .insertInto('login_guards')
    .values({ key: accountKey(email), failures: 0 })
    .onConflict((oc) => oc.column('key').doUpdateSet({ failures: 0, last_failure_at: null }))
    .execute();
}
