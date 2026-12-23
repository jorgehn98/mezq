import { LOCALES } from '@mezq/contracts';
import type { CaseState } from '@mezq/contracts/cases';
import type { CommandResponse } from '@mezq/contracts/orgs';
import type { EvaluationDetail, FindingSeverity, FindingView, SnapshotPassagePage } from '@mezq/contracts/evaluations';
import type { ReportView } from '@mezq/contracts/exports';
import {
  PROPOSAL_SECTIONS,
  type Decision,
  type DecisionRequest,
  type DecisionTargetRef,
  type DecisionView,
  type ManualFindingRequest,
  type ProposalSection,
  type QuoteCheckView,
  type ReviewSummary,
  type ReviewTabView,
  type ReviewView,
  type SignRequest,
  type SubmissionView,
} from '@mezq/contracts/reviews';
import { api, download, isApiError, query } from '../../api.ts';
import { caseBase } from './data.ts';

// The reads and orders of a case's QA review and reports (stage E5, T30): /review, /reviews and
// /reports under /api/orgs/:slug/cases/:caseId. Their query keys start with [account, 'org', slug,
// 'cases'], so a change to the case refreshes them too. Every order names the evaluation the page
// showed, so a page left on an earlier one is refused instead of acting on the new one.

const commandPath = (slug: string, caseId: string, path: string, evaluationId: string) => `${caseBase(slug, caseId)}/review/${path}${query({ evaluationId })}`;

export const readCycle = (slug: string, caseId: string, reviewId: string) => api<ReviewView>(`${caseBase(slug, caseId)}/reviews/${encodeURIComponent(reviewId)}`);
export const readReviewTab = (slug: string, caseId: string) => api<ReviewTabView>(`${caseBase(slug, caseId)}/review`);
export const listReviewCycles = (slug: string, caseId: string) => api<{ items: ReviewSummary[] }>(`${caseBase(slug, caseId)}/reviews`);
// Read again every few seconds while a report is being generated: a poll, so it never keeps the session alive (IDN-D4).
export const listReports = (slug: string, caseId: string) => api<{ items: ReportView[] }>(`${caseBase(slug, caseId)}/reports`, { poll: true });
export const readPassages = (slug: string, caseId: string, params: { evaluationId: string; query?: string; cursor?: string }) =>
  api<SnapshotPassagePage>(`${caseBase(slug, caseId)}/review/passages${query(params)}`);
export const checkQuote = (slug: string, caseId: string, body: { evaluationId: string; ref: string; quote: string }) =>
  api<QuoteCheckView>(`${caseBase(slug, caseId)}/review/quote-checks`, { method: 'POST', body });

export const decide = (slug: string, caseId: string, evaluationId: string, body: DecisionRequest) => api<{ reviewId: string; decisionId: string }>(commandPath(slug, caseId, 'decisions', evaluationId), { method: 'PUT', body });
export const addManualFinding = (slug: string, caseId: string, evaluationId: string, body: ManualFindingRequest) =>
  api<{ reviewId: string; manualFindingId: string }>(commandPath(slug, caseId, 'manual-findings', evaluationId), { method: 'POST', body });
export const retractManualFinding = (slug: string, caseId: string, evaluationId: string, manualFindingId: string, reason: string) =>
  api<{ reviewId: string }>(commandPath(slug, caseId, `manual-findings/${encodeURIComponent(manualFindingId)}`, evaluationId), { method: 'DELETE', body: reason ? { reason } : {} });
/** A signature's request carries the password and the code in its body only, never in a URL or a cache (REV-D3). */
export const signReview = (slug: string, caseId: string, evaluationId: string, kind: 'review' | 'approval', body: SignRequest) =>
  api<{ reviewId: string; signatureId: string }>(commandPath(slug, caseId, kind === 'review' ? 'submission' : 'approval', evaluationId), { method: 'POST', body });
export const returnReview = (slug: string, caseId: string, evaluationId: string, body: { expectedSubmissionId: string; reason: string }) =>
  api<{ reviewId: string }>(commandPath(slug, caseId, 'returns', evaluationId), { method: 'POST', body });
export const openReview = (slug: string, caseId: string, evaluationId: string) => api<{ reviewId: string; opened: boolean }>(commandPath(slug, caseId, 'open', evaluationId), { method: 'POST', body: {} });
export const retryReport = (slug: string, caseId: string, reportId: string) => api<CommandResponse>(`${caseBase(slug, caseId)}/reports/${encodeURIComponent(reportId)}/retries`, { method: 'POST', body: {} });
export const downloadReport = (slug: string, caseId: string, report: ReportView) =>
  download(`${caseBase(slug, caseId)}/reports/${encodeURIComponent(report.id)}/file`, `report-${report.locale}.pdf`);

