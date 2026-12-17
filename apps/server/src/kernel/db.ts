import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

/** The process-wide pool for the `mezq_app` role. Close it with `pool.end()`. */
export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString });
}

/**
 * A Kysely client bound to one schema: unqualified table names resolve inside it and its type only
 * knows that schema's generated tables, so a core cannot name another core's tables. Clients share
 * the pool; never call `destroy()` on one, because that ends the pool for all of them.
 */
export function schemaDb<DB>(pool: pg.Pool, schema: string): Kysely<DB> {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) }).withSchema(schema);
}
