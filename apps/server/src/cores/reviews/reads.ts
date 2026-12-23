import type { CaseMember } from '@mezq/contracts/cases';
import type { FindingKind, FindingSection, FindingSeverity, SnapshotPassageView } from '@mezq/contracts/evaluations';
import type { Role } from '@mezq/contracts/orgs';
import {
  instantText,
  type Decision,
  type DecisionView,
  type ManualFindingView,
  type ReviewErrorCode,
  type ReviewPermissions,
  type ReviewRecordV1,
  type ReviewSummary,
  type ReviewTabView,
  type ReviewView,
  type ReviewViewState,
  type SignatureView,
  type SubmissionView,
} from '@mezq/contracts/reviews';
import type { Selectable, Transaction } from 'kysely';
import type { Decisions } from '../../kernel/db/types/reviews.ts';
import { caseHeader, CaseIntegrityError, reviewAccess, type CaseHeader, type ReviewAccess } from '../cases/index.ts';
import { userProfiles } from '../identity/index.ts';
import { ReviewIntegrityError, reviewsView, UUID } from './actions.ts';
import { approvalStateRefusal, approverRefusal, editRefusal, excludedApprovers, isSuperseded, submitStateRefusal } from './checks.ts';
import { reviewRecordSha256 } from './record.ts';
import {
  clockNow,
  currentDecisions,
  evaluated,
  insufficientSections,
  isCompleted,
  recordOf,
  reviewRows,
  signatureView,
  targetOfRow,
  targetsOf,
  undecided,
  verifiedEvaluation,
  verifiedManualPassages,
  verifySubmissions,
  type Evaluated,
  type ReviewRow,
  type ReviewRows,
  type VerifiedSubmission,
} from './state.ts';

// The reads of the reviews core, inside the caller's transaction under the organization's tenant
// scope: for http (the «Revisión» tab) and, as a channel, for exports. Every read of a submission
// verifies it against its rows (REV-D3): a mismatch throws ReviewIntegrityError and nothing is served.

const iso = (d: Date) => instantText(d) as string;
/** What a read throws when the QA review, or the revision it reviews, does not match its hashes. */
const isIntegrityError = (error: unknown) => error instanceof ReviewIntegrityError || error instanceof CaseIntegrityError;

/** The state a QA review is read in: an open one no longer on the case's evaluation or head is superseded. */
const viewState = (header: CaseHeader, review: ReviewRow): ReviewViewState => (isSuperseded(header, review) ? 'superseded' : (review.state as ReviewViewState));

/** Names of the people a review shows, by id (null when the account is gone). */
async function namer<DB>(trx: Transaction<DB>, ids: Iterable<string>) {
  const profiles = await userProfiles(trx, [...new Set(ids)]);
  return (userId: string): CaseMember => ({ userId, displayName: profiles.get(userId)?.displayName ?? null });
}

function peopleOf(rows: ReviewRows): string[] {
  return [
    rows.review.opened_by,
    ...rows.decisions.map((d) => d.decided_by),
    ...rows.manualFindings.map((m) => m.created_by),
    ...rows.retractions.map((r) => r.retracted_by),
    ...rows.submissions.map((s) => s.submitted_by),
    ...rows.returns.map((r) => r.returned_by),
  ];
}

const decisionView = (member: (id: string) => CaseMember) => (d: Selectable<Decisions>): DecisionView => ({
  id: d.id,
  target: targetOfRow(d),
  decision: d.decision as Decision,
  correctedStatement: d.corrected_statement,
  correctedSeverity: d.corrected_severity as FindingSeverity | null,
  correctedValue: d.corrected_value,
  comment: d.comment,
  decidedBy: member(d.decided_by),
  decidedRole: d.decided_role as Role,
  decidedAt: iso(d.decided_at),
  supersedesId: d.supersedes_id,
});

