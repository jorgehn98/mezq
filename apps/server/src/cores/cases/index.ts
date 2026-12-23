// The cases core's channels (docs/decisions/cases.md). Other cores and the composition layer import from here only.
export { createCases, type Actor, type CaseRefusal, type Cases, type CasesOptions } from './cases.ts';
export {
  beginApproval,
  beginEvaluation,
  caseAuthors,
  caseHeader,
  CaseIntegrityError,
  endApproval,
  endEvaluation,
  reviewAccess,
  revisionSnapshot,
  ruleRun,
  ruleRunStands,
  type ApprovalOutcome,
  type CaseHeader,
  type EvaluationOutcome,
  type EvaluationStart,
  type ReviewAccess,
  type RevisionSnapshot,
  type StoredRuleRun,
} from './channels.ts';
export { rolesOfAssignee } from './access.ts';
export type { RevisionLink } from './revision.ts';
export { RULESET, RULESET_VERSION, type LinkedVersion } from './rules/rules.ts';
