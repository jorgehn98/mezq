import { TERMINAL_STATES, type EvaluationDetail, type EvaluationEstimateView, type EvaluationRequested, type EvaluationState, type EvaluationView } from '@mezq/contracts/evaluations';
import type { Messages } from '~/i18n';
import { api, ApiError, query } from '../../api.ts';
import { errorText } from '../../errors.ts';
import { caseBase } from './data.ts';

// The reads and orders of /api/orgs/:slug/cases/:caseId/evaluations (T23). Their query keys start
// with [account, 'org', slug, 'cases'], so a change to the case refreshes them too.

const base = (slug: string, caseId: string) => `${caseBase(slug, caseId)}/evaluations`;

export const listEvaluations = (slug: string, caseId: string, revisionId: string) => api<{ items: EvaluationView[] }>(`${base(slug, caseId)}${query({ revisionId })}`);
export const readEvaluation = (slug: string, caseId: string, evaluationId: string) => api<EvaluationDetail>(`${base(slug, caseId)}/${encodeURIComponent(evaluationId)}`);
export const readEstimate = (slug: string, caseId: string) => api<EvaluationEstimateView>(`${base(slug, caseId)}/estimate`);
export const requestEvaluation = (slug: string, caseId: string, body: { revisionId: string; idempotencyKey: string; reason?: string }) =>
  api<EvaluationRequested>(base(slug, caseId), { method: 'POST', body });
export const rerunEvaluation = (slug: string, caseId: string, evaluationId: string, body: { idempotencyKey: string; reason: string }) =>
  api<EvaluationRequested>(`${base(slug, caseId)}/${encodeURIComponent(evaluationId)}/reruns`, { method: 'POST', body });

export const isTerminal = (state: EvaluationState) => TERMINAL_STATES.includes(state);
/** How often a running evaluation is read again: there is no push (no SSE), and a run takes minutes. */
export const POLL_MS = 3_000;

/** Whether the launch dialog has room for another evaluation this month (AI-D4); the server decides again. */
export const budgetCovers = (estimate: EvaluationEstimateView) => estimate.remainingMicroUsd >= estimate.maxReservationMicroUsd;

/** What to tell the user about a refused order or a run's code: the evaluation's own words, else the API's. */
export function evaluationErrorText(m: Messages, error: unknown): string {
  const errors = m.app.evaluation.errors as Record<string, string>;
  return (error instanceof ApiError && errors[error.code]) || errorText(m, error);
}

/** A run's stored code in words; a code this screen does not know is never shown raw. */
export const runErrorText = (m: Messages, code: string | null) => (code && (m.app.evaluation.errors as Record<string, string>)[code]) || m.app.evaluation.errors.other;
