import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from './http/app.ts';
import { drainHttp } from './http/lifecycle.ts';
import { loadWebBuild } from './http/static.ts';
import { createPool } from './kernel/db.ts';
import { startJobWorker, type JobHandler } from './kernel/jobs/worker.ts';

const production = process.env.NODE_ENV === 'production';

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port <= 0) throw new Error('PORT must be a positive integer');

// Railway sends SIGKILL `drainingSeconds` (railway.json: 30) after SIGTERM. Requests and the job in
// flight get this long to finish; the hard exit below fires before Railway's kill.
const SHUTDOWN_TIMEOUT_MS = 20_000;
const HARD_EXIT_MS = 25_000;

// `pnpm build` writes the web app here. During `pnpm dev` Vite serves it instead.
const webRoot = fileURLToPath(new URL('../../web/dist/client', import.meta.url));
if (!existsSync(webRoot)) {
  if (production) throw new Error('web build not found at apps/web/dist/client');
  console.warn('web build not found (run pnpm build): serving /api only');
}
const web = existsSync(webRoot) ? loadWebBuild(webRoot) : undefined;

// The production connection for the `mezq_app` role. Tests use their own local URLs.
const databaseUrl = process.env.MEZQ_APP_DATABASE_URL;
if (!databaseUrl) {
  if (production) throw new Error('MEZQ_APP_DATABASE_URL is required in production');
  console.warn('MEZQ_APP_DATABASE_URL not set: no job worker, and readiness reports the database as unavailable');
}
const pool = databaseUrl ? createPool(databaseUrl) : undefined;
// An idle client that loses its connection emits 'error' on the pool; unhandled, it would end the
// process. Log the code only: driver messages can quote values.
pool?.on('error', (error) => {
  console.error(`database pool error code=${'code' in error ? String(error.code) : 'unknown'}`);
});

// Job kinds and their handlers. Each core adds its own as it is born; until then the worker idles
// without querying the database.
const jobHandlers: Record<string, JobHandler> = {};
const worker = pool ? startJobWorker(pool, jobHandlers) : undefined;

const server = serve({ fetch: createApp({ web, pool }).fetch, port }, (info) => {
  console.log(`mezq server listening on :${info.port}`);
}) as Server;

let stopping = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received: draining`);
  setTimeout(() => {
    console.error('shutdown deadline passed: exiting');
    process.exit(1);
  }, HARD_EXIT_MS).unref();
  // A job still running at the deadline is released, so another instance can take it at once.
  const [drained, workerOutcome] = await Promise.all([
    drainHttp(server, SHUTDOWN_TIMEOUT_MS),
    worker?.stop(SHUTDOWN_TIMEOUT_MS) ?? 'stopped',
  ]);
  if (!drained) console.log('requests still running at the deadline were cut');
  // Outcome codes only: `released`, `release_lost` (another claim owned it) or `release_failed`.
  if (workerOutcome !== 'stopped') console.log(`job still running at the deadline: ${workerOutcome}`);
  await pool?.end();
  console.log('stopped');
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void shutdown(signal));
}
