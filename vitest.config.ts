import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['apps/*/src/**/*.test.ts', 'packages/*/src/**/*.test.ts', 'scripts/**/*.test.ts', 'e2e/**/*.test.ts'],
          exclude: ['**/*.db.test.ts', '**/node_modules/**'],
          // Tests that take 1 to 4 s on an idle machine went over vitest's 5 s on a busy one.
          testTimeout: 15_000,
        },
      },
      {
        // Needs the local Supabase stack (`pnpm db:start`) and Docker: the global setup starts ClamAV.
        test: {
          name: 'db',
          include: ['apps/*/src/**/*.db.test.ts', 'tools/guardians/**/*.db.test.ts'],
          globalSetup: ['apps/server/src/kernel/testing/db-global-setup.ts'],
          // Every file holds database connections, and the local stack allows 100, about 60 of them
          // taken by its own services: on a machine with many cores, one file per core ran out of them.
          // Six files at a time stays under the limit (CI's runner gives about three).
          maxWorkers: 6,
          // These tests sign in through the real Auth, which hashes passwords, several times each. On CI's
          // runner many take 3 to 5 s with nothing wrong, so vitest's 5 s cut some of them at random.
          testTimeout: 20_000,
        },
      },
      {
        // The live-database guardian (tools/guardians/live.db.test.ts) runs with the db project.
        test: { name: 'guardians', include: ['tools/guardians/**/*.test.ts'], exclude: ['**/*.db.test.ts', '**/node_modules/**'] },
      },
      {
        // What the web delivers: the build in apps/web/dist (run after `pnpm build`) and the contrast of
        // the design tokens.
        test: { name: 'dist', include: ['apps/web/test/**/*.test.ts'] },
      },
    ],
  },
});
