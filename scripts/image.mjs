// Builds the production image and checks that it starts, serves and stops as Railway needs
// (docs/guides/deploy.md). Needs Docker and the local stack (`pnpm db:start`).
//
//   pnpm test:image
//
// The container gets an empty database of its own, dropped at the end: its job worker runs in
// production mode, and on the shared database it would take the jobs left there. Every value is
// the local stack's or made up, and the mail provider's host resolves to this machine.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPool } from '../apps/server/src/kernel/db.ts';
import { assertLocalDatabaseUrl, localAuth, localStorageConfig, localUrls } from '../apps/server/src/kernel/testing/local-db.ts';

const PORT = 3199;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const id = randomUUID().replaceAll('-', '');
const image = `mezq-image-test:${id}`;
const container = `mezq-image-test-${id}`;
const database = `mezq_image_${id}`;

/** Runs docker; its output is shown only when `show` is set or it fails. */
function docker(args, { show = false, allowFailure = false } = {}) {
  const result = spawnSync('docker', args, { encoding: 'utf8', stdio: show ? 'inherit' : 'pipe' });
  if (result.status !== 0 && !allowFailure) throw new Error(`docker ${args[0]} failed${show ? '' : `: ${result.stderr?.trim()}`}`);
  return (result.stdout ?? '').trim();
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

const pool = createPool(urls.admin);
let started = false;
try {
  docker(['build', '--tag', image, '.'], { show: true });
  await pool.query(`create database ${database}`);
  docker([
    'run', '--detach', '--name', container, '--network', 'host', '--add-host', 'api.scaleway.com:127.0.0.1',
    ...Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
    image,
  ]);
  started = true;
  await untilReady();
  await expectStatus('/api/health/ready', 200);
  await expectStatus('/es', 200);
  await expectStatus('/app', 200);
  await expectStatus('/api/auth/session', 401);
  docker(['stop', '--time', '30', container]);
  const code = docker(['inspect', '--format', '{{.State.ExitCode}}', container]);
  if (code !== '0') throw new Error(`the container stopped with exit code ${code}`);
  console.log('ok stopped with exit code 0');
} catch (error) {
  console.error(`test:image: ${error.message}`);
  if (started) spawnSync('docker', ['logs', '--tail', '50', container], { stdio: 'inherit' });
  process.exitCode = 1;
} finally {
  docker(['rm', '--force', container], { allowFailure: true });
  docker(['rmi', '--force', image], { allowFailure: true });
  await pool.query(`drop database if exists ${database} with (force)`).catch(() => console.error(`test:image: could not drop ${database}`));
  await pool.end();
}
