import { sql } from 'kysely';
import pg from 'pg';
import type { DB as OrganizationsDB } from '../../kernel/db/types/organizations.ts';
import { schemaDb } from '../../kernel/db.ts';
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

/** Moves an invitation's expiry `hours` into the past. */
export const ageInvitation = (invitationId: string, hours: number) =>
  asOwner((db) => db.updateTable('invitations').set({ expires_at: sql<Date>`expires_at - make_interval(hours => ${hours})` }).where('id', '=', invitationId).execute());

/** The stored state of an invitation. */
export const invitationRow = (invitationId: string) =>
  asOwner((db) => db.selectFrom('invitations').select(['status', 'token_hash', 'expires_at', 'accepted_by']).where('id', '=', invitationId).executeTakeFirstOrThrow());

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