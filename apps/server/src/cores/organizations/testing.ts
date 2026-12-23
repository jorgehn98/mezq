import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import pg from 'pg';
import type { DB as OrganizationsDB } from '../../kernel/db/types/organizations.ts';
import { schemaDb } from '../../kernel/db.ts';
import { sha256Hex } from '../../kernel/hash.ts';
import { urls } from '../../kernel/testing/db.ts';

// Helpers for the organizations tests: direct access to the core's tables as the owner, to move
// time forward or read state the channels do not expose.

async function asOwner<T>(fn: (db: ReturnType<typeof schemaDb<OrganizationsDB>>) => Promise<T>): Promise<T> {
  const pool = new pg.Pool({ connectionString: urls.admin, max: 1 });
  try {
    return await fn(schemaDb<OrganizationsDB>(pool, 'organizations'));
  } finally {
    await pool.end();
  }
}

/** An active organization written directly, for the tests of the cores above this one; returns its id. */
export const addOrganization = () =>
  asOwner(async (db) => {
    const id = crypto.randomUUID();
    await db.insertInto('organizations').values({ id, slug: `t-${id.slice(0, 8)}`, name: 'Test', default_locale: 'es', status: 'active' }).execute();
    return id;
  });

/** Renames an organization, as its administration would. */
export const renameOrganization = (organizationId: string, name: string) => asOwner((db) => db.updateTable('organizations').set({ name }).where('id', '=', organizationId).execute());

/** A membership of `userId` with `roles` (sorted, as stored), active unless said otherwise. */
export const addMember = (organizationId: string, userId: string, roles: string[], status: 'active' | 'deactivated' = 'active') =>
  asOwner((db) => db.insertInto('memberships').values({ id: crypto.randomUUID(), organization_id: organizationId, user_id: userId, roles: [...roles].sort(), status }).execute());

/** Deactivates a membership. */
export const deactivateMember = (organizationId: string, userId: string) =>
  asOwner((db) => db.updateTable('memberships').set({ status: 'deactivated' }).where('organization_id', '=', organizationId).where('user_id', '=', userId).execute());

/**
 * Tries to deactivate a membership, giving up after `timeoutMs` waiting for a lock: false when another
 * transaction holds the membership row (cases' share lock while a write commits).
 */
export async function tryDeactivateMember(organizationId: string, userId: string, timeoutMs: number): Promise<boolean> {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(`set local lock_timeout = '${Math.trunc(timeoutMs)}ms'`);
    await client.query("update organizations.memberships set status = 'deactivated' where organization_id = $1 and user_id = $2", [organizationId, userId]);
    await client.query('rollback');
    return true;
  } catch (error) {
    await client.query('rollback');
    if ((error as { code?: string }).code === '55P03') return false;
    throw error;
  } finally {
    await client.end();
  }
}

/** Moves an invitation's expiry `hours` into the past. */
export const ageInvitation = (invitationId: string, hours: number) =>
  asOwner((db) => db.updateTable('invitations').set({ expires_at: sql<Date>`expires_at - make_interval(hours => ${hours})` }).where('id', '=', invitationId).execute());

/** The stored state of an invitation. */
export const invitationRow = (invitationId: string) =>
  asOwner((db) => db.selectFrom('invitations').select(['status', 'token_hash', 'expires_at', 'accepted_by', 'mail_state', 'mail_job_id', 'invited_by']).where('id', '=', invitationId).executeTakeFirstOrThrow());

/**
 * Locks the organization row as a concurrent command would and, in the same transaction, sets the
 * roles of a member or the organization's status; the transaction stays open until `end()` commits it.
 */