/** The manual findings with their quotes and the passages they name, each checked against the hash stored with the quote. */
async function manualFindingViews<DB>(trx: Transaction<DB>, organizationId: string, rows: ReviewRows, member: (id: string) => CaseMember): Promise<{ views: ManualFindingView[]; passages: SnapshotPassageView[] }> {
  const byId = await verifiedManualPassages(trx, organizationId, rows);
  const passages = [...byId.values()].sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
  const retracted = new Map(rows.retractions.map((r) => [r.manual_finding_id, r]));
  const views = rows.manualFindings.map((m): ManualFindingView => {
    const r = retracted.get(m.id);
    return {
      id: m.id,
      section: m.section as FindingSection,
      kind: m.kind as FindingKind,
      severity: m.severity as FindingSeverity,
      statement: m.statement,
      createdBy: member(m.created_by),
      createdRole: m.created_role as Role,
      createdAt: iso(m.created_at),
      retracted: r ? { by: member(r.retracted_by), at: iso(r.retracted_at), reason: r.reason } : null,
      citations: rows.citations
        .filter((c) => c.manual_finding_id === m.id)
        .map((c) => {
          const passage = byId.get(c.passage_id) as SnapshotPassageView;
          return {
            ordinal: c.ordinal,
            evaluationId: c.evaluation_id,
            passageId: c.passage_id,
            passageContentSha256: c.passage_content_sha256,
            quote: c.quote,
            match: c.match_start === null || c.match_end === null ? null : { start: c.match_start, end: c.match_end },
            passage,
          };
        }),
    };
  });
  return { views, passages };
}

function submissionViews(submissions: readonly VerifiedSubmission[], member: (id: string) => CaseMember): SubmissionView[] {
  return submissions.map((s) => ({
    id: s.row.id,
    number: s.row.number,
    submittedBy: member(s.row.submitted_by),
    submittedRole: s.row.submitted_role as Role,
    submittedAt: iso(s.row.submitted_at),
    recordSha256: s.row.record_sha256,
    reviewSignature: signatureView(s.reviewSignature),
    approvalSignature: s.approvalSignature && signatureView(s.approvalSignature),
    returned: s.returned && { id: s.returned.id, returnedBy: member(s.returned.returned_by), returnedRole: s.returned.returned_role as Role, reason: s.returned.reason, returnedAt: iso(s.returned.returned_at) },
  }));
}

/** A QA review read whole: its rows, the context of its evaluation, verified (evaluated), and its verified submissions. */
export async function loaded<DB>(trx: Transaction<DB>, organizationId: string, header: CaseHeader, review: ReviewRow, options?: { snapshot: boolean }) {
  const rows = await reviewRows(trx, organizationId, review);
  const ev = await evaluated(trx, organizationId, review, options);
  return { rows, ev, submissions: verifySubmissions(organizationId, header.reference, ev, rows) };
}

/**
 * What the reading user may do now and, for each thing they may not, the refusal the command would
 * answer: the same checks as the commands (checks.ts), without locks and before any secret.
 */
async function permissionsOf<DB>(
  trx: Transaction<DB>,
  organizationId: string,
  access: ReviewAccess,
  review: ReviewRow,
  load: { rows: ReviewRows; ev: Evaluated },
  userId: string,
): Promise<{ permissions: ReviewPermissions; refusals: Partial<Record<keyof ReviewPermissions, ReviewErrorCode>> }> {
  const editing = editRefusal(access, review, review.evaluation_id);
  const missing = undecided(load.ev.evaluation, load.rows.decisions);
  const excluded = await excludedApprovers(trx, organizationId, review.case_id, load.rows, load.ev.requesters);
  const submit = submitStateRefusal(access, review, review.evaluation_id) ?? (missing > 0 ? 'undecided' : await approverRefusal(trx, organizationId, access.case, excluded, false));
  const approval = approvalStateRefusal(access, review);
  const approve = approval ?? (excluded.has(userId) ? 'same_person' : null);
  const answers: Record<keyof ReviewPermissions, ReviewErrorCode | null> = {
    decide: editing,
    addManualFinding: editing,
    retractManualFinding: editing,
    submit,
    return: approval,
    approve,
  };
  const keys = Object.keys(answers) as (keyof ReviewPermissions)[];
  return {
    permissions: Object.fromEntries(keys.map((k) => [k, answers[k] === null])) as ReviewPermissions,
    refusals: Object.fromEntries(keys.flatMap((k) => (answers[k] === null ? [] : [[k, answers[k]]]))),
  };
}


