import type { HealthResponse, ReadinessResponse } from '@mezq/contracts';
import { Hono } from 'hono';
import type pg from 'pg';

// Longer than a healthy round trip through the pooler, shorter than Railway's healthcheck interval.
const READY_TIMEOUT_MS = 2_000;

// pg reads `query_timeout` per query too, though its types only declare it on the client config. On
// expiry the query fails, and the pool then discards that client and closes its connection, which
// ends the query on the server: the slot is freed, not left busy behind an abandoned promise.
const READY_QUERY: pg.QueryConfig & { query_timeout: number } = { text: 'select 1', query_timeout: READY_TIMEOUT_MS };

/** Resolves true when the database answers a trivial query in time on every pool. Never throws. */
function databaseAnswers(pools: pg.Pool[]): Promise<boolean> {
  return Promise.all(pools.map((pool) => pool.query(READY_QUERY))).then(
    () => true,
    () => false,
  );
}

/** `check`, or false once `ms` pass. */
async function within(check: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([check, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET /` is liveness: the process serves requests. `GET /ready` is readiness: the database
 * answers too, to the application's role and to the operator's: in production a pool gives no
 * connection until its role is verified (createPool), so a wrong one is never ready. Neither exposes
 * versions or error details.
 */
export function healthRoutes(pool: pg.Pool | undefined, operatorPool?: pg.Pool): Hono {
  const health = new Hono();
  health.use(async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  health.get('/', (c) => c.json<HealthResponse>({ status: 'ok' }));
  // Concurrent readiness requests share one check, so a hung database costs one slot of each pool at most.
  let check: Promise<boolean> | undefined;
  const ready = (db: pg.Pool) => (check ??= databaseAnswers(operatorPool ? [db, operatorPool] : [db]).finally(() => (check = undefined)));
  health.get('/ready', async (c) =>
    // Connecting is bounded by the pool (createPool) and may take longer; the answer does not wait.
    pool && (await within(ready(pool), READY_TIMEOUT_MS))
      ? c.json<ReadinessResponse>({ status: 'ok' })
      : c.json<ReadinessResponse>({ status: 'unavailable' }, 503),
  );
  return health;
}
