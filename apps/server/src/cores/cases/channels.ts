import { CASE_CONTENT_SCHEMA_VERSION, caseContentV1, type CaseContentV1, type CaseDocumentRole, type EvidenceKind, type RuleResult } from '@mezq/contracts/cases';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { DB as CasesDB, RevisionDocuments, Revisions, RuleRuns } from '../../kernel/db/types/cases.ts';
import type { CaseState } from '@mezq/contracts/cases';
import type { Role } from '@mezq/contracts/orgs';
import { editsAs } from './access.ts';
import type { LinkedVersion } from './rules/rules.ts';
import { revisionHash, sortedLinks, type RevisionLink } from './revision.ts';

/**
 * Reads of a case's revisions, shared by the core's commands and the channels E4 and E5 use inside
 * their own transaction (same connection, seen through this schema, under the caller's tenant
 * scope). Every query also names the organization.
 */
export const casesView = <DB>(trx: Transaction<DB>) => (trx as unknown as Kysely<CasesDB>).withoutPlugins().withSchema('cases');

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
    if (revisionHash(row.content, links) !== row.content_sha256) throw new CaseIntegrityError(row.id);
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
 * end), `not_in_progress` otherwise. `stale` when `revisionId` is not the case's submission.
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
    const recorded = outcome.kind === 'not_completed' || (row.state === 'evaluated' && row.evaluation_id === outcome.evaluationId);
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
