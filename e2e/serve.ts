import { spawn } from 'node:child_process';
import { startClamd } from '../apps/server/src/kernel/testing/clamd.ts';
import { localStorageConfig } from '../apps/server/src/kernel/testing/local-db.ts';
import { serverEnvironment } from './server-env.ts';

// The server of the end-to-end run (playwright.config.ts) with the documents core on: the local
// stack's Storage and a clamd container of this run, started first and removed when the server
// ends. Playwright stops this process with SIGTERM, which reaches the server's own shutdown; while
// clamd still loads there is no server yet, and the signal only removes the container.

const SIGNALS = ['SIGINT', 'SIGTERM'] as const;
const interrupted = new AbortController();
for (const signal of SIGNALS) process.once(signal, () => interrupted.abort());

const clamd = await startClamd(undefined, interrupted.signal);
const s3 = localStorageConfig();
const server = spawn(process.execPath, ['apps/server/src/main.ts'], {
  stdio: 'inherit',
  // Written out (server-env.ts): no key of the shell that started the run, OpenRouter's included.
  env: serverEnvironment(process.env, {
    MEZQ_S3_ENDPOINT: s3.endpoint,
    MEZQ_S3_REGION: s3.region,
    MEZQ_S3_ACCESS_KEY_ID: s3.accessKeyId,
    MEZQ_S3_SECRET_ACCESS_KEY: s3.secretAccessKey,
    MEZQ_CLAMD_HOST: '127.0.0.1',
    MEZQ_CLAMD_PORT: String(clamd.port),
  }),
});
for (const signal of SIGNALS) process.once(signal, () => server.kill(signal));
server.once('exit', (code) => {
  clamd.stop();
  process.exit(code ?? 1);
});