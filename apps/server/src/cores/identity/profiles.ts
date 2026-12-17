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

/**
 * Whether the user is a platform operator, holding their account row until the caller's transaction
 * ends: a membership and the operator role exclude each other (ORG-D8), and grantOperator takes the
 * same lock, so an acceptance and a grant of one account never both commit. Within a scope of that
 * user (row level security on the operator list).
 */
export async function lockOperatorRole<DB>(trx: Transaction<DB>, userId: string): Promise<boolean> {
  const db = view(trx);
  await db.selectFrom('users').select('id').where('id', '=', userId).forNoKeyUpdate().executeTakeFirst();
  return (await db.selectFrom('platform_operators').select('user_id').where('user_id', '=', userId).executeTakeFirst()) !== undefined;
}

/** The id of the account with this email (compared as Auth stores it: trimmed, lowercase), if any. */
export async function userIdByEmail<DB>(trx: Transaction<DB> | Kysely<DB>, email: string): Promise<string | undefined> {
  const row = await view(trx).selectFrom('users').select('id').where('email', '=', email.trim().toLowerCase()).executeTakeFirst();
  return row?.id;
}