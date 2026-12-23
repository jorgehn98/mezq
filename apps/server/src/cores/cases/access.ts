import type { Role } from '@mezq/contracts/orgs';
import type { Selectable, Transaction } from 'kysely';
import type { Cases as CasesTable } from '../../kernel/db/types/cases.ts';
import { assigneeRoles, rolesToAct } from '../organizations/index.ts';

/**
 * Who may write a case (CAS-D8), the single home of the rule: the core's commands, the permissions a
 * read reports and the channels E4 uses (beginEvaluation) all decide with these, in the caller's
 * transaction.
 */

type CaseRow = Selectable<CasesTable>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The roles a write relies on (CAS-D8): those the member may act with now (organizations' rolesToAct),
 * held until the write commits; null otherwise. `hold: false` only reads them, for a read-only
 * transaction that decides nothing for good.
 */
export const rolesForWrite = async <DB>(trx: Transaction<DB>, organizationId: string, userId: string, { hold }: { hold: boolean } = { hold: true }): Promise<Role[] | null> =>
  UUID.test(userId) ? rolesToAct(trx, organizationId, userId, { hold }) : null;

/** The roles of whoever a case is or would be assigned to, held like the actor's with `hold`: they do not act now, so a locked account keeps them (organizations' assigneeRoles). */
export const rolesOfAssignee = async <DB>(trx: Transaction<DB>, organizationId: string, userId: string, { hold }: { hold: boolean } = { hold: true }): Promise<Role[]> =>
  (UUID.test(userId) ? await assigneeRoles(trx, organizationId, userId, { hold }) : null) ?? [];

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