/** How often a report being generated is read again: there is no push (no SSE). */
export const REPORT_POLL_MS = 3_000;

/** Something the reviewer decides (REV-D2): a finding of the reviewed run, or a section proposal that kept a value. */
export type ReviewTarget =
  | { key: string; kind: 'finding'; ref: DecisionTargetRef; finding: FindingView }
  /** `conflict`: a finding of high severity contradicts the value proposed (EVL-D5). */
  | { key: string; kind: 'proposal'; ref: DecisionTargetRef; section: ProposalSection; aiValue: string; conflict: boolean };

export const targetKey = (t: DecisionTargetRef) => (t.kind === 'finding' ? `finding:${t.findingId}` : `proposal:${t.section}`);

/**
 * What the reviewer decides on an evaluation, as the server counts it: every finding of its current
 * run, downgraded ones included, and the proposals of the four valued sections that kept a value
 * after verification, in PROPOSAL_SECTIONS order.
 */
export function reviewTargets(detail: Pick<EvaluationDetail, 'findings' | 'sections' | 'recommendationConflict'>): ReviewTarget[] {
  return [
    ...PROPOSAL_SECTIONS.flatMap((section): ReviewTarget[] => {
      const value = detail.sections.find((s) => s.section === section)?.value ?? null;
      return value === null ? [] : [{ key: `proposal:${section}`, kind: 'proposal', ref: { kind: 'proposal', section }, section, aiValue: value, conflict: section === 'recommendation' && detail.recommendationConflict }];
    }),
    ...detail.findings.map((f): ReviewTarget => ({ key: `finding:${f.id}`, kind: 'finding', ref: { kind: 'finding', findingId: f.id }, finding: f })),
  ];
}

const SEVERITY_RANK: Record<FindingSeverity, number> = { high: 0, medium: 1, low: 2 };

/**
 * The «Revisión» tab's order of findings: pending before decided, and within each group the most
 * severe first, then the run's own order. Downgraded ones are listed apart (folded), in the same order.
 */
export function orderFindings(targets: readonly ReviewTarget[], decided: ReadonlySet<string>): { shown: Extract<ReviewTarget, { kind: 'finding' }>[]; downgraded: Extract<ReviewTarget, { kind: 'finding' }>[] } {
  const findings = targets.filter((t): t is Extract<ReviewTarget, { kind: 'finding' }> => t.kind === 'finding');
  const sorted = [...findings].sort(
    (a, b) => Number(decided.has(a.key)) - Number(decided.has(b.key)) || SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity] || a.finding.ordinal - b.finding.ordinal,
  );
  return { shown: sorted.filter((t) => !t.finding.downgraded), downgraded: sorted.filter((t) => t.finding.downgraded) };
}

/** The current decision of each target, by its key. */
export const decisionsByTarget = (decisions: readonly DecisionView[]) => new Map(decisions.map((d) => [targetKey(d.target), d]));

/**
 * Whether the «Informe» panel still waits for something: a report being generated, or the reports of
 * `approvalId` (the shown review's approval) not there yet, created by the approval's notice
 * (EXP-D5) a moment after the signature.
 */
export const reportsAwaited = (reports: readonly ReportView[], approvalId: string | undefined) =>
  reports.some((r) => r.state === 'pending') || (approvalId !== undefined && reports.filter((r) => r.signatureId === approvalId).length < LOCALES.length);

/** The reports of one approval (its signature), Spanish first. */
export const reportsOf = (reports: readonly ReportView[], signatureId: string | undefined) => (signatureId === undefined ? [] : reports.filter((r) => r.signatureId === signatureId));

/**
 * Whether the tab's three reads (`/review`, `/reviews` and `/reports`, made apart, so a submission,
 * an approval or a reopening can fall between them) disagree: the shown review is not among the
 * cycles as it is; an approved one is the case's current evaluation's in `/review` while its cycle
 * says historical, or the other way round (a reopening seen by one read and not the other); or a
 * report is not of an approved cycle, or says historical when its cycle does not (or the other way
 * round). A cycle that does not verify lists no signatures: its reports are compared with nothing. The page then reads them again, once per set of answers.
 */
