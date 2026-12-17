import { sql, type Kysely, type Transaction } from 'kysely';

/**
 * The row level security predicate of every tenant table. Migrations repeat it verbatim; code that
 * needs it (the test probe table) takes it from here, the only module allowed to name app.org_id.
 */
export const TENANT_PREDICATE = "organization_id = nullif(current_setting('app.org_id', true), '')::uuid";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in a transaction scoped to one organization. RLS policies compare `organization_id`
 * with `app.org_id`; `set_config(..., true)` makes the value transaction-local, so it is cleared on
 * commit or rollback and never reaches the next user of a pooled connection (verified through the
 * transaction-mode pooler). Without this wrapper the setting is empty and policies return no rows.
 */
export function withTenant<DB, T>(
  db: Kysely<DB>,
  organizationId: string,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  if (!UUID.test(organizationId)) throw new TypeError('organizationId must be a UUID');
  return db.transaction().execute(async (trx) => {
    await sql`select set_config('app.org_id', ${organizationId}, true)`.execute(trx);
    return fn(trx);
  });
}
