import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { errorCode } from './error-code.ts';

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/;

/**
 * Refuses a database URL that leaves this machine without checking the server's certificate and name:
 * pg connects in the clear, with no warning, unless the URL says otherwise. It judges the host pg would
 * use, which a query parameter can override. The error names the variable, never the URL. Returns
 * where the URL points, without its password, for a command to say which database it works on.
 */
export function assertVerifiedTls(connectionString: string, variable: string): string {
  let client: pg.Client;
  let modes: string[];
  try {
    // Reads the URL as a connection would, its sslrootcert file included.
    client = new pg.Client({ connectionString });
    modes = new URL(connectionString).searchParams.getAll('sslmode');
  } catch {
    throw new Error(`refusing ${variable}: it is not a valid database URL, or its sslrootcert file cannot be read`);
  }
  if (!LOOPBACK.test(client.host) && (modes.length !== 1 || modes[0] !== 'verify-full')) {
    throw new Error(`refusing ${variable}: a database outside this machine needs sslmode=verify-full`);
  }
  return `${client.user}@${client.host}:${client.port}/${client.database}`;
}

/** The role a pool must connect as, and the environment variable its URL came from. */
export interface ExpectedRole {
  role: 'mezq_app' | 'mezq_operator';
  variable: string;
}

/** The pool's URL names another role, or one that row level security does not stop. */
export class DatabaseRoleError extends Error {
  readonly code = 'wrong_database_role';
  constructor({ role, variable }: ExpectedRole) {
    super(`${variable} must connect as ${role}, without superuser or BYPASSRLS`);
    this.name = 'DatabaseRoleError';
  }
}

/**
 * Checks the role on the pool's first connection that works, before anyone uses it: with a role that
 * bypasses row level security every query would still answer, with every organization's rows. Until
 * the check passes the pool hands out no connection.
 */
function roleCheck(expected: ExpectedRole): pg.PoolConfig['verify'] {
  let verified = false;
  let reported = false;
  const query: pg.QueryConfig & { query_timeout: number } = {
    text: 'select current_user as role, rolsuper or rolbypassrls as bypass from pg_catalog.pg_roles where rolname = current_user',
    query_timeout: 5_000,
  };
  return (client, done) => {
    if (verified) return done();
    client
      .query<{ role: string; bypass: boolean }>(query)
      .then(({ rows: [found] }) => {
        verified = found?.role === expected.role && found.bypass === false;
        if (verified) return;
        const error = new DatabaseRoleError(expected);
        // Once: with the database down at start, this may be found long after it.
        if (!reported) console.error(error.message);
        reported = true;
        throw error;
      })
      .then(() => done(), (error: Error) => done(error));
  };
}

/**
 * The process-wide pool for the `mezq_app` role. Close it with `pool.end()`. A database that stops
 * answering never holds a slot, and the waiters behind it, forever: a connection attempt fails after
 * 5 s and a query after 60 s, the time it waits for a lock included. Legitimate ones take seconds.
 * TCP keep-alive notices a peer that vanished. The database's side of the same limits is the roles'
 * own (migration kernel__role_limits). With `expected`, the pool only ever gives connections of that role.
 */
export function createPool(
  connectionString: string,
  { expected, ...options }: Pick<pg.PoolConfig, 'connectionTimeoutMillis' | 'query_timeout'> & { expected?: ExpectedRole } = {},
): pg.Pool {
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000, query_timeout: 60_000, keepAlive: true, verify: expected && roleCheck(expected), ...options });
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
 * Opens the first connection of each pool, for its role check, before the server listens. A wrong role
 * throws; a database that does not answer is logged and left for later. It sends nothing else, so it
 * ends in 10 s at most (5 to connect, 5 for the check), however silent the database.
 */
export async function openPools(pools: readonly pg.Pool[]): Promise<void> {
  await Promise.all(
    pools.map(async (pool) => {
      try {
        (await pool.connect()).release();
      } catch (error) {
        if (error instanceof DatabaseRoleError) throw error;
        // pg's own deadlines carry no code, only a message; the rest (refused, certificate, password) do.
        const code = error instanceof Error && /timeout/i.test(error.message) ? 'database_timeout' : errorCode(error);
        console.error(`the database does not answer at start code=${code}: not ready until it does`);
      }
    }),
  );
}

/**
 * A Kysely client bound to one schema: unqualified table names resolve inside it and its type only
 * knows that schema's generated tables, so a core cannot name another core's tables. Clients share
 * the pool; never call `destroy()` on one, because that ends the pool for all of them.
 */
export function schemaDb<DB>(pool: pg.Pool, schema: string): Kysely<DB> {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) }).withSchema(schema);
}
