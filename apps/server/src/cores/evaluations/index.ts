// The evaluations core's channels (decision 0016, docs/decisions/evaluations.md). The composition
// layer and E5 import from here only.
export { COMPLETION_PROFILE, RECONCILE_JOB, RUN_ATTEMPTS, RUN_JOB, type Actor } from './actions.ts';
export {
  estimate,
  evaluationDetail,
  evaluationForReview,
  evaluationIdsOfCase,
  evaluationManifest,
  evaluationRequesters,
  listEvaluations,
  MAX_RESERVATION_MICRO_USD,
  PASSAGE_PAGE_MAX,
  passagesByIds,
  runsOfRevision,
  snapshotPassages,
  verifyQuote,
} from './channels.ts';
export { evaluationProblem } from './integrity.ts';
export { EvaluationIntegrityError } from './stored.ts';
export { createEvaluations, type EvaluationRefusal, type Evaluations, type EvaluationsOptions, type Requested } from './evaluations.ts';
export type { CorpusReader } from './snapshot.ts';
export type { CitationCheck } from './verify.ts';