/** The QA review a case shows: the one of its current evaluation, else the last one opened. */
async function shownReview<DB>(trx: Transaction<DB>, organizationId: string, header: CaseHeader): Promise<ReviewRow | undefined> {
  const db = reviewsView(trx);
  const reviews = await db.selectFrom('reviews').selectAll().where('organization_id', '=', organizationId).where('case_id', '=', header.caseId).orderBy('opened_at', 'desc').orderBy('id').execute();
  return reviews.find((r) => r.evaluation_id === header.evaluationId) ?? reviews[0];
}

/**
 * The «Revisión» tab (REV-D1): the case's current QA review, or the last one opened when the current
 * evaluation has none (superseded, or approved and since reopened); undefined when none was opened.
 * Its current decisions and their history, the manual findings with their quotes and passages, every
 * submission verified with its signatures and return, the progress, the record the next signature
 * signs and what the reading user may do. Throws ReviewIntegrityError when a submission or a
 * signature does not match its rows.
 */
export async function reviewView<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, userId: string): Promise<ReviewView | undefined> {
  const access = await reviewAccess(trx, organizationId, caseId, userId, { lock: false });
  if (!access) return undefined;
  const review = await shownReview(trx, organizationId, access.case);
  return review && viewOf(trx, organizationId, access, review, userId);
}

/**
 * One QA review of the case by its id, as reviewView reads the shown one: for an earlier cycle
 * (superseded by a new evaluation, or approved on a revision reopened since), read only, with its
 * decisions and manual findings. Undefined when the case has no such review.
 */
export async function cycleView<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, reviewId: string, userId: string): Promise<ReviewView | undefined> {
  if (!UUID.test(reviewId)) return undefined;
  const access = await reviewAccess(trx, organizationId, caseId, userId, { lock: false });
  if (!access) return undefined;
  const review = await reviewsView(trx).selectFrom('reviews').selectAll().where('organization_id', '=', organizationId).where('case_id', '=', caseId).where('id', '=', reviewId).executeTakeFirst();
  return review && viewOf(trx, organizationId, access, review, userId);
}

async function viewOf<DB>(trx: Transaction<DB>, organizationId: string, access: ReviewAccess, review: ReviewRow, userId: string): Promise<ReviewView> {
  const load = await loaded(trx, organizationId, access.case, review);
  const { rows, ev, submissions } = load;
  const member = await namer(trx, peopleOf(rows));
  const manual = await manualFindingViews(trx, organizationId, rows, member);
  const current = currentDecisions(rows.decisions);
  const total = targetsOf(ev.evaluation).length;
  const missing = undecided(ev.evaluation, rows.decisions);
  const { permissions, refusals } = await permissionsOf(trx, organizationId, access, review, load, userId);
  const state = viewState(access.case, review);
  const last = submissions.at(-1);
  let recordSha256: string | null = null;
  if (state === 'submitted') recordSha256 = last?.row.record_sha256 ?? null;
  else if (state === 'open' && missing === 0 && access.case.state === 'evaluated') {
    const record = recordOf(organizationId, access.case.reference, ev, rows, { asOf: await clockNow(trx), number: submissions.length + 1, previousRecordSha256: last?.row.record_sha256 ?? null });
    recordSha256 = reviewRecordSha256(record);
  }

  const decide = decisionView(member);
  return {
    id: review.id,
    caseId: review.case_id,
    revisionId: review.revision_id,
    revisionNumber: review.revision_number,
    revisionSha256: review.revision_sha256,
    evaluationId: review.evaluation_id,
    runId: review.run_id,
    outputSha256: review.output_sha256,
    state,
    openedBy: member(review.opened_by),
    openedAt: iso(review.opened_at),
    updatedAt: iso(review.updated_at),
    decisions: [...current.values()].map(decide),
    decisionHistory: rows.decisions.map(decide),
    manualFindings: manual.views,
    submissions: submissionViews(submissions, member),
    progress: { decided: total - missing, total },
    insufficientSections: insufficientSections(ev.evaluation),
    recordSha256,
    permissions,
    refusals,
  };
}

