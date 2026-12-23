// Builds the production image and checks that it starts, serves and stops as Railway needs
// (docs/guides/deploy.md). Needs Docker and the local stack (`pnpm db:start`).
//
//   pnpm test:image
//
// The container gets an empty database of its own, dropped at the end: its job worker runs in
// production mode, and on the shared database it would take the jobs left there. Every value is
// the local stack's or made up, and the mail provider's host resolves to this machine.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { SYNTHETIC_CASES } from '../apps/server/src/cores/cases/rules/fixtures.ts';
import { createPool } from '../apps/server/src/kernel/db.ts';
import { ASSERT_MEZQ_DATABASE, assertLocalDatabaseUrl, localAuth, localStorageConfig, localUrls } from '../apps/server/src/kernel/testing/local-db.ts';

const PORT = 3199;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const id = randomUUID().replaceAll('-', '');
const image = `mezq-image-test:${id}`;
const container = `mezq-image-test-${id}`;
const database = `mezq_image_${id}`;

/** Runs docker and returns its output; a failure throws with its message. */
function docker(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr?.trim()}`);
  return result.stdout.trim();
}

/** Builds the image. Not synchronous: it takes minutes, and an interruption must still clean up. */
async function build() {
  const [code] = await once(spawn('docker', ['build', '--tag', image, '.'], { stdio: 'inherit' }), 'close');
  if (code !== 0) throw new Error('docker build failed');
}

const on = (url) => {
  const target = new URL(url);
  target.pathname = `/${database}`;
  return assertLocalDatabaseUrl(target.href);
};

const urls = localUrls();
const auth = localAuth();
const s3 = localStorageConfig();
const env = {
  PORT: String(PORT),
  MEZQ_APP_DATABASE_URL: on(urls.app),
  MEZQ_OPERATOR_DATABASE_URL: on(urls.operator),
  MEZQ_PUBLIC_ORIGIN: ORIGIN,
  MEZQ_CLIENT_IP_HEADER: 'x-real-ip',
  SUPABASE_URL: auth.url,
  SUPABASE_SECRET_KEY: auth.secretKey,
  MEZQ_S3_ENDPOINT: s3.endpoint,
  MEZQ_S3_REGION: s3.region,
  MEZQ_S3_ACCESS_KEY_ID: s3.accessKeyId,
  MEZQ_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
  MEZQ_CLAMD_HOST: '127.0.0.1',
  MEZQ_CLAMD_PORT: '3310',
  MEZQ_MAIL_FROM: 'no-reply@mezq.example',
  SCW_SECRET_KEY: 'local',
  SCW_PROJECT_ID: 'local',
};

async function expectStatus(path, status) {
  const response = await fetch(`${ORIGIN}${path}`, { headers: { 'x-real-ip': '192.0.2.1' }, signal: AbortSignal.timeout(5_000) });
  await response.arrayBuffer();
  if (response.status !== status) throw new Error(`${path} answered ${response.status}, not ${status}`);
  console.log(`ok ${path} ${status}`);
}

async function untilReady() {
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(500)) {
    if (docker(['inspect', '--format', '{{.State.Running}}', container]) !== 'true') throw new Error('the container exited while starting');
    const response = await fetch(`${ORIGIN}/api/health/ready`, { signal: AbortSignal.timeout(3_000) }).catch(() => undefined);
    if (response?.status === 200) return;
  }
  throw new Error('the container was not ready within 60 s');
}

/** Runs the structural check of an upload inside the container: its child process needs prlimit and the sources of the image. */
function expectInspection() {
  const script = `
    const { structuralCheck } = await import('/app/apps/server/src/kernel/inspect.ts');
    const times = [];
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      if ((await structuralCheck('txt', Buffer.from('Desviación'))) !== undefined) throw new Error('a clean file was refused');
      times.push(Math.round(performance.now() - started));
    }
    if ((await structuralCheck('pdf', Buffer.from('%PDF-1.7 /JavaScript '))) !== 'pdf_javascript') throw new Error('active content was not refused');
    console.log(times.sort((a, b) => a - b)[2] + ' ms');`;
  console.log(`ok structural check in its child process, ${docker(['exec', container, 'node', '--input-type=module', '--eval', script])}`);
}

/** Decides the context of a synthetic case, which the image does not ship, inside the container: its child process also reads the contracts, which the image copies apart. */
function expectContext() {
  const script = `
    const { planContextIsolated } = await import('/app/apps/server/src/cores/evaluations/context-isolated.ts');
    const plan = await planContextIsolated({ content: ${JSON.stringify(SYNTHETIC_CASES[0].input.content)}, submittedOn: null, ruleResults: [], documents: [], terms: ['Acme'] });
    if (!plan.ok) throw new Error(plan.code);`;
  docker(['exec', container, 'node', '--input-type=module', '--eval', script]);
  console.log('ok evaluation context in its child process');
}

const pool = createPool(urls.admin);
let databaseCreated = false;
let containerCreated = false;

/** Removes what this run created, once. A leftover container would hold the port of the next run. */
let cleaning;
const cleanUp = () =>
  (cleaning ??= (async () => {
    const leftovers = [];
    if (containerCreated && spawnSync('docker', ['rm', '--force', container]).status !== 0) leftovers.push(container);
    // The image does not exist when its build failed: `rmi --force` then answers 0 or 1.
    spawnSync('docker', ['rmi', '--force', image]);
    if (databaseCreated) await pool.query(`drop database if exists ${database} with (force)`).catch(() => leftovers.push(database));
    await pool.end();
    if (leftovers.length > 0) {
      console.error(`test:image: could not remove ${leftovers.join(', ')}`);
      process.exitCode = 1;
    }
  })());
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void cleanUp().finally(() => process.exit(1)));

try {
  await pool.query(ASSERT_MEZQ_DATABASE);
  await build();
  databaseCreated = true;
  await pool.query(`create database ${database}`);
  containerCreated = true;
  docker([
    'run', '--detach', '--name', container, '--network', 'host', '--add-host', 'api.scaleway.com:127.0.0.1',
    ...Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
    image,
  ]);
  await untilReady();
  await expectStatus('/api/health/ready', 200);
  await expectStatus('/es', 200);
  await expectStatus('/app', 200);
  await expectStatus('/api/auth/session', 401);
  expectInspection();
  expectContext();
  docker(['stop', '--time', '30', container]);
  const code = docker(['inspect', '--format', '{{.State.ExitCode}}', container]);
  if (code !== '0') throw new Error(`the container stopped with exit code ${code}`);
  console.log('ok stopped with exit code 0');
} catch (error) {
  console.error(`test:image: ${error.message}`);
  if (containerCreated) spawnSync('docker', ['logs', '--tail', '50', container], { stdio: 'inherit' });
  process.exitCode = 1;
} finally {
  await cleanUp();
}
