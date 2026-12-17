import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['apps/*/src/**/*.test.ts', 'packages/*/src/**/*.test.ts', 'scripts/**/*.test.ts', 'e2e/**/*.test.ts'],
          exclude: ['**/*.db.test.ts', '**/node_modules/**'],
        },
      },
      {
        // Needs the local Supabase stack (`pnpm db:start`) and Docker: the global setup starts ClamAV.
        test: {
          name: 'db',
          include: ['apps/*/src/**/*.db.test.ts', 'tools/guardians/**/*.db.test.ts'],
          globalSetup: ['apps/server/src/kernel/testing/db-global-setup.ts'],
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
