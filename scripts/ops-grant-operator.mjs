// Makes an account a platform operator, the first one included, without hand-written SQL
// (docs/decisions/identity.md, IDN-D16). The grant is recorded on the platform audit stream.
//
//   pnpm ops:grant-operator --email <email> --name "<display name>" [--locale es|en]
//
// An email without an account gets one with an unguessable password and a recovery mail, which the
// running server's job worker sends: the operator chooses a password from it, then enrolls TOTP
// through the link mailed at their first sign-in. It needs a role that may write
// identity.platform_operators (the migration owner): MEZQ_GRANT_OPERATOR_DATABASE_URL, or the local
// stack's admin URL when that is unset; and SUPABASE_URL with SUPABASE_SECRET_KEY, or the local
// stack's. It prints the outcome and the user id only. Exit codes: 0 done, 2 usage or failure.
import { parseArgs } from 'node:util';
import { authConfigFromEnv, createIdentity } from '../apps/server/src/cores/identity/index.ts';
import { createPool } from '../apps/server/src/kernel/db.ts';
import { localAuth, localUrls } from '../apps/server/src/kernel/testing/local-db.ts';

const USAGE = 'usage: pnpm ops:grant-operator --email <email> --name "<display name>" [--locale es|en]';

function fail(message) {
  console.error(`grant-operator: ${message}`);
  process.exit(2);
}

let options;
try {
  ({ values: options } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, locale: { type: 'string', default: 'es' } } }));
} catch {
  fail(USAGE);
}
const email = options.email?.trim();
const name = options.name?.normalize('NFC').trim();
if (!email || !/^[^\s@<>"]+@[^\s@<>"]+$/.test(email) || !name || /\p{Cc}/u.test(name) || !['es', 'en'].includes(options.locale)) fail(USAGE);

const local = !process.env.MEZQ_GRANT_OPERATOR_DATABASE_URL;
const pool = createPool(process.env.MEZQ_GRANT_OPERATOR_DATABASE_URL ?? localUrls().admin);
try {
  const auth = authConfigFromEnv() ?? (local ? localAuth() : fail('SUPABASE_URL and SUPABASE_SECRET_KEY are required with MEZQ_GRANT_OPERATOR_DATABASE_URL'));
  const identity = createIdentity({ pool, auth, publicOrigin: process.env.MEZQ_PUBLIC_ORIGIN?.split(',')[0] ?? 'http://localhost:5173' });
  const { status, userId } = await identity.grantOperator({ email, displayName: name, locale: options.locale }, { ip: null, requestId: null });
  console.log(`${status} user=${userId}`);
} catch (error) {
  // Only codes reach the terminal: messages from the drivers or Auth can quote values.
  fail(`failed code=${error?.code ?? 'unexpected'}`);
} finally {
  await pool.end();
}