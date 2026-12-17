import { localAuth, localUrls } from '../apps/server/src/kernel/testing/local-db.ts';

type Env = Record<string, string | undefined>;

/**
 * The whole environment `scripts/ops-grant-operator.mjs` gets from the end-to-end run: PATH and the
 * local stack, each URL checked as local (assertLocalDatabaseUrl, localAuth). Nothing else is
 * inherited, so a shell that exports production settings (MEZQ_GRANT_OPERATOR_DATABASE_URL,
 * SUPABASE_URL, SUPABASE_SECRET_KEY) or NODE_OPTIONS can never steer the grant elsewhere.
 */
export function grantOperatorEnv(origin: string, inherited: Env = process.env): Record<string, string> {
  const urls = localUrls(inherited);
  const auth = localAuth(inherited);
  return {
    PATH: inherited.PATH ?? '',
    MEZQ_PUBLIC_ORIGIN: origin,
    MEZQ_LOCAL_ADMIN_DB_URL: urls.admin,
    MEZQ_LOCAL_SUPABASE_URL: auth.url,
    MEZQ_LOCAL_SUPABASE_SECRET_KEY: auth.secretKey,
  };
}
