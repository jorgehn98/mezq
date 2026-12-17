// Local Supabase helpers. Every command targets only the local stack described by
// supabase/config.jsonc; none of them accepts a remote target.
//
//   node scripts/db.mjs start         start the stack and apply pending migrations (keeps data)
//   node scripts/db.mjs reset         rebuild the local database from migrations (destroys local data)
//   node scripts/db.mjs types         regenerate the per-schema Kysely types
//   node scripts/db.mjs types:check   fail if the committed types differ from the database
import { execFileSync } from 'node:child_process';

// Generated types are committed per schema; add a schema here when its core is born.
const SCHEMAS = ['kernel'];
const TYPES_DIR = 'apps/server/src/kernel/db/types';
const ADMIN_URL =
  process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
// Local-only defaults, documented in .env.example. Hosted environments set their own.
const PASSWORDS = {
  mezq_app: process.env.MEZQ_APP_DB_PASSWORD ?? 'mezq_app_local',
  mezq_operator: process.env.MEZQ_OPERATOR_DB_PASSWORD ?? 'mezq_operator_local',
};

function run(command, args) {
  execFileSync(command, args, { stdio: 'inherit' });
}

function setLocalPasswords() {
  for (const [role, password] of Object.entries(PASSWORDS)) {
    if (!/^[A-Za-z0-9_]+$/.test(password)) throw new Error(`${role} password must match [A-Za-z0-9_]+`);
    // `supabase db query` accepts one statement per call. Its output is discarded so the
    // password is never echoed.
    execFileSync('supabase', ['db', 'query', `alter role ${role} password '${password}'`], {
      stdio: 'ignore',
    });
  }
}

function codegen(schema, extra) {
  run('pnpm', [
    'exec',
    'kysely-codegen',
    '--dialect=postgres',
    `--url=${ADMIN_URL}`,
    `--include-pattern=${schema}.*`,
    `--default-schema=${schema}`,
    `--out-file=${TYPES_DIR}/${schema}.ts`,
    ...extra,
  ]);
}

const commands = {
  start() {
    run('supabase', ['start']);
    run('supabase', ['migration', 'up']);
    setLocalPasswords();
  },
  reset() {
    run('supabase', ['db', 'reset']);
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
command();
