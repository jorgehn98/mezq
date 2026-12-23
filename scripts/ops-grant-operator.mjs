// Makes an account a platform operator, the first one included, without hand-written SQL
// (docs/decisions/identity.md, IDN-D16). The grant is recorded on the platform audit stream.
//
//   pnpm ops:grant-operator --email <email> --name "<display name>" [--locale es|en]
//
// An email without an account gets one with an unguessable password and a recovery mail, which the
// running server's job worker sends: the operator chooses a password from it, then enrolls TOTP
// through the link mailed at their first sign-in. An account that is an active member of an
// organization is refused: an operator has no memberships (ORG-D8).
//
// It needs a role that may write identity.platform_operators (the migration owner) and the Auth of
// the same project: MEZQ_GRANT_OPERATOR_DATABASE_URL with SUPABASE_URL and SUPABASE_SECRET_KEY, or
// none of the three for the local stack. A mix is refused before connecting, so an account is never
// created in one project and granted in another. It prints the outcome and the user id only.
// Exit codes: 0 done (granted or already an operator), 2 usage, refusal or failure.
import { parseArgs } from 'node:util';
import { displayName } from '../packages/contracts/src/orgs.ts';
import { authConfigFromEnv, createIdentity } from '../apps/server/src/cores/identity/index.ts';
import { hasActiveMemberships } from '../apps/server/src/cores/organizations/index.ts';
import { assertVerifiedTls, createPool } from '../apps/server/src/kernel/db.ts';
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
const name = displayName.safeParse(options.name).data;
if (!email || !/^[^\s@<>"]+@[^\s@<>"]+$/.test(email) || !name || !['es', 'en'].includes(options.locale)) fail(USAGE);

const { MEZQ_GRANT_OPERATOR_DATABASE_URL: databaseUrl, SUPABASE_URL, SUPABASE_SECRET_KEY } = process.env;
const configured = [databaseUrl, SUPABASE_URL, SUPABASE_SECRET_KEY].filter(Boolean).length;
if (configured !== 0 && configured !== 3) {
  fail('set MEZQ_GRANT_OPERATOR_DATABASE_URL, SUPABASE_URL and SUPABASE_SECRET_KEY together, or none of them for the local stack');
}
if (databaseUrl) {
  try {
    assertVerifiedTls(databaseUrl, 'MEZQ_GRANT_OPERATOR_DATABASE_URL');
  } catch (error) {
    fail(error.message);
  }
}
let auth;
try {
  auth = configured === 3 ? authConfigFromEnv() : localAuth();
} catch {
  fail('SUPABASE_SECRET_KEY must be a secret API key (sb_secret_…)');
}
const pool = createPool(databaseUrl ?? localUrls().admin);
try {
  const identity = createIdentity({ pool, auth, publicOrigin: process.env.MEZQ_PUBLIC_ORIGIN?.split(',')[0] ?? 'http://localhost:5173' });
  const { status, userId } = await identity.grantOperator(
    { email, displayName: name, locale: options.locale },
    { ip: null, requestId: null },
    { refuseIf: hasActiveMemberships },
  );
  if (status === 'refused') fail(`refused: the account is an active member of an organization user=${userId}`);
  if (status === 'deactivated') fail(`refused: the account is deactivated user=${userId}`);
  console.log(`${status} user=${userId}`);
} catch (error) {
  // Only codes reach the terminal: messages from the drivers or Auth can quote values.
  fail(`failed code=${error?.code ?? 'unexpected'}`);
} finally {
  await pool.end();
}