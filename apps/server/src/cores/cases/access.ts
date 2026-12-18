import { CASE_WRITERS } from '@mezq/contracts/cases';
import { holdsAny, type Role } from '@mezq/contracts/orgs';
import type { Selectable, Transaction } from 'kysely';
import type { Cases as CasesTable } from '../../kernel/db/types/cases.ts';
import { userProfiles } from '../identity/index.ts';
import { activeMemberRoles } from '../organizations/index.ts';

/**
 * Who may write a case (CAS-D8), the single home of the rule: the core's commands, the permissions a
 * read reports and the channels E4 uses (beginEvaluation) all decide with these, in the caller's
 * transaction.
 */

type CaseRow = Selectable<CasesTable>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether the user's account exists and is not deactivated (identity), whatever their membership says. */
export async function accountActive<DB>(trx: Transaction<DB>, userId: string): Promise<boolean> {
  const profile = (await userProfiles(trx, [userId])).get(userId);
  return profile !== undefined && profile.status !== 'deactivated';
}

/**
 * The roles a write relies on (CAS-D8): those of an active membership, held share-locked until the
 * write commits (activeMemberRoles' `hold`), of an account that is not deactivated; null otherwise.
 * `hold: false` only reads them, for a read-only transaction that decides nothing for good.
 */
export async function rolesForWrite<DB>(trx: Transaction<DB>, organizationId: string, userId: string, { hold }: { hold: boolean } = { hold: true }): Promise<Role[] | null> {
  if (!UUID.test(userId)) return null;
  const roles = await activeMemberRoles(trx, organizationId, userId, { hold });
  return roles !== null && (await accountActive(trx, userId)) ? roles : null;
}

/** Whether the user may write cases now: an active member with a writing role (CASE_WRITERS). */
export const isWriter = async <DB>(trx: Transaction<DB>, organizationId: string, userId: string) => holdsAny((await rolesForWrite(trx, organizationId, userId)) ?? [], CASE_WRITERS);

/**
 * Writing a case is for writing members who created it or are its assigned reviewer (CAS-D1), and
 * never for its assigned approver, who must not author what they approve (CAS-D8).
 */
export const isEditor = (row: CaseRow, userId: string) => (row.created_by === userId || row.reviewer_user_id === userId) && row.approver_user_id !== userId;

/** The writing role a member edits in: review when they hold it, else approval; null for a non-writer. */
export const editorRole = (roles: readonly Role[]): Role | null => (roles.includes('qa_reviewer') ? 'qa_reviewer' : roles.includes('qa_approver') ? 'qa_approver' : null);

/** The role that lets the user write the case now, for its audit event; null when they may not. */
export const editsAs = async <DB>(trx: Transaction<DB>, organizationId: string, row: CaseRow, userId: string) =>
  isEditor(row, userId) ? editorRole((await rolesForWrite(trx, organizationId, userId)) ?? []) : null;
