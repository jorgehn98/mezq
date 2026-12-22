import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

/**
 * The process-wide pool for the `mezq_app` role. Close it with `pool.end()`. A database that stops
 * answering never holds a slot, and the waiters behind it, forever: a connection attempt fails after
 * 5 s and a query after 60 s, the time it waits for a lock included. Legitimate ones take seconds.
 */
export function createPool(
  connectionString: string,
  options: Pick<pg.PoolConfig, 'connectionTimeoutMillis' | 'query_timeout'> = {},
): pg.Pool {
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000, query_timeout: 60_000, ...options });
  // The pool listens for errors on idle clients only. One that loses its connection while in use emits
  // 'error' too, which without a listener ends the process. There is nothing to do here: its query, or
  // the next one, rejects, and the pool drops the client on release.
  pool.on('connect', (client) => void client.on('error', () => undefined));
  // A query that times out is still running on its client, and Kysely releases that client as sound
  // when the query was a BEGIN or stood alone. Reused, the next statement would wait behind it, and
  // after a late BEGIN it would run in a transaction nobody commits. Ending the client here, before
  // the pool looks at it, makes the pool drop it. A statement that failed on its own may also get here
  // before the server's last message: its connection is dropped too, which only costs a reconnection.
  // `readyForQuery` is pg's own flag for a connection with nothing pending; it is not in its types.
  pool.on('release', (_error, client) => {
    if (!(client as pg.PoolClient & { readyForQuery: boolean }).readyForQuery) void (client as unknown as pg.Client).end();
  });
  return pool;
}

/**
 * A Kysely client bound to one schema: unqualified table names resolve inside it and its type only
 * knows that schema's generated tables, so a core cannot name another core's tables. Clients share
 * the pool; never call `destroy()` on one, because that ends the pool for all of them.
 */
export function schemaDb<DB>(pool: pg.Pool, schema: string): Kysely<DB> {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) }).withSchema(schema);
}
