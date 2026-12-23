// The owner's commands on one account (docs/decisions/identity.md, IDN-D20), each with a mandatory
// reason that stays on the platform audit stream: say in it who asked and how you checked.
//
//   pnpm ops:revoke-operator    --email <email> --reason "<reason>" [--allow-last] [--local]
//   pnpm ops:deactivate-account --email <email> --reason "<reason>" [--allow-last-admin] [--local]
//   pnpm ops:unlock-account     --email <email> --reason "<reason>" [--local]
//
// revoke-operator withdraws the platform operator role; the last operator whose account works only
// with --allow-last, because the console is then nobody's until ops:grant-operator. deactivate-account
// ends an account for good: no command brings it back; one that is the last administrator who can sign in
// of an organization goes only with --allow-last-admin, and that organization then waits for another, whom
// the operator invites. Both end its sessions and revoke the pending invitations it sent wherever it may
// invite no longer. unlock-account is for a locked account that belongs
// to no organization, an operator's included; a member is unlocked from the application.
//
// They connect as the migration owner, like ops:grant-operator: MEZQ_GRANT_OPERATOR_DATABASE_URL, or
// the local stack's admin URL with --local. They never call Auth: the running server applies the ban.
// The first line is the database, the second the outcome with the user id; never the email.
// Exit codes: 0 done, or already so; 2 usage, refusal or failure.
import { parseArgs } from 'node:util';
import { ownerCommands } from '../apps/server/src/cores/identity/index.ts';
import { createOrganizations, hasActiveMemberships, lastAdministratorOf } from '../apps/server/src/cores/organizations/index.ts';
import { createPool } from '../apps/server/src/kernel/db.ts';
import { ownerDatabase } from './owner-database.mjs';

const COMMANDS = ['revoke-operator', 'deactivate-account', 'unlock-account'];
const command = process.argv[2];
const USAGE = `usage: pnpm ops:<${COMMANDS.join('|')}> --email <email> --reason "<reason>"${command === 'revoke-operator' ? ' [--allow-last]' : command === 'deactivate-account' ? ' [--allow-last-admin]' : ''} [--local]`;

/** What a refusal means and what to do about it. */
const REFUSED = {
  invalid_reason: 'the reason is one line of 1 to 500 characters',
  not_found: 'no account has that email',
  not_operator: 'it is no platform operator: nothing was changed',
  last_operator: 'it is the last operator whose account works: grant the role to someone else first, or pass --allow-last',
  last_admin: 'nobody else can sign in to administer the organizations below: replace it there first, or pass --allow-last-admin',
  operator: 'it is a platform operator: withdraw the role first with pnpm ops:revoke-operator',
  member: 'it is an active member of an organization: its administrators or the operator console unlock it',
  busy: 'another operation holds the account: try again in a minute',
};

function fail(message) {
  console.error(`${COMMANDS.includes(command) ? command : 'ops-account'}: ${message}`);
  process.exit(2);
}

let options;
try {
  ({ values: options } = parseArgs({
    args: process.argv.slice(3),
    options: { email: { type: 'string' }, reason: { type: 'string' }, local: { type: 'boolean' }, ...(command === 'revoke-operator' ? { 'allow-last': { type: 'boolean' } } : {}), ...(command === 'deactivate-account' ? { 'allow-last-admin': { type: 'boolean' } } : {}) },
  }));
} catch {
  fail(USAGE);
}
if (!COMMANDS.includes(command) || !options.email?.trim() || !options.reason?.trim()) fail(USAGE);

let database;
try {
  database = ownerDatabase('MEZQ_GRANT_OPERATOR_DATABASE_URL', options.local);
} catch (error) {
  fail(error.message);
}
console.log(database.target);

const pool = createPool(database.url);
try {
  const owner = ownerCommands(pool);
  const { email, reason } = options;
  const { status, userId, organizations = [] } =
    command === 'revoke-operator' ? await owner.revokeOperator(email, reason, { allowLast: options['allow-last'] === true })
    : command === 'deactivate-account' ? await owner.deactivateAccount(email, reason, { lastAdministratorOf, allowLastAdmin: options['allow-last-admin'] === true })
    : await owner.unlockAccount(email, reason, { isMember: hasActiveMemberships });
  if (status in REFUSED) fail(`refused (${status}): ${REFUSED[status]}${userId ? ` user=${userId}` : ''}${status === 'last_admin' ? ` organizations=${organizations.join(',')}` : ''}`);
  if (command === 'unlock-account') console.log(`${status} user=${userId}`);
  else {
    // Also when the account was already deactivated: a run cut before this left it undone.
    const { invitationsRevoked, awaitingAdmin } = await createOrganizations({ pool, operatorPool: pool, publicOrigin: 'http://localhost' }).settleDeparture(userId);
    console.log(`${status} user=${userId} invitations_revoked=${invitationsRevoked}${awaitingAdmin.length > 0 ? ` organizations_awaiting_admin=${awaitingAdmin.join(',')}` : ''}`);
  }
} catch (error) {
  // Only codes reach the terminal: messages from the driver can quote values.
  fail(`failed code=${error?.code ?? 'unexpected'}: run it again`);
} finally {
  await pool.end();
}