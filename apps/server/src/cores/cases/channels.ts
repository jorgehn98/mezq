import { CASE_CONTENT_SCHEMA_VERSION, caseContentV1, type CaseContentV1, type CaseDocumentRole, type EvidenceKind, type RuleResult } from '@mezq/contracts/cases';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { Cases as CasesTable, DB as CasesDB, RevisionDocuments, Revisions, RuleRuns } from '../../kernel/db/types/cases.ts';
import type { CaseState } from '@mezq/contracts/cases';
import type { Role } from '@mezq/contracts/orgs';
import { editorRole, editsAs, isEditor, rolesForWrite } from './access.ts';
import { canonicalJson } from '../../kernel/hash.ts';
import { RULESET_VERSION, runRules, type LinkedVersion } from './rules/rules.ts';
import { revisionHash, sortedLinks, type RevisionLink } from './revision.ts';

/**
 * Reads of a case's revisions, shared by the core's commands and the channels E4 and E5 use inside
 * their own transaction (same connection, seen through this schema, under the caller's tenant
 * scope). Every query also names the organization.
 */
export const casesView = <DB>(trx: Transaction<DB>) => (trx as unknown as Kysely<CasesDB>).withoutPlugins().withSchema('cases');

type CaseRow = Selectable<CasesTable>;

/** A stored revision whose content or links no longer give its hash: never served (CAS-D4). */
export class CaseIntegrityError extends Error {
  readonly revisionId: string;
  constructor(revisionId: string) {
    super(`case revision ${revisionId} does not match its hash`);
    this.name = 'CaseIntegrityError';
    this.revisionId = revisionId;
  }
}

export interface StoredRevision {
  row: Selectable<Revisions>;
  content: CaseContentV1;
  links: RevisionLink[];
}

