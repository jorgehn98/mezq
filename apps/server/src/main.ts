import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createAi, defaultBudgetFromEnv, organizationBudgets, organizationPseudonymTerms } from './cores/ai/index.ts';
import { createCases } from './cores/cases/index.ts';
import { createCorpus } from './cores/corpus/index.ts';
import { createDocuments } from './cores/documents/index.ts';
import { createExports } from './cores/exports/index.ts';
import { createEvaluations } from './cores/evaluations/index.ts';
import { authConfigFromEnv, createIdentity, loginFloorFromEnv } from './cores/identity/index.ts';
import { createOrganizations } from './cores/organizations/index.ts';
import { createReviews } from './cores/reviews/index.ts';
import { createApp, DEV_ORIGINS } from './http/app.ts';
import { jobHandlers } from './http/jobs.ts';
import { drainHttp } from './http/lifecycle.ts';
import { loadWebBuild } from './http/static.ts';
import { createPool } from './kernel/db.ts';
import { startJobWorker } from './kernel/jobs/worker.ts';
import type { Mailer } from './kernel/mail/mailer.ts';
import { createObjectStore } from './kernel/storage.ts';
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

// Every new organization's monthly AI budget (AI-D4): 50 USD unless set; an invalid value stops here.
const defaultBudgetMicroUsd = defaultBudgetFromEnv();

// Documents (decisions 0005 and 0014): Storage through its S3 protocol, with S3 keys that live only
// here, and clamd on the private network. All six go together; production needs them.
const DOCUMENT_VARS = ['MEZQ_S3_ENDPOINT', 'MEZQ_S3_REGION', 'MEZQ_S3_ACCESS_KEY_ID', 'MEZQ_S3_SECRET_ACCESS_KEY', 'MEZQ_CLAMD_HOST', 'MEZQ_CLAMD_PORT'] as const;
function documentsFromEnv() {
  const set = DOCUMENT_VARS.filter((name) => process.env[name]);
  if (set.length === 0) {
    if (production) throw new Error(`${DOCUMENT_VARS.join(', ')} are required in production`);
    return undefined;
  }
  if (set.length !== DOCUMENT_VARS.length) throw new Error(`${DOCUMENT_VARS.join(', ')} go together: set all of them or none`);
  const env = process.env as Record<(typeof DOCUMENT_VARS)[number], string>;
  const clamdPort = Number(env.MEZQ_CLAMD_PORT);
  if (!Number.isInteger(clamdPort) || clamdPort <= 0 || clamdPort > 65535) throw new Error('MEZQ_CLAMD_PORT must be a TCP port');
  return {
    store: createObjectStore({ endpoint: env.MEZQ_S3_ENDPOINT, region: env.MEZQ_S3_REGION, accessKeyId: env.MEZQ_S3_ACCESS_KEY_ID, secretAccessKey: env.MEZQ_S3_SECRET_ACCESS_KEY }),
    clamd: { host: env.MEZQ_CLAMD_HOST, port: clamdPort },
  };
}
const documentServices = documentsFromEnv();
// The OpenRouter key (decision 0006): without it, documents are extracted but their indexing fails
// visibly as indexing_unavailable, and «Retry» indexes them once the key is set (DOC-D9).
const openRouterKey = process.env.OPENROUTER_API_KEY || undefined;
if (!openRouterKey) console.warn('OPENROUTER_API_KEY not set: documents are not indexed (indexing_unavailable)');
const embedder = pool && openRouterKey ? createAi({ pool, apiKey: openRouterKey }) : undefined;
const documents = pool && documentServices ? createDocuments({ pool, ...documentServices, ai: embedder }) : undefined;
if (!documents) console.warn('MEZQ_S3_* or MEZQ_CLAMD_* not set: the library and its jobs are off');
// The regulatory corpus (CRP-D3) shares Storage and clamd with the library; without the OpenRouter key
// its versions fail indexing visibly and no release can be activated.
const corpus = pool && documentServices ? createCorpus({ pool, ...documentServices, ai: embedder }) : undefined;
const ai = pool ? { budgets: organizationBudgets(pool), defaultMicroUsd: defaultBudgetMicroUsd } : undefined;
// Deviation cases (decision 0015) link the library's versions; without the library there is nothing to link.
const cases = pool && documents ? createCases({ pool }) : undefined;
// Evaluations (decision 0016) need the cases. Without the OpenRouter key their reads still answer
// (the history, a result) and every request or rerun answers ai_unavailable (T23); no worker runs them.
const evaluations = pool && cases ? createEvaluations({ pool, ai: embedder }) : undefined;
if (!evaluations?.aiAvailable) console.warn('OPENROUTER_API_KEY or the library not set: evaluations cannot run');
// QA reviews (decision 0017) review the evaluations and sign with identity's re-authentication. Its
// routes arrive with T30.
const reviews = pool && evaluations && identity ? createReviews({ pool, identity }) : undefined;
if (!reviews) console.warn('the evaluations or the login are off: QA reviews are off');
// The PDF reports of approved QA reviews (EXP-D5): the exports core handles the notice reviews queues
// on approval (reviews.approved) and stores the PDFs in Storage, beside the library. Routes with T30.
const reports = pool && reviews && documentServices ? createExports({ pool, store: documentServices.store }) : undefined;
// The organizations' terms to pseudonymize (AI-D8), read and replaced by their administration.
const terms = pool ? organizationPseudonymTerms(pool) : undefined;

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
const worker = pool ? startJobWorker(pool, jobHandlers({ identity, organizations, documents, corpus, reports, mailer })) : undefined;
// Evaluations on a lane of their own: a run holds its worker for minutes (AI-D1), and the scans, the
// extraction and the mail never wait behind it.
const evaluationWorker = pool && evaluations?.aiAvailable ? startJobWorker(pool, evaluations.jobKinds()) : undefined;

const server = serve({ fetch: createApp({ web, pool, identity, organizations, origins, clientIpHeader, documents, ai, corpus, cases, evaluations, terms }).fetch, port }, (info) => {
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
  const [drained, workerOutcome, evaluationOutcome] = await Promise.all([
    drainHttp(server, SHUTDOWN_TIMEOUT_MS),
    worker?.stop(SHUTDOWN_TIMEOUT_MS) ?? 'stopped',
    // A run still dispatched at the deadline ends outcome_unknown on its next claim (SC-12).
    evaluationWorker?.stop(SHUTDOWN_TIMEOUT_MS) ?? 'stopped',
  ]);
  if (!drained) console.log('requests still running at the deadline were cut');
  // Outcome codes only: `released`, `release_lost` (another claim owned it) or `release_failed`.
  if (workerOutcome !== 'stopped') console.log(`job still running at the deadline: ${workerOutcome}`);
  if (evaluationOutcome !== 'stopped') console.log(`evaluation still running at the deadline: ${evaluationOutcome}`);
  await Promise.all([pool?.end(), operatorPool?.end()]);
  console.log('stopped');
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void shutdown(signal));
}
