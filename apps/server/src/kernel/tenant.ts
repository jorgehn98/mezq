import { sql, type Kysely, type Transaction } from 'kysely';

/**
 * The row level security predicate of every tenant table. Migrations repeat it verbatim; code that
 * needs it (the test probe table) takes it from here, the only module allowed to name app.org_id.
 */
export const TENANT_PREDICATE = "organization_id = nullif(current_setting('app.org_id', true), '')::uuid";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, name: string): void {
  if (!UUID.test(value)) throw new TypeError(`${name} must be a UUID`);
}

/**
 * Runs `fn` in a transaction scoped to one user, before any organization is chosen: policies that
 * compare a row's user with `app.user_id` (the user's own memberships and profile) see it, and
 * tenant policies, with no `app.org_id`, return no rows.
 */
export function withUser<DB, T>(db: Kysely<DB>, userId: string, fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
  assertUuid(userId, 'userId');
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.user_id', ${userId}, true)`.execute(trx);
    return fn(trx);
  });
}

/**
 * Runs `fn` in a transaction scoped to one organization and the user acting in it; `null` is the
 * system acting on its own (a job). RLS policies compare `organization_id` with `app.org_id`;
 * `set_config(..., true)` makes both values transaction-local, so they are cleared on commit or
 * rollback and never reach the next user of a pooled connection (verified through the
 * transaction-mode pooler). Without this wrapper the settings are empty and policies return no rows.
 *
 * With `snapshot`, the transaction is REPEATABLE READ and read only: every statement sees the same
 * snapshot, taken at the first one, so a read made of several statements never mixes what a
 * concurrent command committed in between (REV-D6). It cannot write or take row locks (`for share`).
 */
export function withTenant<DB, T>(
  db: Kysely<DB>,
  organizationId: string,
  userId: string | null,
  fn: (trx: Transaction<DB>) => Promise<T>,
  options: { snapshot?: boolean } = {},
): Promise<T> {
  assertUuid(organizationId, 'organizationId');
  if (userId !== null) assertUuid(userId, 'userId');
  const builder = options.snapshot ? db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only') : db.transaction();
  return builder.execute(async (trx) => {
    await sql`select set_config('app.org_id', ${organizationId}, true), set_config('app.user_id', ${userId ?? ''}, true)`.execute(
      trx,
    );
    return fn(trx);
  });
}

/**
 * Runs `fn` in the platform's scope: no organization, and the marker `app.platform` that lets the
 * platform's policies (the regulatory corpus, KNW-D1) accept a user, `actorUserId` (an operator
 * acting), or null for the system. Without the marker a scope with a user is never the platform's:
 * withUser() reads the corpus but cannot write it. Transaction-local, like withTenant().
 */
export function withPlatform<DB, T>(db: Kysely<DB>, actorUserId: string | null, fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
  if (actorUserId !== null) assertUuid(actorUserId, 'actorUserId');
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.platform', 'on', true), set_config('app.user_id', ${actorUserId ?? ''}, true)`.execute(trx);
    return fn(trx);
  });
}