/**
 * What the «Revisión» tab reads (`GET …/review`): the shown QA review (reviewView) and, for the
 * case's current evaluation, what the reading user may do and the progress of its targets. When that
 * evaluation's review is the one shown, they are its own; when none was opened on it yet, they are
 * what the first command would meet (REV-D1: a decision or a manual finding opens it), from the same
 * checks. An earlier QA review that no longer verifies is not shown; the current evaluation's throws
 * ReviewIntegrityError. Undefined when the organization has no such case.
 */
export async function reviewTab<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, userId: string): Promise<ReviewTabView | undefined> {
  const access = await reviewAccess(trx, organizationId, caseId, userId, { lock: false });
  if (!access) return undefined;
  const { evaluationId, evaluationInProgress } = access.case;
  const shown = await shownReview(trx, organizationId, access.case);
  let review: ReviewView | null = null;
  try {
    review = shown ? await viewOf(trx, organizationId, access, shown, userId) : null;
  } catch (error) {
    // An earlier cycle that no longer verifies is not shown (listReviews says so), and does not keep
    // anyone from reviewing the evaluation that took its place.
    if (!isIntegrityError(error) || shown?.evaluation_id === evaluationId) throw error;
  }
  if (review && evaluationId !== null && review.evaluationId === evaluationId) {
    return { evaluationId, evaluationInProgress, verifiable: true, review, permissions: review.permissions, refusals: review.refusals, progress: review.progress, insufficientSections: review.insufficientSections };
  }
  // No QA review on the current evaluation yet (or no evaluation): the commands' own answers.
  const editing = evaluationId === null ? (access.editsAs === null ? 'forbidden' : 'not_reviewable') : editRefusal(access, undefined, evaluationId);
  // Nothing of a result is read before it is verified: one that is not is `not_verifiable`, never a failure of the tab.
  const checked = evaluationId !== null && (await isCompleted(trx, organizationId, caseId, evaluationId)) ? await verifiedEvaluation(trx, organizationId, evaluationId) : undefined;
  const evaluation = typeof checked === 'string' ? undefined : checked?.evaluation;
  const broken = typeof checked === 'string' ? ('not_verifiable' as const) : null;
  const total = evaluation ? targetsOf(evaluation).length : 0;
  const decide = editing ?? (checked === undefined ? 'not_reviewable' : broken);
  const submit = evaluationId === null ? decide : (submitStateRefusal(access, undefined, evaluationId) ?? broken ?? (total > 0 ? 'undecided' : 'not_reviewable'));
  const approval = approvalStateRefusal(access, undefined);
  const answers: Record<keyof ReviewPermissions, ReviewErrorCode | null> = { decide, addManualFinding: decide, retractManualFinding: decide, submit, return: approval, approve: approval };
  const keys = Object.keys(answers) as (keyof ReviewPermissions)[];
  return {
    evaluationId,
    evaluationInProgress,
    verifiable: broken === null,
    review,
    permissions: Object.fromEntries(keys.map((k) => [k, answers[k] === null])) as ReviewPermissions,
    refusals: Object.fromEntries(keys.flatMap((k) => (answers[k] === null ? [] : [[k, answers[k]]]))),
    progress: { decided: 0, total },
    insufficientSections: evaluation ? insufficientSections(evaluation) : [],
  };
}

/**
 * Every QA review of the case, oldest first, each verified; an approved one whose revision is no
 * longer the head is historic (it was reopened). One that does not verify is listed as such, without
 * its submissions, and does not hide the others.
 */
