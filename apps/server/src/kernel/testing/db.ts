import type { Generated } from 'kysely';

// Connection strings for the local Supabase stack used by the database tests. The defaults are the
// local-only values that `pnpm db:start` sets; never point these at a hosted project.
export const urls = {
  admin: process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
  app:
    process.env.MEZQ_APP_DATABASE_URL ??
    'postgresql://mezq_app:mezq_app_local@127.0.0.1:54322/postgres',
  appPooler:
    process.env.MEZQ_APP_POOLER_URL ??
    'postgresql://mezq_app.pooler-dev:mezq_app_local@127.0.0.1:54329/postgres',
  operator:
    process.env.MEZQ_OPERATOR_DATABASE_URL ??
    'postgresql://mezq_operator:mezq_operator_local@127.0.0.1:54322/postgres',
};

/** Shape of the test-only `probe.items` table that db-global-setup creates. */
export interface ProbeDB {
  items: { id: Generated<string>; organization_id: string; label: string };
}