export async function holdOrganization(organizationId: string, change: { userId: string; roles: string[] } | { status: string }) {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
  await client.query('begin');
  await client.query('select id from organizations.organizations where id = $1 for update', [organizationId]);
  if ('status' in change) await client.query('update organizations.organizations set status = $2 where id = $1', [organizationId, change.status]);
  else await client.query('update organizations.memberships set roles = $2 where organization_id = $1 and user_id = $3', [organizationId, change.roles, change.userId]);
  return {
    /** The holding connection's backend, to wait for the transactions it blocks. */
    pid,
    async end() {
      await client.query('commit');
      await client.end();
    },
  };
}

/**
 * Deactivates a membership as a concurrent command would (status and open period closed now) in a
 * transaction left open until `end()` commits it.
 */
export async function holdMembershipEnd(organizationId: string, userId: string) {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  const pid = (await client.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
  await client.query('begin');
  await client.query("update organizations.memberships set status = 'deactivated' where organization_id = $1 and user_id = $2", [organizationId, userId]);
  await client.query('update organizations.membership_periods set ended_at = clock_timestamp() where organization_id = $1 and user_id = $2 and ended_at is null', [
    organizationId,
    userId,
  ]);
  return {
    /** The holding connection's backend, to wait for the transactions it blocks. */
    pid,
    async end() {
      await client.query('commit');
      await client.end();
    },
  };
}

/** A pending invitation written directly, without mail, as no route can create it in that state. */
export const addPendingInvitation = (organizationId: string, email: string, roles: string[], invitedBy: string) =>
  asOwner(async (db) => {
    const id = crypto.randomUUID();
    await db.insertInto('invitations').values({ id, organization_id: organizationId, email, roles, locale: 'es', invited_by: invitedBy }).execute();
    return id;
  });

/**
 * Makes a mail job of its own, in no queue, the one whose link counts for an invitation, as a send does,
 * and returns its id: the tests that hand jobs to the core themselves need none another file's worker could take.
 */
export const ownMailJob = (invitationId: string) =>
  asOwner(async (db) => {
    const id = crypto.randomUUID();
    await db.updateTable('invitations').set({ mail_job_id: id, mail_state: 'pending' }).where('id', '=', invitationId).execute();
    return id;
  });

/** Gives a pending invitation a live link, as its mail job leaves it (or as the previous version did, noting nothing), and returns its token. */
export const liveInvitationLink = (invitationId: string, by?: 'previous version') =>
  asOwner(async (db) => {
    const token = randomBytes(32).toString('base64url');
    await db.updateTable('invitations').set({ token_hash: sha256Hex(token), expires_at: sql<Date>`now() + interval '1 day'`, ...(by ? {} : { mail_job_id: crypto.randomUUID(), mail_state: 'sent' }) }).where('id', '=', invitationId).execute();
    return token;
  });

/** Adds `count` memberships of users without an account, whose ids sort before any random one. */
export const addPlaceholderMembers = (organizationId: string, count: number) =>
  asOwner((db) =>
    sql`insert into organizations.memberships (id, organization_id, user_id, roles)
         select gen_random_uuid(), ${organizationId}::uuid, ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '{qa_reviewer}'
           from generate_series(1, ${count}) n`.execute(db),
  );

/** The membership periods of a user in an organization, oldest first. */
export const periodsOf = (organizationId: string, userId: string) =>
  asOwner((db) =>
    db.selectFrom('membership_periods').select(['started_at', 'ended_at']).where('organization_id', '=', organizationId).where('user_id', '=', userId).orderBy('started_at').execute(),
  );

/** The organization's status and its active administrators, as stored. */
export const organizationState = (organizationId: string) =>
  asOwner(async (db) => ({
    status: (await db.selectFrom('organizations').select('status').where('id', '=', organizationId).executeTakeFirstOrThrow()).status,
    activeAdmins: (
      await db
        .selectFrom('memberships')
        .select('user_id')
        .where('organization_id', '=', organizationId)
        .where('status', '=', 'active')
        .where(sql<boolean>`'org_admin' = any(roles)`)
        .execute()
    ).map((r) => r.user_id),
  }));