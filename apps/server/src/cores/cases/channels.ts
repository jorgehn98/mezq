import { CASE_CONTENT_SCHEMA_VERSION, caseContentV1, type CaseContentV1, type CaseDocumentRole, type EvidenceKind, type RuleResult } from '@mezq/contracts/cases';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { DB as CasesDB, RevisionDocuments, Revisions, RuleRuns } from '../../kernel/db/types/cases.ts';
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

/**
 * E4 starts evaluating a case's submitted revision (CAS-D3): inside E4's transaction the case is
 * locked, must still be ready for evaluation with `revisionId` as its submission (`stale` otherwise)
 * and not already being evaluated, and is marked so: until E4 ends the evaluation through a channel
 * of this core, nothing edits, reopens, resubmits or withdraws it. Returns the revision's snapshot.
 */
export async function beginEvaluation<DB>(
  trx: Transaction<DB>,
  organizationId: string,
  caseId: string,
  revisionId: string,
): Promise<RevisionSnapshot | 'not_found' | 'not_ready' | 'stale' | 'in_progress'> {
  const db = casesView(trx);
  const row = await db
    .selectFrom('cases')
    .select(['state', 'submitted_revision_id', 'evaluation_started_at'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', caseId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) return 'not_found';
  if (row.state !== 'ready_for_evaluation') return 'not_ready';
  if (row.submitted_revision_id !== revisionId) return 'stale';
  if (row.evaluation_started_at !== null) return 'in_progress';
  await db.updateTable('cases').set({ evaluation_started_at: sql<Date>`now()`, updated_at: sql<Date>`now()` }).where('id', '=', caseId).execute();
  return (await revisionSnapshot(trx, organizationId, revisionId)) as RevisionSnapshot;
}
