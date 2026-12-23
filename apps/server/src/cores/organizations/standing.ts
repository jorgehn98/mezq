import type { Role } from '@mezq/contracts/orgs';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB as OrganizationsDB } from '../../kernel/db/types/organizations.ts';
import { accountStandings, type AccountStanding } from '../identity/index.ts';

/*
 * May this person act for this organization now? (ORG-D2). The one place that answers it, inside the
 * transaction that relies on the answer: every command of this core and of the cores above, inviting,
 * resending and accepting an invitation (for who sent it), and an upload, its cancellation and its end.
 *
 * With the locks, always in the order organization, membership, account, what was read holds until that
 * transaction commits: a suspension, a change of roles, a deactivation of the member or of the account,
 * a lock or the withdrawal of an operator in course is waited for and its outcome read, and one that
 * starts later waits.
 */

export const ORG_COLUMNS = ['id', 'slug', 'name', 'status', 'default_locale'] as const;
export type OrgRow = { id: string; slug: string; name: string; status: string; default_locale: string };

/** The caller's transaction seen through this schema: same connection, so it commits with the caller. */
const view = <DB>(trx: Transaction<DB>) => (trx as unknown as Kysely<OrganizationsDB>).withoutPlugins().withSchema('organizations');

/** `command` serializes the commands that change the organization (ORG-D3); `work` lets the rest run beside each other; null only reads. */
type Hold = 'command' | 'work' | null;

interface Standing {
  org: OrgRow | undefined;
  /** The roles of an active membership, whatever their account's state; none otherwise. */
  roles: Role[];
  account: AccountStanding | undefined;
}

async function organizationRow<DB>(trx: Transaction<DB>, organizationId: string, hold: Hold): Promise<OrgRow | undefined> {
  let row = view(trx).selectFrom('organizations').select(ORG_COLUMNS).where('id', '=', organizationId);
  if (hold !== null) row = hold === 'command' ? row.forUpdate() : row.forShare();
  return row.executeTakeFirst();
}

async function standingOf<DB>(trx: Transaction<DB>, organizationId: string, userId: string, hold: Hold): Promise<Standing> {
  const org = await organizationRow(trx, organizationId, hold);
  let membership = view(trx).selectFrom('memberships').select('roles').where('organization_id', '=', organizationId).where('user_id', '=', userId).where('status', '=', 'active');
  if (hold !== null) membership = membership.forShare();
  const roles = ((await membership.executeTakeFirst())?.roles ?? []) as Role[];
  return { org, roles, account: (await accountStandings(trx, [userId], hold !== null)).get(userId) };
}

const canSignIn = (account: AccountStanding | undefined) => account?.status === 'active';
const isAdmin = (roles: readonly string[]) => roles.includes('org_admin');

/**
 * The roles a member acts with: an active membership of an active account, in an organization that is
 * not suspended (one waiting for its administrator lets its QA team work, as the routes do); null
 * otherwise. `hold: false` only reads them, for an answer that decides nothing for good.
 */
export async function rolesToAct<DB>(trx: Transaction<DB>, organizationId: string, userId: string, { hold }: { hold: boolean } = { hold: true }): Promise<Role[] | null> {
  const { org, roles, account } = await standingOf(trx, organizationId, userId, hold ? 'work' : null);
  return org && org.status !== 'suspended' && canSignIn(account) && roles.length > 0 ? roles : null;
}

/**
 * The roles of someone a command gives work to, who does not act in it (a case's reviewer or approver,
 * CAS-D8): as rolesToAct, but a locked account keeps them, since it is unlocked sooner or later.
 */
export async function assigneeRoles<DB>(trx: Transaction<DB>, organizationId: string, userId: string, { hold }: { hold: boolean } = { hold: true }): Promise<Role[] | null> {
  const { org, roles, account } = await standingOf(trx, organizationId, userId, hold ? 'work' : null);
  return org && org.status !== 'suspended' && account !== undefined && account.status !== 'deactivated' && roles.length > 0 ? roles : null;
}