/** A stored revision's hash; null when its content holds a value no hash can cover (canonicalJson), which only a change outside this core writes. */
function hashOfStored(content: unknown, links: readonly RevisionLink[]): string | null {
  try {
    return revisionHash(content, links);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/**
 * Verifies stored revisions against their hashes (CAS-D4, CAS-D9) and gives each with its links and
 * its content parsed by the schema of its version. The hash is recomputed over the content and the
 * links exactly as stored, never over what the parser returns, which trims and normalizes: a
 * changed row fails even when the schema would bring it back to the original. Throws
 * CaseIntegrityError on the first revision that does not match.
 */
export function verifyRevisions(rows: readonly Selectable<Revisions>[], linkRows: readonly Selectable<RevisionDocuments>[]): StoredRevision[] {
  return rows.map((row) => {
    const links = sortedLinks(
      linkRows
        .filter((l) => l.revision_id === row.id)
        .map((l) => ({
          role: l.role as CaseDocumentRole,
          evidenceKind: l.evidence_kind as EvidenceKind | null,
          documentId: l.document_id,
          versionId: l.document_version_id,
          sha256: l.version_sha256,
        })),
    );
    if (hashOfStored(row.content, links) !== row.content_sha256) throw new CaseIntegrityError(row.id);
    // v1 is the only schema so far; a v2 adds its parser here and v1 revisions keep this one (CAS-D2).
    if (row.content_schema_version !== CASE_CONTENT_SCHEMA_VERSION) throw new CaseIntegrityError(row.id);
    const parsed = caseContentV1.safeParse(row.content);
    if (!parsed.success) throw new CaseIntegrityError(row.id);
    return { row, content: parsed.data, links };
  });
}

/** A revision of the organization, verified (verifyRevisions); undefined when it has no such revision. */
export async function loadRevision<DB>(trx: Transaction<DB>, organizationId: string, revisionId: string): Promise<StoredRevision | undefined> {
  const db = casesView(trx);
  const row = await db.selectFrom('revisions').selectAll().where('organization_id', '=', organizationId).where('id', '=', revisionId).executeTakeFirst();
  if (!row) return undefined;
  const linkRows = await db.selectFrom('revision_documents').selectAll().where('organization_id', '=', organizationId).where('revision_id', '=', revisionId).execute();
  return verifyRevisions([row], linkRows)[0];
}

/** A stored rule run (CAS-D6): what the rules saw of each linked version, their results and the ruleset. */
export interface StoredRuleRun {
  id: string;
  revisionId: string;
  rulesetVersion: string;
  rulesetSha256: string;
  inputSha256: string;
  /** The rules' only "now". */
  submittedAt: Date;
  documents: LinkedVersion[];
  results: RuleResult[];
  passed: boolean;
}

export const ruleRunOf = (r: Selectable<RuleRuns>): StoredRuleRun => ({
  id: r.id,
  revisionId: r.revision_id,
  rulesetVersion: r.ruleset_version,
  rulesetSha256: r.ruleset_sha256,
  inputSha256: r.input_sha256,
  submittedAt: r.submitted_at,
  // Written by submit from runRules' own input and output.
  documents: r.documents as unknown as LinkedVersion[],
  results: r.results as unknown as RuleResult[],
  passed: r.passed,
});

/** The latest stored run of a revision, or of its passed ones only, by the instant the rules took as now (clock_timestamp() under the case's lock, CAS-D9). */
export async function latestRuleRun<DB>(trx: Transaction<DB>, organizationId: string, revisionId: string, only: { passed?: true } = {}): Promise<StoredRuleRun | null> {
  let query = casesView(trx).selectFrom('rule_runs').selectAll().where('organization_id', '=', organizationId).where('revision_id', '=', revisionId);
  if (only.passed) query = query.where('passed', '=', true);
  const row = await query.orderBy('submitted_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst();
  return row ? ruleRunOf(row) : null;
}

/**
 * What E4 evaluates and E5 signs: one revision, immutable and verified against its hash, with its
 * links as they were linked (each version and its SHA-256) and the rule run of the submission that
 * made it ready for evaluation, if any, which names its ruleset's version and hash.
 */
export interface RevisionSnapshot {
  caseId: string;
  revisionId: string;
  number: number;
  contentSchemaVersion: number;
  content: CaseContentV1;
  contentSha256: string;
  documents: RevisionLink[];
  ruleRun: StoredRuleRun | null;
}

/** The snapshot of a revision of the organization in scope (see RevisionSnapshot), or undefined. Throws CaseIntegrityError on a hash mismatch. */
export async function revisionSnapshot<DB>(trx: Transaction<DB>, organizationId: string, revisionId: string): Promise<RevisionSnapshot | undefined> {
  const revision = await loadRevision(trx, organizationId, revisionId);
  if (!revision) return undefined;
  const { row } = revision;
  return {
    caseId: row.case_id,
    revisionId: row.id,
    number: row.number,
    contentSchemaVersion: row.content_schema_version,
    content: revision.content,
    contentSha256: row.content_sha256,
    documents: revision.links,
    ruleRun: await latestRuleRun(trx, organizationId, row.id, { passed: true }),
  };
}

/** What E4 evaluates, as beginEvaluation hands it over. */
export interface EvaluationStart extends RevisionSnapshot {
  /** The revision had a completed evaluation before (it is evaluated, or was before a reopening): a new one needs a reason (E4). */
  previouslyEvaluated: boolean;
  /** The role that authorized the actor, read in this transaction, for E4's audit event (CAS-D8). */
  actorRole: Role;
}

/** Submitted: the submitted revision is the head, and E4 may evaluate it (CAS-D3, CAS-D11). The one list of both. */
export const SUBMITTED_STATES: readonly CaseState[] = ['ready_for_evaluation', 'evaluated'];
/** The states whose evaluation_id is the completed evaluation of the submitted revision (CAS-D11, CAS-D12). */
const EVALUATED_STATES: readonly CaseState[] = ['evaluated', 'in_approval', 'review_approved'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * E4 starts evaluating a case's submitted revision (CAS-D3, CAS-D11): inside E4's transaction the
 * case is locked; `actorUserId` must be allowed to write it (CAS-D8: an active writing member who
 * created it or reviews it, never its approver, membership held until the commit; `forbidden`
 * otherwise); it must be ready for evaluation or evaluated (evaluating again) with `revisionId` as
 * its submission (`stale` otherwise) and not already being evaluated. It is marked so: until E4 ends
 * the evaluation (endEvaluation), nothing edits, reopens, resubmits or withdraws it. Returns the
 * revision's snapshot, whether it was evaluated before and the actor's role.
 */
export async function beginEvaluation<DB>(
  trx: Transaction<DB>,
  organizationId: string,
  caseId: string,
  revisionId: string,
  actorUserId: string,
): Promise<EvaluationStart | 'not_found' | 'forbidden' | 'not_ready' | 'stale' | 'in_progress'> {
  if (!UUID.test(caseId)) return 'not_found';
  const db = casesView(trx);
  const row = await db.selectFrom('cases').selectAll().where('organization_id', '=', organizationId).where('id', '=', caseId).forUpdate().executeTakeFirst();
  if (!row) return 'not_found';
  const actorRole = await editsAs(trx, organizationId, row, actorUserId);
  if (!actorRole) return 'forbidden';
  if (!SUBMITTED_STATES.includes(row.state as CaseState)) return 'not_ready';
  if (row.submitted_revision_id !== revisionId) return 'stale';
  if (row.evaluation_started_at !== null) return 'in_progress';
  await db.updateTable('cases').set({ evaluation_started_at: sql<Date>`now()`, updated_at: sql<Date>`now()` }).where('id', '=', caseId).execute();
  const snapshot = (await revisionSnapshot(trx, organizationId, revisionId)) as RevisionSnapshot;
  // evaluation_id names the last completed evaluation of the head, kept across a reopening and
  // cleared by a save; the submitted revision is the head (CAS-D3).
  return { ...snapshot, previouslyEvaluated: row.evaluation_id !== null, actorRole };
}

/** How E4's evaluation of a case ended: completed, with its id, or not (failed, outcome unknown). */
export type EvaluationOutcome = { kind: 'completed'; evaluationId: string } | { kind: 'not_completed' };

/**
 * E4 ends the evaluation beginEvaluation marked (CAS-D11), inside E4's transaction: `completed`
 * moves the case to `evaluated` with the evaluation's id, `not_completed` leaves its state
 * (ready for evaluation, or evaluated from an earlier one); both clear the mark. Idempotent: without
 * the mark nothing changes, `unchanged` when the outcome is the one already recorded (a repeated
 * end, also once the case is in approval or approved with that evaluation, which it leaves alone),
 * `not_in_progress` otherwise. `stale` when `revisionId` is not the case's submission.
 */
export async function endEvaluation<DB>(
  trx: Transaction<DB>,
  organizationId: string,
  caseId: string,
  revisionId: string,
  outcome: EvaluationOutcome,
): Promise<'done' | 'unchanged' | 'not_found' | 'stale' | 'not_in_progress'> {
  if (outcome.kind === 'completed' && !UUID.test(outcome.evaluationId)) throw new TypeError('an evaluation id is a UUID');
  if (!UUID.test(caseId)) return 'not_found';
  const db = casesView(trx);
  const row = await db
    .selectFrom('cases')
    .select(['state', 'submitted_revision_id', 'evaluation_started_at', 'evaluation_id'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', caseId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) return 'not_found';
  if (row.submitted_revision_id !== revisionId) return 'stale';
  if (row.evaluation_started_at === null) {
    // A completed end repeated after the case went on to approval (CAS-D12) still names its evaluation: it is recorded, and the approval is left alone.
    const recorded = outcome.kind === 'not_completed' || (EVALUATED_STATES.includes(row.state as CaseState) && row.evaluation_id === outcome.evaluationId);
    return recorded ? 'unchanged' : 'not_in_progress';
  }
  await db
    .updateTable('cases')
    .set(
      outcome.kind === 'completed'
        ? { state: 'evaluated', evaluation_id: outcome.evaluationId, evaluation_started_at: null, updated_at: sql<Date>`now()` }
        : { evaluation_started_at: null, updated_at: sql<Date>`now()` },
    )
    .where('id', '=', caseId)
    .execute();
  return 'done';
}

/** A run of the organization by its id (CAS-D6): the one an evaluation names (`rule_run_id`), for E5 to rebuild a submission's record (REV-D4). Undefined when there is none. */
export async function ruleRun<DB>(trx: Transaction<DB>, organizationId: string, ruleRunId: string): Promise<StoredRuleRun | undefined> {
  if (!UUID.test(ruleRunId)) return undefined;
  const row = await casesView(trx).selectFrom('rule_runs').selectAll().where('organization_id', '=', organizationId).where('id', '=', ruleRunId).executeTakeFirst();
  return row ? ruleRunOf(row) : undefined;
}

/**
 * Whether a stored run still is what the rules gave on `revision` (CAS-D6): its input hash, which a QA
 * review's record signs, from the content, what the rules saw of each linked version and its instant;
 * and, under the ruleset this server runs, its results, by running them again. An earlier ruleset's
 * code is gone: its failed results are compared with the ones the evaluation froze (evaluationProblem).
 */
export function ruleRunStands(run: StoredRuleRun, revision: Pick<RevisionSnapshot, 'revisionId' | 'content'>): boolean {
  if (run.revisionId !== revision.revisionId) return false;
  // Stored as JSON: a row that lost its shape is not what the rules gave either.
  const whole = (list: readonly unknown[]) => Array.isArray(list) && list.every((item) => typeof item === 'object' && item !== null);
  if (!whole(run.documents) || !whole(run.results)) return false;
  try {
    const again = runRules({ content: revision.content, documents: run.documents, submittedAt: run.submittedAt });
    if (again.inputSha256 !== run.inputSha256) return false;
    return run.rulesetVersion !== RULESET_VERSION || (run.passed === again.passed && canonicalJson(run.results) === canonicalJson(again.results));
  } catch (error) {
    // Nor is one with a value no hash can cover (canonicalJson).
    if (error instanceof TypeError) return false;
    throw error;
  }
}

/** What E5 shows and checks of a case (CAS-D12): its reference, title, state, revisions, evaluation and assignment, as stored now. */
export interface CaseHeader {
  caseId: string;
  /** DEV-0001. */
  reference: string;
  /** The head revision's title, as the lists show it. */
  title: string | null;
  state: CaseState;
  headRevisionId: string;
  /** The submitted revision, always the head; null outside the submitted states. */
  submittedRevisionId: string | null;
  submittedAt: Date | null;
  /** The last completed evaluation of the head (CAS-D11); always set in evaluated, in_approval and review_approved. */
  evaluationId: string | null;
  evaluationInProgress: boolean;
  createdBy: string;
  reviewerUserId: string;
  approverUserId: string | null;
}

const headerOf = (row: CaseRow): CaseHeader => ({
  caseId: row.id,
  reference: row.reference,
  title: row.title,
  state: row.state as CaseState,
  headRevisionId: row.head_revision_id,
  submittedRevisionId: row.submitted_revision_id,
  submittedAt: row.submitted_at,
  evaluationId: row.evaluation_id,
  evaluationInProgress: row.evaluation_started_at !== null,
  createdBy: row.created_by,
  reviewerUserId: row.reviewer_user_id,
  approverUserId: row.approver_user_id,
});

/** The case row of the organization, locked until the caller's transaction ends with `lock`; undefined when it has no such case. */
async function caseRow<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, lock: boolean): Promise<CaseRow | undefined> {
  if (!UUID.test(caseId)) return undefined;
  const query = casesView(trx).selectFrom('cases').selectAll().where('organization_id', '=', organizationId).where('id', '=', caseId);
  return lock ? query.forUpdate().executeTakeFirst() : query.executeTakeFirst();
}

/** The case's header (CaseHeader), read without a lock; undefined when the organization has no such case. */
export async function caseHeader<DB>(trx: Transaction<DB>, organizationId: string, caseId: string): Promise<CaseHeader | undefined> {
  const row = await caseRow(trx, organizationId, caseId, false);
  return row && headerOf(row);
}

/**
 * Who created the case and who saved any of its revisions (CAS-D8): none of them ever approves it.
 * E5 adds who decided and who signed, which this core does not see (REV-D5). Ids in no given order;
 * empty when the organization has no such case.
 */
export async function caseAuthors<DB>(trx: Transaction<DB>, organizationId: string, caseId: string): Promise<string[]> {
  if (!UUID.test(caseId)) return [];
  const db = casesView(trx);
  const row = await db.selectFrom('cases').select('created_by').where('organization_id', '=', organizationId).where('id', '=', caseId).executeTakeFirst();
  if (!row) return [];
  const revisions = await db.selectFrom('revisions').select('created_by').distinct().where('organization_id', '=', organizationId).where('case_id', '=', caseId).execute();
  return [...new Set([row.created_by, ...revisions.map((r) => r.created_by)])];
}

/**
 * How a user stands towards a case for E5 (CAS-D8, CAS-D12), the one way reviews applies the case's
 * writing rule without copying it: the case (locked until the caller's transaction ends with
 * `lock`), whether the user is in an editor's place (its creator or assigned reviewer, and not its
 * assigned approver: `isEditor`), the role they would write in now (`editsAs`: that place, an
 * active membership with a writing role and an account not deactivated; null otherwise), whether
 * they are its assigned approver, and the roles of their active membership (empty when they are not
 * an active member or their account is deactivated), held share-locked until the caller's
 * transaction ends when `lock` is set. Without `lock` nothing is locked, so it also runs in a
 * read-only snapshot (REV-D6): what it answers then is advice, and the command checks again locked.
 */
export interface ReviewAccess {
  case: CaseHeader;
  isEditor: boolean;
  editsAs: Role | null;
  isAssignedApprover: boolean;
  roles: Role[];
}

/** The user's ReviewAccess to the case; undefined when the organization has no such case. */
export async function reviewAccess<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, userId: string, options: { lock: boolean }): Promise<ReviewAccess | undefined> {
  const row = await caseRow(trx, organizationId, caseId, options.lock);
  if (!row) return undefined;
  const roles = (await rolesForWrite(trx, organizationId, userId, { hold: options.lock })) ?? [];
  return {
    case: headerOf(row),
    isEditor: isEditor(row, userId),
    editsAs: isEditor(row, userId) ? editorRole(roles) : null,
    isAssignedApprover: row.approver_user_id === userId,
    roles,
  };
}

/**
 * The reviewer sent the QA review to approval (CAS-D12), inside the reviews core's transaction: the
 * case is locked; `actorUserId` must be allowed to write it (CAS-D8, membership held; `forbidden`
 * otherwise); it must be evaluated with no evaluation in progress (`not_ready`), `revisionId` its
 * submitted revision and head and `evaluationId` its evaluation (`stale`), and it needs an assigned
 * approver (`approver_required`). It moves to `in_approval`, where only endApproval and a
 * reassignment change it. No event of its own: reviews records the submission in the same transaction.
 */
export async function beginApproval<DB>(
  trx: Transaction<DB>,
  organizationId: string,
  caseId: string,
  input: { revisionId: string; evaluationId: string; actorUserId: string },
): Promise<'done' | 'not_found' | 'forbidden' | 'not_ready' | 'stale' | 'approver_required'> {
  const row = await caseRow(trx, organizationId, caseId, true);
  if (!row) return 'not_found';
  if (!(await editsAs(trx, organizationId, row, input.actorUserId))) return 'forbidden';
  if (row.state !== 'evaluated' || row.evaluation_started_at !== null) return 'not_ready';
  if (row.submitted_revision_id !== input.revisionId || row.head_revision_id !== input.revisionId || row.evaluation_id !== input.evaluationId) return 'stale';
  if (row.approver_user_id === null) return 'approver_required';
  await casesView(trx).updateTable('cases').set({ state: 'in_approval', updated_at: sql<Date>`now()` }).where('id', '=', caseId).execute();
  return 'done';
}

/** How an approval ended: the approver returned the QA review to its reviewer, or approved it. */
export type ApprovalOutcome = 'returned' | 'approved';

/**
 * The approval of a case ends (CAS-D12), inside the reviews core's transaction, which has checked
 * who acts: from `in_approval`, `returned` moves it back to `evaluated` and `approved` to
 * `review_approved`. Idempotent: the same outcome again is `unchanged`; `stale` when `revisionId`
 * is not the case's submitted revision (reopened since an approval: nothing left to end), and
 * `not_in_approval` otherwise. No event of its own: reviews records it in the same transaction.
 *
 * `unchanged` only says the case is already in the outcome's state: it does not tell one approval
 * cycle from another, nor `evaluated` after a return from `evaluated` that never was in approval.
 * The caller checks the state of its own submission (submitted, returned, approved) under the
 * case's lock before calling, and treats `unchanged` as a repetition only when its own rows say so.
 */
export async function endApproval<DB>(
  trx: Transaction<DB>,
  organizationId: string,
  caseId: string,
  revisionId: string,
  outcome: ApprovalOutcome,
): Promise<'done' | 'unchanged' | 'not_found' | 'stale' | 'not_in_approval'> {
  const row = await caseRow(trx, organizationId, caseId, true);
  if (!row) return 'not_found';
  if (row.submitted_revision_id !== revisionId) return 'stale';
  const next: CaseState = outcome === 'returned' ? 'evaluated' : 'review_approved';
  if (row.state !== 'in_approval') return row.state === next ? 'unchanged' : 'not_in_approval';
  await casesView(trx).updateTable('cases').set({ state: next, updated_at: sql<Date>`now()` }).where('id', '=', caseId).execute();
  return 'done';
}