import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { authConfigFromEnv, createIdentity, loginFloorFromEnv } from './cores/identity/index.ts';
import { createOrganizations } from './cores/organizations/index.ts';
import { createApp, DEV_ORIGINS } from './http/app.ts';
import { drainHttp } from './http/lifecycle.ts';
import { loadWebBuild } from './http/static.ts';
import { createPool } from './kernel/db.ts';
import { startJobWorker, type JobHandler } from './kernel/jobs/worker.ts';
import type { Mailer } from './kernel/mail/mailer.ts';
import { mailpitMailer } from './kernel/mail/mailpit.ts';
import { scalewayMailer } from './kernel/mail/scaleway.ts';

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

// The operator console's reads use the mezq_operator role, which sees organizations' metadata and
// users' names and emails only (ORG-D8). Without it the console and the organization routes are off.
const operatorUrl = process.env.MEZQ_OPERATOR_DATABASE_URL;
if (production && !operatorUrl) throw new Error('MEZQ_OPERATOR_DATABASE_URL is required in production');
const operatorPool = operatorUrl ? createPool(operatorUrl) : undefined;
operatorPool?.on('error', (error) => {
  console.error(`operator pool error code=${'code' in error ? String(error.code) : 'unknown'}`);
});

// The origins Mezq is served on (comma-separated); state-changing requests must come from one of
// them, and recovery links point at the first.
const origins = process.env.MEZQ_PUBLIC_ORIGIN?.split(',').map((o) => o.trim()).filter(Boolean) ?? (production ? [] : DEV_ORIGINS);
if (origins.length === 0) throw new Error('MEZQ_PUBLIC_ORIGIN is required in production');
// Behind Railway's edge the socket address is the proxy's: X-Real-IP carries the client's.
const clientIpHeader = process.env.MEZQ_CLIENT_IP_HEADER || undefined;
if (production && !clientIpHeader) throw new Error('MEZQ_CLIENT_IP_HEADER is required in production');

// Supabase Auth (SUPABASE_URL, SUPABASE_SECRET_KEY): only the identity core ever holds the key.
const authConfig = authConfigFromEnv();
if (production && !authConfig) throw new Error('SUPABASE_URL and SUPABASE_SECRET_KEY are required in production');
if (!authConfig) console.warn('SUPABASE_URL or SUPABASE_SECRET_KEY not set: no login, and every route behind a session is off');
// Minimum duration of a refused login answer; set it above Auth's p95 in each environment (IDN-D5).
const failureFloorMs = loginFloorFromEnv();
const identity = pool && authConfig ? createIdentity({ pool, auth: authConfig, publicOrigin: origins[0] as string, failureFloorMs }) : undefined;
const organizations = identity && pool && operatorPool ? createOrganizations({ pool, operatorPool, publicOrigin: origins[0] as string }) : undefined;
if (identity && !organizations) console.warn('MEZQ_OPERATOR_DATABASE_URL not set: the organization routes and the operator console are off');

const mailFrom = { email: process.env.MEZQ_MAIL_FROM ?? 'no-reply@mezq.test', name: 'Mezq' };
function createMailer(): Mailer | undefined {
  const { SCW_SECRET_KEY, SCW_PROJECT_ID, MEZQ_MAILPIT_URL } = process.env;
  if (production) {
    if (!SCW_SECRET_KEY || !SCW_PROJECT_ID || !process.env.MEZQ_MAIL_FROM) {
      throw new Error('SCW_SECRET_KEY, SCW_PROJECT_ID and MEZQ_MAIL_FROM are required in production');
    }
    return scalewayMailer({ secretKey: SCW_SECRET_KEY, projectId: SCW_PROJECT_ID, from: mailFrom });
  }
  return MEZQ_MAILPIT_URL ? mailpitMailer({ url: MEZQ_MAILPIT_URL, from: mailFrom }) : undefined;
}
const mailer = createMailer();
if (!mailer) console.warn('MEZQ_MAILPIT_URL not set: mail jobs stay queued');

// Job kinds and their handlers, one set per core. A kind without a handler stays queued.
const jobHandlers: Record<string, JobHandler> = {
  ...(identity && mailer ? identity.jobHandlers(mailer) : {}),
  // Without a mailer the organizations' mail jobs wait, but access events are still copied.
  ...(organizations ? organizations.jobHandlers(mailer) : {}),
};
const worker = pool ? startJobWorker(pool, jobHandlers) : undefined;

const server = serve({ fetch: createApp({ web, pool, identity, organizations, origins, clientIpHeader }).fetch, port }, (info) => {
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
  await Promise.all([pool?.end(), operatorPool?.end()]);
  console.log('stopped');
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void shutdown(signal));
}