export function readsDisagree(tab: Pick<ReviewTabView, 'review' | 'evaluationId'>, cycles: readonly ReviewSummary[], reports: readonly ReportView[]): boolean {
  const shown = tab.review;
  if (shown) {
    const cycle = cycles.find((c) => c.id === shown.id);
    if (!cycle || cycle.state !== shown.state || cycle.submissions.length !== shown.submissions.length || cycle.evaluationId !== shown.evaluationId) return true;
    // An approved review is current exactly while its evaluation is the case's; historical once reopened.
    const current = tab.evaluationId !== null && tab.evaluationId === cycle.evaluationId;
    if (cycle.state === 'approved' && cycle.historic === current) return true;
  }
  const approvals = new Map(cycles.flatMap((c) => (c.state === 'approved' ? c.submissions.flatMap((x) => (x.approvalSignature ? [[x.approvalSignature.id, c.historic] as const] : [])) : [])));
  const unread = new Set(cycles.flatMap((c) => (c.verifiable ? [] : [c.id])));
  return reports.some((r) => !unread.has(r.reviewId) && approvals.get(r.signatureId) !== r.historical);
}

/**
 * Whether the case, as the page holds it, says otherwise than the QA review just read: someone else
 * sent, returned, approved or reopened it. Only the review of the case's current evaluation counts:
 * an earlier one stays approved in history after a reopening.
 */
export function caseBehind(tab: Pick<ReviewTabView, 'review' | 'evaluationId' | 'evaluationInProgress'>, held: { state: CaseState; evaluationInProgress: boolean }): boolean {
  const state = tab.review && tab.review.evaluationId === tab.evaluationId ? tab.review.state : undefined;
  return (state === 'submitted') !== (held.state === 'in_approval') || (state === 'approved') !== (held.state === 'review_approved') || tab.evaluationInProgress !== held.evaluationInProgress;
}

/** What the page says of a tab once the case has moved on from it: nothing of it can be ordered any more. */
export const closedTab = (tab: ReviewTabView): ReviewTabView => ({
  ...tab,
  evaluationInProgress: false,
  permissions: { decide: false, addManualFinding: false, retractManualFinding: false, submit: false, return: false, approve: false },
  refusals: {},
});

/** Whether a refused command says that the page is behind (the record, the state or the assignment changed): both the review and the case are read again. */
export const isOutdated = (error: unknown): boolean =>
  (isApiError(error, 409) && error.code !== 'busy' && error.code !== 'meaning_changed') || (isApiError(error, 422) && ['approver_required', 'invalid_approver', 'same_person'].includes(error.code));

/** Whether a read was refused because what it would show does not match what was recorded (REV-D8). */
export const isNotVerifiable = (error: unknown): boolean => isApiError(error, 409) && error.code === 'not_verifiable';

/** The draft of a target is of one evaluation's target: a proposal has the same key in every evaluation. */
export const draftKey = (evaluationId: string, targetKey: string) => `${evaluationId}|${targetKey}`;

/**
 * What a card starts its form with: the decision it shows, or nothing decided. Without its comment once
 * the target was `signed`: the next one says why what was signed changes, and is never the old one kept
 * by inertia (REV-D2).
 */
export const draftOf = (current: DecisionView | undefined, signed = false): Draft => ({
  base: current?.id ?? null,
  decision: current?.decision,
  comment: signed ? '' : (current?.comment ?? ''),
  statement: current?.correctedStatement ?? '',
  severity: current?.correctedSeverity ?? '',
  value: current?.correctedValue ?? '',
});

/**
 * What the reviewer is writing on a card and has not saved: kept by the page, so folding a group or
 * a card leaving the list loses nothing; with the decision it was started on (`base`), the one it
 * replaces, never whatever the card shows when it is sent; whether it is on its way to the server
 * (`saving`), why it was refused (`failure`) and whether it would be lost (`unsaved`: isUnsaved).
 */
export type Draft = {
  base: string | null;
  decision: Decision | undefined;
  comment: string;
  statement: string;
  severity: FindingSeverity | '';
  value: string;
  saving?: boolean;
  failure?: unknown;
  unsaved?: boolean;
  /** The target was already signed when this was written: its comment is about changing what was signed. */
  signed?: boolean;
};

/**
 * What a card's form goes on with: the draft kept for it while it has something unsaved or is of the
 * decision the card shows, or a new one. Once the target is `signed`, a draft from before never
 * brings in the comment it began with, which was the old decision's (REV-D2): one with nothing unsaved
 * is let go, and one with something keeps the rest.
 */
