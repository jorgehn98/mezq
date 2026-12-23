// The local Supabase stack is the only database that tests and scripts/db.mjs may touch. Every URL
// they use comes from here and is checked before any connection or codegen starts.

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** Database and transaction-pooler ports of supabase/config.jsonc. */
const LOCAL_PORTS = new Set(['54322', '54329']);
const PASSWORD = /^[A-Za-z0-9_]+$/;

/**
 * Returns `url` unchanged when it points at the local stack, and throws otherwise. The message never
 * repeats the URL, which can carry a password.
 */
export function assertLocalDatabaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('refusing a database URL that cannot be parsed');
  }
  const local =
    (parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:') &&
    LOOPBACK.has(parsed.hostname) &&
    LOCAL_PORTS.has(parsed.port) &&
    // libpq and pg let query parameters override the host and port of the URL.
    !['host', 'hostaddr', 'port'].some((key) => parsed.searchParams.has(key));
  if (!local) {
    throw new Error('refusing a database URL outside the local Supabase stack (loopback host, port 54322 or 54329)');
  }
  return url;
}

/**
 * Fails unless the database it runs on is Mezq's. The local ports are the same for every Supabase
 * project, so another one's stack may be answering there; only Mezq's has the kernel's job queue.
 * Run it before anything writes.
 */
export const ASSERT_MEZQ_DATABASE = `
  do $$ begin
    if to_regclass('kernel.jobs') is null then
      raise exception 'the database on the local port is not Mezq''s, or has no migrations: run pnpm db:start';
    end if;
  end $$;
`;

type Env = Record<string, string | undefined>;

/** Local-only role passwords. Defaults are the documented development values in .env.example. */
export function localPasswords(env: Env = process.env): { mezq_app: string; mezq_operator: string } {
  const passwords = {
    mezq_app: env.MEZQ_LOCAL_APP_DB_PASSWORD ?? 'mezq_app_local',
    mezq_operator: env.MEZQ_LOCAL_OPERATOR_DB_PASSWORD ?? 'mezq_operator_local',
  };
  for (const [role, password] of Object.entries(passwords)) {
    if (!PASSWORD.test(password)) throw new Error(`the local ${role} password must match [A-Za-z0-9_]+`);
  }
  return passwords;
}

/**
 * Supabase Auth of the local stack, for the identity tests: a loopback URL on the API port of
 * supabase/config.jsonc and the stack's fixed development secret key (`supabase status`), which
 * every fresh local stack shares and which opens nothing else.
 */
export function localAuth(env: Env = process.env): { url: string; secretKey: string } {
  const url = env.MEZQ_LOCAL_SUPABASE_URL ?? 'http://127.0.0.1:54321';
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || !LOOPBACK.has(parsed.hostname) || parsed.port !== '54321') {
    throw new Error('refusing a Supabase URL outside the local stack (loopback host, port 54321)');
  }
  return { url, secretKey: env.MEZQ_LOCAL_SUPABASE_SECRET_KEY ?? 'sb_secret_N7UND0UgjKTVK-Uodkm0Hg_xSvEMPvz' };
}

/**
 * The S3 endpoint of the local stack's Storage and the CLI's fixed development S3 keys
 * (`supabase status`), which every fresh local stack shares and which open nothing else.
 */
export function localStorageConfig(env: Env = process.env) {
  const endpoint = env.MEZQ_LOCAL_S3_URL ?? 'http://127.0.0.1:54321/storage/v1/s3';
  const parsed = new URL(endpoint);
  if (parsed.protocol !== 'http:' || !LOOPBACK.has(parsed.hostname) || parsed.port !== '54321') {
    throw new Error('refusing an S3 endpoint outside the local stack (loopback host, port 54321)');
  }
  return {
    endpoint,
    region: 'local',
    accessKeyId: env.MEZQ_LOCAL_S3_ACCESS_KEY_ID ?? '625729a08b95bf1b7ff351a663f3a23c',
    secretAccessKey: env.MEZQ_LOCAL_S3_SECRET_ACCESS_KEY ?? '850181e4652dd023b7a98c58ae0d2d34bd487ee0cc3254aed6eda37307425907',
  };
}

/** Connection strings of the local stack, each checked with assertLocalDatabaseUrl. */
export function localUrls(env: Env = process.env) {
  const passwords = localPasswords(env);
  const pick = (name: string, fallback: string) => assertLocalDatabaseUrl(env[name] ?? fallback);
  return {
    admin: pick('MEZQ_LOCAL_ADMIN_DB_URL', 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'),
    app: pick('MEZQ_LOCAL_APP_DB_URL', `postgresql://mezq_app:${passwords.mezq_app}@127.0.0.1:54322/postgres`),
    appPooler: pick(
      'MEZQ_LOCAL_APP_POOLER_URL',
      `postgresql://mezq_app.pooler-dev:${passwords.mezq_app}@127.0.0.1:54329/postgres`,
    ),
    operator: pick(
      'MEZQ_LOCAL_OPERATOR_DB_URL',
      `postgresql://mezq_operator:${passwords.mezq_operator}@127.0.0.1:54322/postgres`,
    ),
  };
}