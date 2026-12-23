import type { ReviewErrorCode } from '@mezq/contracts/reviews';
import type { Transaction } from 'kysely';
import { caseAuthors, reviewAccess, type CaseHeader, type ReviewAccess } from '../cases/index.ts';
import { reviewOf, type ReviewRow, type ReviewRows } from './state.ts';
import { UUID } from './actions.ts';

// Who may do what on a QA review and when (REV-D2, REV-D5): the same answers for the commands, for
// the pre-flight and the transaction of a signature, and for the permissions a read reports.

type Code = Exclude<ReviewErrorCode, 'undecided' | 'invalid_citation' | 'too_many_attempts'>;

/** How the user stands towards the case (the case's own rule, CAS-D8) and the QA review of `evaluationId`, if it was opened. */
export interface Located {
  access: ReviewAccess;
  review: ReviewRow | undefined;
}

/**
 * The case, then the QA review of one of its evaluations, locked in that order with `lock` (case,
 * QA review, audit). Undefined when the organization has no such case.
 */
export async function locate<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, evaluationId: string, userId: string, lock: boolean): Promise<Located | undefined> {
  if (!UUID.test(caseId) || !UUID.test(evaluationId)) return undefined;
  const access = await reviewAccess(trx, organizationId, caseId, userId, { lock });
  if (!access) return undefined;
  return { access, review: await reviewOf(trx, organizationId, caseId, evaluationId, lock) };
}

/** An open QA review whose evaluation is no longer the case's, or whose revision is no longer the head. */
const isReplaced = (header: Pick<CaseHeader, 'evaluationId' | 'headRevisionId'>, review: Pick<ReviewRow, 'state' | 'evaluation_id' | 'revision_id'>) =>
  review.state === 'open' && (header.evaluationId !== review.evaluation_id || header.headRevisionId !== review.revision_id);

/**
 * Derived, never written (REV-D1): an open QA review that was replaced (isReplaced), or whose case was
 * reopened from `evaluated` or withdrawn, is superseded: the case only gets back there with another
 * evaluation, or never.
 * A submitted or approved one never is. The commands tell the two apart: on such a case they
 * answer `not_reviewable`, because no new evaluation took its place yet.
 */
export const isSuperseded = (header: Pick<CaseHeader, 'evaluationId' | 'headRevisionId' | 'state'>, review: Pick<ReviewRow, 'state' | 'evaluation_id' | 'revision_id'>) =>
  isReplaced(header, review) || (review.state === 'open' && ['draft', 'ready_for_evaluation', 'withdrawn'].includes(header.state));

/**
 * Whether the user may decide, write or retract on the QA review of `evaluationId` now: an editor of
 * the case (never its assigned approver, CAS-D8), on an open QA review of the case's current
 * evaluation, with the case evaluated. The first refusal that applies, or null.
 */
export function editRefusal(access: ReviewAccess, review: ReviewRow | undefined, evaluationId: string): Code | null {
  if (access.editsAs === null) return 'forbidden';
  if (review && review.state !== 'open') return 'already_submitted';
  if (access.case.evaluationId !== evaluationId || (review && isReplaced(access.case, review))) return 'superseded';
  if (access.case.state !== 'evaluated') return 'not_reviewable';
  return null;
}

/** Whether a reviewer may send it to approval as far as states go: editRefusal, and no evaluation running. */
export function submitStateRefusal(access: ReviewAccess, review: ReviewRow | undefined, evaluationId: string): Code | null {
  return editRefusal(access, review, evaluationId) ?? (access.case.evaluationInProgress ? 'not_reviewable' : null);
}


/**
 * Whether the user may return or approve the QA review now: its assigned approver, on a submitted
 * QA review whose case waits in approval on that very evaluation and revision.
 */
export function approvalStateRefusal(access: ReviewAccess, review: ReviewRow | undefined): Code | null {
  // The assigned approver, acting in the approval role they hold (held until the commit when locked).
  if (!access.isAssignedApprover || !access.roles.includes('qa_approver')) return 'forbidden';
  if (!review || review.state !== 'submitted') return 'not_submitted';
  const c = access.case;
  if (c.state !== 'in_approval' || c.evaluationId !== review.evaluation_id || c.headRevisionId !== review.revision_id || c.submittedRevisionId !== review.revision_id) return 'stale';
  return null;
}

/**
 * Who never approves this QA review (CAS-D8, REV-D5): the case's creator and the authors of all its
 * revisions; whoever decided, wrote or retracted anything in this QA review or signed any of its
 * submissions as reviewer; and whoever asked for any evaluation of the revision or a rerun of one
 * (`requesters`, evaluations.evaluationRequesters).
 */
export async function excludedApprovers<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, rows: ReviewRows | undefined, requesters: readonly string[]): Promise<Set<string>> {
  return new Set([
    ...(await caseAuthors(trx, organizationId, caseId)),
    ...(rows?.decisions.map((d) => d.decided_by) ?? []),
    ...(rows?.manualFindings.map((m) => m.created_by) ?? []),
    ...(rows?.retractions.map((r) => r.retracted_by) ?? []),
    ...(rows?.submissions.map((s) => s.submitted_by) ?? []),
    ...(rows?.signatures.filter((s) => s.kind === 'review').map((s) => s.signer_user_id) ?? []),
    ...requesters,
  ]);
}

/**
 * Whether the case's assigned approver may approve what the reviewer sends (REV-D5), before asking
 * for any secret: assigned, with qa_approver in an active membership (held until the commit), and
 * none of the excluded. With `lock` (the signature's transaction), the approver's membership is held
 * until the commit, as a reassignment's checks hold it.
 */
export async function approverRefusal<DB>(trx: Transaction<DB>, organizationId: string, header: CaseHeader, excluded: ReadonlySet<string>, lock: boolean): Promise<Code | null> {
  const approver = header.approverUserId;
  if (approver === null) return 'approver_required';
  const roles = (await reviewAccess(trx, organizationId, header.caseId, approver, { lock }))?.roles ?? [];
  if (!roles.includes('qa_approver')) return 'invalid_approver';
  if (excluded.has(approver)) return 'same_person';
  return null;
}