export async function listReviews<DB>(trx: Transaction<DB>, organizationId: string, caseId: string): Promise<ReviewSummary[] | undefined> {
  const header = await caseHeader(trx, organizationId, caseId);
  if (!header) return undefined;
  const reviews = await reviewsView(trx).selectFrom('reviews').selectAll().where('organization_id', '=', organizationId).where('case_id', '=', caseId).orderBy('opened_at').orderBy('id').execute();
  const out: ReviewSummary[] = [];
  for (const review of reviews) {
    // A list of cycles shows nothing of their evaluations: reading one (cycleView) checks its snapshot too.
    let submissions: SubmissionView[] | null = null;
    try {
      const load = await loaded(trx, organizationId, header, review, { snapshot: false });
      submissions = submissionViews(load.submissions, await namer(trx, peopleOf(load.rows)));
    } catch (error) {
      if (!isIntegrityError(error)) throw error;
    }
    out.push({
      id: review.id,
      revisionId: review.revision_id,
      revisionNumber: review.revision_number,
      evaluationId: review.evaluation_id,
      state: viewState(header, review),
      historic: review.state === 'approved' && review.revision_id !== header.headRevisionId,
      verifiable: submissions !== null,
      openedAt: iso(review.opened_at),
      updatedAt: iso(review.updated_at),
      submissions: submissions ?? [],
    });
  }
  return out;
}

/** A signed submission as the report prints it: who signed it, as the signature copied them, the record it chains and how it ended. */
export interface SubmissionReport {
  id: string;
  number: number;
  signedBy: { userId: string; name: string; email: string | null };
  role: Role;
  submittedAt: string;
  recordSha256: string;
  previousRecordSha256: string | null;
  returned: { by: string; role: Role; reason: string; at: string } | null;
}

/** The ids of a case's QA reviews, for its audit trail: unverified, so the trail also reads when one no longer verifies. */
export async function reviewIdsOfCase<DB>(trx: Transaction<DB>, organizationId: string, caseId: string): Promise<string[]> {
  return (await reviewsView(trx).selectFrom('reviews').select('id').where('organization_id', '=', organizationId).where('case_id', '=', caseId).execute()).map((r) => r.id);
}

/** What exports draws the report of an approved QA review from (EXP-D*), verified against the rows. */
export interface ReviewReport {
  review: { id: string; caseId: string; revisionId: string; revisionNumber: number; revisionSha256: string; evaluationId: string; runId: string; outputSha256: string; ruleRunId: string };
  caseReference: string;
  /** The approved submission's record, the one both signatures signed, and its hash. */
  record: ReviewRecordV1;
  recordSha256: string;
  /** Every submission, by number, with the record it chains and how it ended. */
  submissions: SubmissionReport[];
  /**
   * The other QA reviews of the same revision that were submitted, by opening, each verified: the
   * approver returned them and the revision was evaluated again, which began this one (REV-D2).
   */
  earlierReviews: { id: string; evaluationId: string; submissions: SubmissionReport[] }[];
  signatures: { review: SignatureView; approval: SignatureView };
  /** Every decision, superseded ones included, oldest first. */
  decisions: DecisionView[];
  /** Every manual finding with its quotes, retracted ones included (the record says which were signed). */
  manualFindings: ManualFindingView[];
  /** The passages the manual quotes name, for the report's anchors. */
  manualPassages: SnapshotPassageView[];
}

const submissionReports = (submissions: readonly VerifiedSubmission[]): SubmissionReport[] =>
  submissions.map((s) => ({
    id: s.row.id,
    number: s.row.number,
    signedBy: { userId: s.reviewSignature.signer_user_id, name: s.reviewSignature.signer_name, email: s.reviewSignature.signer_email },
    role: s.reviewSignature.signer_role as Role,
    submittedAt: iso(s.row.submitted_at),
    recordSha256: s.row.record_sha256,
    previousRecordSha256: s.previousRecordSha256,
    returned: s.returned && { by: s.returned.returned_by, role: s.returned.returned_role as Role, reason: s.returned.reason, at: iso(s.returned.returned_at) },
  }));

/**
 * The channel for exports: an approved QA review of the organization by its id, with its approved
 * submission's record and both signatures verified against the rows, and the earlier signed reviews
 * of its revision, verified too; undefined when there is no such
 * review or it is not approved. Throws ReviewIntegrityError when anything does not verify: exports
 * never draws a report from a signature that does not.
 */
