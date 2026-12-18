// Local Supabase helpers. They only ever target the local stack of supabase/config.jsonc:
// `supabase start` is local-only, the other CLI calls pass `--local`, and every database URL is
// checked by assertLocalDatabaseUrl before anything connects.
//
//   node scripts/db.mjs start         start the stack and apply pending migrations (keeps data)
//   node scripts/db.mjs reset         rebuild the local database from migrations (destroys local data)
//   node scripts/db.mjs types         regenerate the per-schema Kysely types
//   node scripts/db.mjs types:check   fail if the committed types differ from the database
//
// Credentials never travel in argv or in error messages: SQL with passwords goes through stdin and
// the codegen URL through the environment, and failures report only the step and exit code.
import { spawnSync } from 'node:child_process';
import { localPasswords, localUrls } from '../apps/server/src/kernel/testing/local-db.ts';

// Generated types are committed per schema; add a schema here when its core is born.
const SCHEMAS = ['kernel', 'audit', 'identity', 'organizations', 'ai', 'knowledge', 'documents', 'corpus', 'cases', 'evaluations', 'reviews', 'exports'];
const TYPES_DIR = 'apps/server/src/kernel/db/types';

class StepError extends Error {}

/** Runs one step. `quiet` discards the child's output, which could echo its stdin. */
function run(label, command, args, { input, env, quiet = false } = {}) {
  const result = spawnSync(command, args, {
    input,
    env: env ? { ...process.env, ...env } : process.env,
    stdio: [input === undefined ? 'inherit' : 'pipe', quiet ? 'ignore' : 'inherit', quiet ? 'ignore' : 'inherit'],
  });
  if (result.error) throw new StepError(`${label}: could not run ${command}`);
  if (result.status !== 0) throw new StepError(`${label}: failed with exit code ${result.status ?? 'none'}`);
}

function setLocalPasswords() {
  for (const [role, password] of Object.entries(localPasswords())) {
    // One statement per call: `supabase db query` rejects several.
    run(`set the ${role} password`, 'supabase', ['db', 'query', '--local'], {
      input: `alter role ${role} password '${password}'`,
      quiet: true,
    });
  }
}

function codegen(schema, extra) {
  const { admin } = localUrls();
  run(`generate ${schema} types`, 'pnpm', [
    'exec',
    'kysely-codegen',
    '--dialect=postgres',
    '--url=env(MEZQ_LOCAL_ADMIN_DB_URL)',
    `--include-pattern=${schema}.*`,
    `--default-schema=${schema}`,
    `--out-file=${TYPES_DIR}/${schema}.ts`,
    ...extra,
  ], { env: { MEZQ_LOCAL_ADMIN_DB_URL: admin } });
}

const commands = {
  start() {
    run('start the stack', 'supabase', ['start']);
    run('apply migrations', 'supabase', ['migration', 'up', '--local']);
    setLocalPasswords();
  },
  reset() {
    run('reset the database', 'supabase', ['db', 'reset', '--local']);
    setLocalPasswords();
  },
  types() {
    for (const schema of SCHEMAS) codegen(schema, []);
  },
  'types:check'() {
    for (const schema of SCHEMAS) codegen(schema, ['--verify']);
  },
};

const command = commands[process.argv[2]];
if (!command) {
  console.error(`usage: node scripts/db.mjs <${Object.keys(commands).join('|')}>`);
  process.exit(2);
}
try {
  command();
} catch (error) {
  // Only our own messages reach the terminal; anything else could quote a credential.
  console.error(error instanceof StepError || /^refusing|password must match/.test(error?.message ?? '')
    ? `db.mjs: ${error.message}`
    : 'db.mjs: unexpected error');
  process.exit(1);
}