import type { Kysely, Transaction } from 'kysely';
import type { DB as IdentityDB } from '../../kernel/db/types/identity.ts';
import type { Locale } from './mail.ts';

/**
 * Reads of identity.users for the organizations core, inside the caller's transaction: same
 * connection, seen through the identity schema. identity.users is outside row level security
 * (IDN-D3), so these read any id they are given; callers pass only the users they may show (the
 * members and invitees of an organization in scope).
 */
const view = <DB>(trx: Transaction<DB> | Kysely<DB>) => (trx as unknown as Kysely<IdentityDB>).withoutPlugins().withSchema('identity');

export interface UserName {
  id: string;
  email: string;
  displayName: string;
}

/** What the operator console sees of an account (IDN-D15): its name, email and status. */
export interface UserAccount extends UserName {
  status: 'active' | 'locked' | 'deactivated';
}

export interface UserProfile extends UserName {
  locale: Locale;
  status: 'active' | 'locked' | 'deactivated';
}

/** Name, email and account status of each id: every column mezq_operator may read (IDN-D15), so it works on both pools. */
export async function userAccounts<DB>(trx: Transaction<DB> | Kysely<DB>, ids: readonly string[]): Promise<Map<string, UserAccount>> {
  if (ids.length === 0) return new Map();
  const rows = await view(trx).selectFrom('users').select(['id', 'email', 'display_name', 'status']).where('id', 'in', [...ids]).execute();
  return new Map(rows.map((r) => [r.id, { id: r.id, email: r.email, displayName: r.display_name, status: r.status as UserAccount['status'] }]));
}

/** Name, email, locale and account status of each id (mezq_app). */
export async function userProfiles<DB>(trx: Transaction<DB> | Kysely<DB>, ids: readonly string[]): Promise<Map<string, UserProfile>> {
  if (ids.length === 0) return new Map();
  const rows = await view(trx).selectFrom('users').select(['id', 'email', 'display_name', 'locale', 'status']).where('id', 'in', [...ids]).execute();
  return new Map(
    rows.map((r) => [
      r.id,
      { id: r.id, email: r.email, displayName: r.display_name, locale: r.locale as Locale, status: r.status as UserProfile['status'] },
    ]),
  );
}

/** What an account can do now: its status, and whether it is a platform operator's. */
export interface AccountStanding {
  status: UserAccount['status'];
  operator: boolean;
}

/**
 * The standing of each account, for whoever decides if its owner may act (ORG-D2, IDN-D10). With `hold`
 * its row stays share-locked until the caller's transaction ends, always in one order: a lock, a
 * deactivation, and a grant or a withdrawal of the operator role take that row first, so they are waited
 * for or wait. A membership and the operator role exclude each other through it too (ORG-D8).
 */
export async function accountStandings<DB>(trx: Transaction<DB>, ids: readonly string[], hold: boolean): Promise<Map<string, AccountStanding>> {
  if (ids.length === 0) return new Map();
  let query = view(trx).selectFrom('users').select(['id', 'status']).where('id', 'in', [...ids]).orderBy('id');
  if (hold) query = query.forShare();
  const accounts = await query.execute();
  // Another statement: it sees what a change waited for above left.
  const operators = new Set((await view(trx).selectFrom('platform_operators').select('user_id').where('user_id', 'in', [...ids]).execute()).map((o) => o.user_id));
  return new Map(accounts.map((a) => [a.id, { status: a.status as UserAccount['status'], operator: operators.has(a.id) }]));
}

/**
 * Whether the operator who runs a command still is one and can act, their account held to its end (IDN-D10):
 * a withdrawal, a deactivation or a lock in course is waited for. For the commands on the platform's own
 * things, which belong to no organization; those on one ask the organizations core (ORG-D2).
 */
export async function operatorMayAct<DB>(trx: Transaction<DB>, userId: string): Promise<boolean> {
  const standing = (await accountStandings(trx, [userId], true)).get(userId);
  return standing?.status === 'active' && standing.operator;
}

/**
 * Locks two accounts for a command of the first's owner on the second, always in one order, so two
 * operators who act on each other never wait in a circle.
 */
export async function lockAccounts<DB>(trx: Transaction<DB>, ids: readonly [string, string]): Promise<void> {
  await view(trx).selectFrom('users').select('id').where('id', 'in', [...ids]).orderBy('id').forUpdate().execute();
}

/**
 * The platform operators whose account is active, to write to them (ORG-D7), read with the operator
 * pool, as the rest of the console's reads.
 */
export async function operatorProfiles<DB>(operatorDb: Kysely<DB>): Promise<UserAccount[]> {
  const ids = (await view(operatorDb).selectFrom('platform_operators').select('user_id').execute()).map((o) => o.user_id);
  return [...(await userAccounts(operatorDb, ids)).values()].filter((o) => o.status === 'active');
}

/**
 * Whether the credentials verifyCredentials checked still stand (IDN-D19), inside the signature's
 * transaction: the account is active and its credential generation is still `credentialGeneration`,
 * the one verifyCredentials returned. A lock, a password change, a recovery, an MFA reset or an
 * unlock raise the generation (IDN-D12). Read without a row lock, so the lock order of IDN-D13 does
 * not change; a deactivation committing at the same instant is the race of any command a session
 * authorizes.
 */
export async function signerStillValid<DB>(trx: Transaction<DB>, userId: string, credentialGeneration: number): Promise<boolean> {
  const row = await view(trx).selectFrom('users').select(['status', 'credential_generation']).where('id', '=', userId).executeTakeFirst();
  return row?.status === 'active' && row.credential_generation === credentialGeneration;
}

/** The id of the account with this email (compared as Auth stores it: trimmed, lowercase), if any. */
export async function userIdByEmail<DB>(trx: Transaction<DB> | Kysely<DB>, email: string): Promise<string | undefined> {
  const row = await view(trx).selectFrom('users').select('id').where('email', '=', email.trim().toLowerCase()).executeTakeFirst();
  return row?.id;
}