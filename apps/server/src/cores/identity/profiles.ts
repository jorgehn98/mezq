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

export interface UserProfile extends UserName {
  locale: Locale;
  status: 'active' | 'locked' | 'deactivated';
}

/** Name and email of each id: the only columns mezq_operator may read (IDN-D15), so it works on both pools. */
export async function userNames<DB>(trx: Transaction<DB> | Kysely<DB>, ids: readonly string[]): Promise<Map<string, UserName>> {
  if (ids.length === 0) return new Map();
  const rows = await view(trx).selectFrom('users').select(['id', 'email', 'display_name']).where('id', 'in', [...ids]).execute();
  return new Map(rows.map((r) => [r.id, { id: r.id, email: r.email, displayName: r.display_name }]));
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

/** The id of the account with this email (compared as Auth stores it: trimmed, lowercase), if any. */
export async function userIdByEmail<DB>(trx: Transaction<DB> | Kysely<DB>, email: string): Promise<string | undefined> {
  const row = await view(trx).selectFrom('users').select('id').where('email', '=', email.trim().toLowerCase()).executeTakeFirst();
  return row?.id;
}