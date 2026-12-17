import type { Transaction } from 'kysely';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import { sha256Hex } from '../../kernel/hash.ts';

/**
 * Login guards (IDN-D5). Every attempt that checks a secret (password, TOTP, re-authentication)
 * counts against two keys: the account (the SHA-256 of the normalized email, whether or not an
 * account has it, so known and unknown emails behave the same) and the client IP.
 *
 * - Account: consecutive failures, reset only by a complete success or an unlock. From the second
 *   failure each attempt waits 1, 2, 4 s; the fifth locks the account, and an email with five
 *   failures and no account answers exactly like a locked one.
 * - IP: failures within 15 minutes of the previous one. Ten are free (offices share an IP), then
 *   1, 2, 4… s up to 15 minutes.
 */
export const LOCK_AFTER = 5;
const IP_FREE_FAILURES = 10;
const IP_WINDOW_MS = 15 * 60_000;
const MAX_DELAY_S = 15 * 60;

export type GuardKind = 'account' | 'ip';

export interface Guard {
  key: string;
  kind: GuardKind;
  failures: number;
  lastFailureAt: Date | null;
}

export const accountKey = (email: string) => `account:${sha256Hex(email)}`;
const ipKey = (ip: string) => `ip:${sha256Hex(ip)}`;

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

const toGuard = (kind: GuardKind, row: { key: string; failures: number; last_failure_at: Date | null }): Guard => ({
  key: row.key,
  kind,
  failures: row.failures,
  lastFailureAt: row.last_failure_at,
});

/**
 * The guards of one attempt. The account row stays locked until `trx` ends, so attempts on one
 * account run one at a time and the fifth failure is counted exactly once.
 */
export async function lockGuards(trx: Transaction<IdentityDB>, email: string, ip: string | null): Promise<Guard[]> {
  const keys: [GuardKind, string][] = [['account', accountKey(email)]];
  if (ip) keys.push(['ip', ipKey(ip)]);
  await trx
    .insertInto('login_guards')
    .values(keys.map(([, key]) => ({ key })))
    .onConflict((oc) => oc.column('key').doNothing())
    .execute();
  const [[, account], ...rest] = keys as [[GuardKind, string], ...[GuardKind, string][]];
  const guards = [toGuard('account', await trx.selectFrom('login_guards').selectAll().where('key', '=', account).forUpdate().executeTakeFirstOrThrow())];
  for (const [kind, key] of rest) {
    guards.push(toGuard(kind, await trx.selectFrom('login_guards').selectAll().where('key', '=', key).executeTakeFirstOrThrow()));
  }
  return guards;
}

/** Counts one failure on each guard and returns the account's new count of consecutive failures. */
export async function countFailure(trx: Transaction<IdentityDB>, guards: Guard[], now: Date): Promise<number> {
  let accountFailures = 0;
  for (const guard of guards) {
    const failures = counted(guard, now) + 1;
    await trx.updateTable('login_guards').set({ failures, last_failure_at: now }).where('key', '=', guard.key).execute();
    if (guard.kind === 'account') accountFailures = failures;
  }
  return accountFailures;
}

/** Clears an account's consecutive failures (complete success, unlock, new account). */
export async function resetAccount(trx: Transaction<IdentityDB>, email: string): Promise<void> {
  await trx
    .insertInto('login_guards')
    .values({ key: accountKey(email), failures: 0 })
    .onConflict((oc) => oc.column('key').doUpdateSet({ failures: 0, last_failure_at: null }))
    .execute();
}