/**
 * Whether `actor` may command the organization, in the role their request came with: an administrator
 * needs it active and their own administration; the platform operator, on any status, needs to be one
 * still. Gives the organization's row, held as `hold` says, or the refusal.
 */
export async function authorizeCommand<DB>(trx: Transaction<DB>, organizationId: string, actor: { userId: string; role: string }, hold: 'command' | 'work' = 'work'): Promise<OrgRow | 'not_found' | 'organization_suspended' | 'forbidden'> {
  const { org, roles, account } = await standingOf(trx, organizationId, actor.userId, hold);
  if (!org) return 'not_found';
  if (actor.role === 'operator') return canSignIn(account) && account?.operator ? org : 'forbidden';
  if (org.status !== 'active') return 'organization_suspended';
  return canSignIn(account) && isAdmin(roles) ? org : 'forbidden';
}

/** Whether an invitation `userId` sent still speaks for the organization: they are its administrator or a platform operator now (ORG-D5). */
export async function mayInvite<DB>(trx: Transaction<DB>, organizationId: string, userId: string, { hold }: { hold: boolean } = { hold: true }): Promise<boolean> {
  const { roles, account } = await standingOf(trx, organizationId, userId, hold ? 'work' : null);
  return canSignIn(account) && (isAdmin(roles) || account?.operator === true);
}

/**
 * Whether the organization in scope may still have work done: not suspended, its row share-locked to the
 * end. For ai, which acts as the system and reserves a call before sending it (AI-D4).
 */
export const holdUnsuspended = async <DB>(trx: Transaction<DB>, organizationId: string): Promise<boolean> => (await organizationRow(trx, organizationId, 'work'))?.status !== 'suspended';

/**
 * The administrators of the organization, leaving out `except`, their accounts held to the end: how many
 * can sign in, which is what makes someone the last one (ORG-D3), and how many exist at all, a locked one
 * included, whom the operator unlocks. The caller holds the organization's row for a command.
 */
export async function administratorsOf<DB>(trx: Transaction<DB>, organizationId: string, except: string | null): Promise<{ signIn: number; any: number }> {
  let query = view(trx).selectFrom('memberships').select('user_id').where('organization_id', '=', organizationId).where('status', '=', 'active').where(sql<boolean>`'org_admin' = any(roles)`);
  if (except !== null) query = query.where('user_id', '<>', except);
  const accounts = [...(await accountStandings(trx, (await query.execute()).map((m) => m.user_id), true)).values()];
  return { signIn: accounts.filter(canSignIn).length, any: accounts.filter((a) => a.status !== 'deactivated').length };
}

/**
 * The organizations that `userId` leaves without an administrator who can sign in when their account goes
 * (IDN-D20), each one's row held for a command, in one order and before the account's: for the owner's
 * ops:deactivate-account, which so waits for a change of roles in course and is waited for by the next.
 */
export async function lastAdministratorOf<DB>(trx: Transaction<DB>, userId: string): Promise<string[]> {
  const administered = () =>
    view(trx).selectFrom('memberships').select('organization_id as id').where('user_id', '=', userId).where('status', '=', 'active').where(sql<boolean>`'org_admin' = any(roles)`).orderBy('organization_id').execute();
  for (const { id } of await administered()) await organizationRow(trx, id, 'command');
  const left: string[] = [];
  // Read again under those rows: one of them may have changed hands while it was waited for.
  for (const { id } of await administered()) if ((await administratorsOf(trx, id, userId)).signIn === 0) left.push(id);
  return left;
}

/**
 * The roles of the user's active membership in the organization in scope, or null, for reads that show
 * names and assignments: it locks nothing and says nothing of whether they may act.
 */
export async function activeMemberRoles<DB>(trx: Transaction<DB>, organizationId: string, userId: string): Promise<Role[] | null> {
  const row = await view(trx).selectFrom('memberships').select('roles').where('organization_id', '=', organizationId).where('user_id', '=', userId).where('status', '=', 'active').executeTakeFirst();
  return row ? (row.roles as Role[]) : null;
}