export function resumed(kept: Draft | undefined, current: DecisionView | undefined, signed: boolean): Draft {
  if (!kept) return draftOf(current, signed);
  if (!signed || kept.signed) return kept.unsaved || kept.base === (current?.id ?? null) ? kept : draftOf(current, signed);
  if (!kept.unsaved) return draftOf(current, signed);
  return kept.comment !== '' && kept.comment === current?.comment ? { ...kept, comment: '' } : kept;
}

/**
 * Whether a draft says something the saved decision does not: one put back as it was is nothing to
 * save. A correction's fields count only in a correction; they are kept in case it is chosen again.
 */
export function isUnsaved(draft: Draft, current: DecisionView | undefined, signed = false): boolean {
  const saved = draftOf(current, signed);
  const said = ['base', 'decision', 'comment', ...(draft.decision === 'corrected' ? (['statement', 'severity', 'value'] as const) : [])] as const;
  return draft.saving === true || draft.failure !== undefined || said.some((field) => draft[field] !== saved[field]);
}

/**
 * The request of a manual finding under the key of its content: the one an equal request already went
 * with (`sent`, by content), so an attempt repeated because its answer was lost adds nothing twice, or
 * its own. Only a request that is really sent goes through here.
 */
export function underItsKey(sent: Map<string, string>, request: ManualFindingRequest): ManualFindingRequest {
  const { idempotencyKey, ...content } = request;
  const of = JSON.stringify(content);
  const key = sent.get(of) ?? idempotencyKey;
  sent.set(of, key);
  return { ...content, idempotencyKey: key };
}

/**
 * The decision in force for each target when a submission was signed, by the server's own rule
 * (REV-D4, buildReviewRecord): of those taken by then, the one no other of them supersedes. Never the
 * last of the list: two decisions can share their millisecond.
 */
export function decisionsSigned(history: readonly DecisionView[], submittedAt: string) {
  const made = history.filter((d) => Date.parse(d.decidedAt) <= Date.parse(submittedAt));
  const superseded = new Set(made.map((d) => d.supersedesId));
  return decisionsByTarget(made.filter((d) => !superseded.has(d.id)));
}

/** The numbers of the submissions signed with something written at `instant`: undoing it needs its reason (REV-D2). */
export const submittedSince = (instant: string, submissions: readonly SubmissionView[]): number[] => submissions.filter((s) => Date.parse(instant) <= Date.parse(s.submittedAt)).map((s) => s.number);

/** Whether a signed submission covered any decision of the target: every later one needs its comment (REV-D2). */
export const targetSigned = (key: string, history: readonly DecisionView[], submissions: readonly SubmissionView[]) => history.some((d) => targetKey(d.target) === key && submittedSince(d.decidedAt, submissions).length > 0);

/** The numbers of the submissions a decision was signed in. */
export const signedIn = (decision: DecisionView, history: readonly DecisionView[], submissions: readonly SubmissionView[]): number[] =>
  submissions.filter((s) => decisionsSigned(history, s.submittedAt).get(targetKey(decision.target))?.id === decision.id).map((s) => s.number);

/** Why someone may not approve a QA review (REV-D5), as far as the page can tell; undefined when it cannot. */
export type SegregationReason = 'creator' | 'author' | 'decided' | 'wrote' | 'signed' | 'requested';

/**
 * The first condition of REV-D5 that `userId` meets on this review, from what the page holds: the
 * case's creator and its head revision's author, whoever decided, wrote or retracted something in the
 * review, whoever sent it signed, and whoever asked for the evaluation it reviews. An author of an
 * earlier revision is not known here: the server's `same_person` stands, said in general terms.
 */
export function segregationReason(
  userId: string,
  facts: { creator: string; headAuthor: string; review: Pick<ReviewView, 'decisionHistory' | 'manualFindings' | 'submissions'> | null; requester: string | null },
): SegregationReason | undefined {
  const r = facts.review;
  if (facts.creator === userId) return 'creator';
  if (facts.headAuthor === userId) return 'author';
  if (r?.decisionHistory.some((d) => d.decidedBy.userId === userId)) return 'decided';
  if (r?.manualFindings.some((f) => f.createdBy.userId === userId || f.retracted?.by.userId === userId)) return 'wrote';
  if (r?.submissions.some((s) => s.submittedBy.userId === userId)) return 'signed';
  if (facts.requester === userId) return 'requested';
  return undefined;
}
