import { TERMINAL_STATES, type EvaluationDetail, type EvaluationEstimateView, type EvaluationRequested, type EvaluationState, type EvaluationView, type ReadDocumentView } from '@mezq/contracts/evaluations';
import type { CaseState } from '@mezq/contracts/cases';
import type { ReviewTabView } from '@mezq/contracts/reviews';
import { api, query } from '../../api.ts';
import { caseBase } from './data.ts';
import { isNotVerifiable } from './review-data.ts';

// The reads and orders of /api/orgs/:slug/cases/:caseId/evaluations (T23). Their query keys start
// with [account, 'org', slug, 'cases'], so a change to the case refreshes them too.

const base = (slug: string, caseId: string) => `${caseBase(slug, caseId)}/evaluations`;

// The history and the detail are read again every few seconds while an evaluation runs: polls
// (POLL_HEADER), so a tab left open on a running evaluation never keeps the session alive (IDN-D4).
export const listEvaluations = (slug: string, caseId: string, revisionId: string) => api<{ items: EvaluationView[] }>(`${base(slug, caseId)}${query({ revisionId })}`, { poll: true });
export const readEvaluation = (slug: string, caseId: string, evaluationId: string) => api<EvaluationDetail>(`${base(slug, caseId)}/${encodeURIComponent(evaluationId)}`, { poll: true });
export const readEstimate = (slug: string, caseId: string) => api<EvaluationEstimateView>(`${base(slug, caseId)}/estimate`);
export const requestEvaluation = (slug: string, caseId: string, body: { revisionId: string; idempotencyKey: string; reason?: string }) =>
  api<EvaluationRequested>(base(slug, caseId), { method: 'POST', body });
export const rerunEvaluation = (slug: string, caseId: string, evaluationId: string, body: { idempotencyKey: string; reason: string }) =>
  api<EvaluationRequested>(`${base(slug, caseId)}/${encodeURIComponent(evaluationId)}/reruns`, { method: 'POST', body });

export const isTerminal = (state: EvaluationState) => TERMINAL_STATES.includes(state);
/** How often a running evaluation is read again: there is no push (no SSE), and a run takes minutes. */
export const POLL_MS = 3_000;

/**
 * The next read of the evaluation under review, which the case says is completed: until the copy held
 * says so too. The evaluation tab may have left one from before: running, or failed and run again since.
 */
export const untilCompleted = (held: EvaluationDetail | undefined): number | false => (held !== undefined && held.evaluation.state !== 'completed' ? POLL_MS : false);

/** The linked documents an evaluation did not read whole, or that nobody can say it did: in part, not at all, without some of their pages, or with those not recorded. */
export const notReadWhole = (documents: readonly ReadDocumentView[]) => documents.filter((d) => d.entered !== 'whole' || d.pagesWithoutText === null || d.pagesWithoutText.length > 0);
/** Whether something of a document is known not to have been read; otherwise it is only not recorded. */
export const knownUnread = (d: ReadDocumentView) => d.entered !== 'whole' || (d.pagesWithoutText !== null && d.pagesWithoutText.length > 0);

/** Whether the month has room for another run (AI-D4); the server decides again. */
export const budgetCovers = (estimate: EvaluationEstimateView) => estimate.remainingMicroUsd >= estimate.maxReservationMicroUsd;

/**
 * Whether a query under a case key prefix (`[account…, 'org', slug, 'cases']`) is not one of the
 * evaluations' own: judged by the domain segment right after the prefix, never by any segment (an
 * organization may be called `evaluations`).
 */
export const outsideEvaluations = (casesKey: readonly unknown[]) => (query: { queryKey: readonly unknown[] }) => query.queryKey[casesKey.length] !== 'evaluations';

/** The state of each evaluation in a history read, by id: what the next read is compared with. */
export const statesOf = (items: readonly EvaluationView[]) => new Map(items.map((e) => [e.id, e.state]));

/**
 * The evaluations of a history read that this page saw running and that have ended since, whichever
 * one is shown: the case they belong to changed (evaluated, its mark cleared).
 */
export function endedSince(previous: ReadonlyMap<string, EvaluationState> | undefined, items: readonly EvaluationView[]): EvaluationView[] {
  if (!previous) return [];
  return items.filter((e) => isTerminal(e.state) && previous.has(e.id) && !isTerminal(previous.get(e.id) as EvaluationState));
}

/**
 * Whether the case as read says otherwise than the history: it is marked as being evaluated and no
 * evaluation runs (it ended before this page first read it), or the other way round (another tab
 * asked for one). Either way the case is read again.
 */
export const caseDisagrees = (caseEvaluating: boolean, items: readonly EvaluationView[]) => caseEvaluating !== items.some((e) => !isTerminal(e.state));

/**
 * The evaluation the case is on, of its head revision's history (newest first): the last completed
 * one, while the case stands on one. A failed or running one after it changes nothing yet, and an
 * older one is never run again over it (EVL-D8).
 */
export const currentEvaluation = (caseState: CaseState, items: readonly EvaluationView[]) =>
  caseState === 'evaluated' || caseState === 'in_approval' || caseState === 'review_approved' ? items.find((e) => e.state === 'completed') : undefined;

/**
 * Why an ended evaluation is not offered «Run again», as the server would refuse it (EVL-D8): the case
 * was submitted again after it, or a later one completed; undefined when it can be.
 */
export function notRerunnable(evaluation: EvaluationView, submittedAt: string | null, items: readonly EvaluationView[]): 'earlier_submission' | 'later_completed' | undefined {
  const at = (iso: string) => Date.parse(iso);
  if (submittedAt !== null && at(evaluation.requestedAt) < at(submittedAt)) return 'earlier_submission';
  return items.some((e) => e.state === 'completed' && at(e.requestedAt) > at(evaluation.requestedAt)) ? 'later_completed' : undefined;
}

/**
 * What asking for an evaluation, or running one again, knows of the work on the current evaluation's
 * QA review (decisions, manual findings not retracted), which stays there when the next one supersedes
 * it (stage E5): `loading` before the review was read and while it is read again (the older answer may
 * be stale); `unknown` when its last read failed, whatever an older read said; `not_verifiable` when it
 * was refused because the review does not match what was recorded, which only another evaluation
 * leaves behind; else `yes` or `no`. Nothing is confirmed on `loading` or `unknown`.
 */
export function decisionsState(read: { data: ReviewTabView | undefined; isError: boolean; isFetching: boolean; error?: unknown }): 'loading' | 'yes' | 'no' | 'unknown' | 'not_verifiable' {
  if (read.isFetching) return 'loading';
  if (read.isError && isNotVerifiable(read.error)) return 'not_verifiable';
  if (read.isError) return 'unknown';
  if (!read.data) return 'loading';
  const review = read.data.review;
  if (!review || review.evaluationId !== read.data.evaluationId || review.state !== 'open') return 'no';
  return review.decisions.length > 0 || review.manualFindings.some((f) => f.retracted === null) ? 'yes' : 'no';
}
