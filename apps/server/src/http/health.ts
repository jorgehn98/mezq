import type { HealthResponse, ReadinessResponse } from '@mezq/contracts';
import { Hono } from 'hono';
import type pg from 'pg';

// Longer than a healthy round trip through the pooler, shorter than Railway's healthcheck interval.
const READY_TIMEOUT_MS = 2_000;

/** Resolves true when the database answers a trivial query in time. Never throws. */
async function databaseAnswers(pool: pg.Pool): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
  });
  const query = pool.query('select 1').then(
    () => true,
    () => false,
  );
  try {
    return await Promise.race([query, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET /` is liveness: the process serves requests. `GET /ready` is readiness: the database
 * answers too. Neither exposes versions or error details.
 */
export function healthRoutes(pool: pg.Pool | undefined): Hono {
  const health = new Hono();
  health.use(async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  health.get('/', (c) => c.json<HealthResponse>({ status: 'ok' }));
  health.get('/ready', async (c) =>
    pool && (await databaseAnswers(pool))
      ? c.json<ReadinessResponse>({ status: 'ok' })
      : c.json<ReadinessResponse>({ status: 'unavailable' }, 503),
  );
  return health;
}