export async function reviewForReport<DB>(trx: Transaction<DB>, organizationId: string, reviewId: string): Promise<ReviewReport | undefined> {
  if (!UUID.test(reviewId)) return undefined;
  const review = await reviewsView(trx).selectFrom('reviews').selectAll().where('organization_id', '=', organizationId).where('id', '=', reviewId).executeTakeFirst();
  if (!review || review.state !== 'approved') return undefined;
  const header = await caseHeader(trx, organizationId, review.case_id);
  if (!header) throw new ReviewIntegrityError(review.id, 'its case is missing');
  const { rows, ev, submissions } = await loaded(trx, organizationId, header, review);
  const approved = submissions.at(-1) as VerifiedSubmission;
  const member = await namer(trx, peopleOf(rows));
  const manual = await manualFindingViews(trx, organizationId, rows, member);
  // Only the ones someone signed: nothing of an unsigned one is reported, so it cannot stop the report either.
  const others = await reviewsView(trx)
    .selectFrom('reviews')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('case_id', '=', review.case_id)
    .where('revision_id', '=', review.revision_id)
    .where('id', '!=', review.id)
    .where((w) => w.exists(w.selectFrom('submissions').select('submissions.id').whereRef('submissions.review_id', '=', 'reviews.id')))
    .orderBy('opened_at')
    .orderBy('id')
    .execute();
  const earlierReviews: ReviewReport['earlierReviews'] = [];
  for (const other of others) {
    const { submissions: signed } = await loaded(trx, organizationId, header, other);
    earlierReviews.push({ id: other.id, evaluationId: other.evaluation_id, submissions: submissionReports(signed) });
  }
  return {
    review: {
      id: review.id,
      caseId: review.case_id,
      revisionId: review.revision_id,
      revisionNumber: review.revision_number,
      revisionSha256: review.revision_sha256,
      evaluationId: review.evaluation_id,
      runId: review.run_id,
      outputSha256: review.output_sha256,
      ruleRunId: ev.ruleRun.id,
    },
    caseReference: header.reference,
    record: approved.record,
    recordSha256: approved.row.record_sha256,
    submissions: submissionReports(submissions),
    earlierReviews,
    signatures: { review: signatureView(approved.reviewSignature), approval: signatureView(approved.approvalSignature as NonNullable<VerifiedSubmission['approvalSignature']>) },
    decisions: rows.decisions.map(decisionView(member)),
    manualFindings: manual.views,
    manualPassages: manual.passages,
  };
}
/** The approval of a QA review as exports names its reports (EXP-D5), unverified: what reviewForReport checks is checked again by each render. */
export interface ApprovalRef {
  reviewId: string;
  caseId: string;
  revisionId: string;
  revisionNumber: number;
  /** The approval signature. */
  signatureId: string;
}

/**
 * The channel for exports' approval notice and downloads: the ids of an approved QA review of the
 * organization and of its approval signature, read from the rows without verifying them, so a
 * notice whose record no longer verifies still creates the reports that will show it
 * (`integrity_failed`). Undefined when there is no such review or it is not approved.
 */
export async function approvalOf<DB>(trx: Transaction<DB>, organizationId: string, reviewId: string): Promise<ApprovalRef | undefined> {
  if (!UUID.test(reviewId)) return undefined;
  const row = await reviewsView(trx)
    .selectFrom('reviews as r')
    .innerJoin('submissions as s', 's.review_id', 'r.id')
    .innerJoin('signatures as g', 'g.submission_id', 's.id')
    .select(['r.id', 'r.case_id', 'r.revision_id', 'r.revision_number', 'g.id as signature_id'])
    .where('r.organization_id', '=', organizationId)
    .where('r.id', '=', reviewId)
    .where('r.state', '=', 'approved')
    .where('g.kind', '=', 'approval')
    .executeTakeFirst();
  return row && { reviewId: row.id, caseId: row.case_id, revisionId: row.revision_id, revisionNumber: row.revision_number, signatureId: row.signature_id };
}
