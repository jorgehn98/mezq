import { defineConfig } from '@playwright/test';
import { localAuth, localUrls } from './apps/server/src/kernel/testing/local-db.ts';

// End-to-end tests of the built app (`pnpm build`) against the local Supabase stack (`pnpm db:start`).
// Playwright launches its own bundled headless Chromium; it never connects to an existing browser.
const PORT = 3000;
const ORIGIN = `http://localhost:${PORT}`;
const urls = localUrls();
const auth = localAuth();
// The server reads the client's IP from a header, as behind Railway's edge (IDN-D1). Each run comes
// from its own /64 of the documentation range, so the per-network login throttle (IDN-D5) of one run
// never slows the next.
const hex = () => Math.floor(Math.random() * 0x10000).toString(16);
const clientIp = `2001:db8:${hex()}:${hex()}::1`;

export default defineConfig({
  testDir: 'e2e',
  // e2e/*.test.ts are unit tests of the helpers (vitest); Playwright runs the specs.
  testMatch: '**/*.spec.ts',
  // One flow over shared accounts, in order; TOTP steps wait for fresh 30-second codes.
  workers: 1,
  fullyParallel: false,
  // A forgotten test.only would pass CI with a single test.
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 10 * 60_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  outputDir: 'e2e/.results',
  // A Spanish browser: with no choice stored, the sign-in screens follow the browser's language.
  use: { locale: 'es-ES', baseURL: ORIGIN, browserName: 'chromium', headless: true, trace: 'retain-on-failure', extraHTTPHeaders: { 'x-real-ip': clientIp } },
  webServer: [
    {
    // The server with the documents core: the local stack's Storage and a clamd of this run (e2e/serve.ts).
    command: 'node e2e/serve.ts',
    url: `${ORIGIN}/api/health/ready`,
    reuseExistingServer: false,
    // clamd loads its signatures first (about 20 s).
    timeout: 240_000,
    // serve.ts stops the server and removes its clamd container on SIGTERM; the server drains for up to 25 s.
    gracefulShutdown: { signal: 'SIGTERM', timeout: 40_000 },
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      PORT: String(PORT),
      MEZQ_PUBLIC_ORIGIN: ORIGIN,
      MEZQ_CLIENT_IP_HEADER: 'x-real-ip',
      MEZQ_APP_DATABASE_URL: urls.app,
      MEZQ_OPERATOR_DATABASE_URL: urls.operator,
      SUPABASE_URL: auth.url,
      SUPABASE_SECRET_KEY: auth.secretKey,
      MEZQ_MAILPIT_URL: process.env.MEZQ_LOCAL_MAILPIT_URL ?? 'http://127.0.0.1:54324',
    },
    },
    // Vite's development server, for the checks React only makes in development (duplicate keys);
    // those tests answer every API request themselves. `--force` starts it without the dependency
    // cache of an earlier run, as a first `pnpm dev` does, so account-switch.spec.ts checks that start.
    {
      command: 'pnpm --filter @mezq/web exec react-router dev --port 5173 --strictPort --force',
      url: 'http://localhost:5173/es',
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
