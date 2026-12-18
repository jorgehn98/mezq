import type { EvaluationErrorCode } from '@mezq/contracts/evaluations';
import type { Kysely, Transaction } from 'kysely';
import type { DB as EvaluationsDB } from '../../kernel/db/types/evaluations.ts';
import { defineAction, type AuditActor } from '../audit/index.ts';
import type { AiError, CompletionProfileId } from '../ai/index.ts';

// What the evaluations core shares between its commands, its jobs and its reads.

export type EvaluationsDb = Kysely<EvaluationsDB>;
export type Trx = Transaction<EvaluationsDB>;

/** Runs one evaluation's run: freeze (once per evaluation), the dispatch fence and the one generation call. */
export const RUN_JOB = 'evaluations.run';
/** Settles the ai.calls of a run whose outcome is unknown and that nobody else will settle (AI-D4). */
export const RECONCILE_JOB = 'evaluations.reconcile';
/** Attempts of a run's job: a retry repeats the freeze, never a dispatched call (the fence). */
export const RUN_ATTEMPTS = 3;
/** After a run's dispatch, when its call can no longer be in flight: the profile's 180 s plus the route lookup (AI-D2). */
export const RECONCILE_AFTER_MS = 5 * 60_000;

/** The generation profile of every run (AI-D1); T25 chooses the model. */
export const COMPLETION_PROFILE: CompletionProfileId = 'completion-sonnet-5-5';
/** The consumers named in ai.calls. */
export const CONSUMER = { retrieve: 'evaluations.retrieve', run: 'evaluations.run' } as const;

/** A member acting on an evaluation, as the audit trail records them; the role comes from cases (CAS-D8). */
export type Actor = Omit<AuditActor, 'role'> & { userId: string };
export const SYSTEM: AuditActor = { userId: null, name: null, email: null, role: 'system' };

// The audited actions, on the stream of the organization that owns the case: identifiers, counts,
// hashes, codes and whole micro-USD only, never content. A reevaluation and a rerun need a reason.
export const actions = {
  requested: defineAction('evaluations.evaluation.requested', { reason: 'optional' }),
  reevaluationRequested: defineAction('evaluations.evaluation.reevaluation_requested', { reason: 'required' }),
  rerunRequested: defineAction('evaluations.evaluation.rerun_requested', { reason: 'required' }),
  completed: defineAction('evaluations.evaluation.completed', { reason: 'optional' }),
  failed: defineAction('evaluations.evaluation.failed', { reason: 'optional' }),
  outcomeUnknown: defineAction('evaluations.evaluation.outcome_unknown', { reason: 'optional' }),
};

/**
 * A run's code for each failure of ai (stage E4, «Ciclo, valla y leases» 6): `record_failed` is an
 * unknown outcome (the call may have run); a request refused before sending, by a bad parameter or a
 * profile changed under its id, is `refused`.
 */
export const AI_FAILURE: Record<AiError['code'], EvaluationErrorCode> = {
  budget_exhausted: 'budget_exhausted',
  rejected_route: 'rejected_route',
  outcome_unknown: 'outcome_unknown',
  record_failed: 'outcome_unknown',
  unavailable: 'unavailable',
  refused: 'refused',
  invalid_output: 'invalid_output',
  profile_mismatch: 'refused',
  invalid_request: 'refused',
};

const KNOWN_CODES: readonly EvaluationErrorCode[] = [
  'corpus_unavailable',
  'case_too_large',
  'context_too_large',
  'budget_exhausted',
  'lease_expired',
  'language_mismatch',
  'pseudonym_terms_changed',
  'refused',
  'unavailable',
  'rejected_route',
  'invalid_output',
];

/** A failed job's stored code as a run's: its own when the core knows it, otherwise `unavailable` (a database or a worker that failed). */
export const runCodeOf = (jobCode: string): EvaluationErrorCode => (KNOWN_CODES as readonly string[]).includes(jobCode) ? (jobCode as EvaluationErrorCode) : 'unavailable';