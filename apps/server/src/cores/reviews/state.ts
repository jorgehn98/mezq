import type { EvaluationManifest, EvaluationReview, EvaluationView, FindingKind, FindingSection, FindingSeverity, SnapshotPassageView } from '@mezq/contracts/evaluations';
import type { Locale } from '@mezq/contracts';
import type { Role } from '@mezq/contracts/orgs';
import {
  instantText,
  MEANING_OF_SIGNATURE,
  reviewRecordV1,
  type Decision,
  type DecisionTargetRef,
  type ProposalSection,
  type ReviewRecordV1,
  type SignatureKind,
  type SignatureMethod,
  type SignatureView,
} from '@mezq/contracts/reviews';
import type { SignatureMeaningCode } from '@mezq/contracts/signatures';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { Decisions, ManualCitations, ManualFindingRetractions, ManualFindings, Returns, Reviews, Signatures, Submissions } from '../../kernel/db/types/reviews.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { CaseIntegrityError, revisionSnapshot, ruleRun, ruleRunStands, type RevisionSnapshot, type StoredRuleRun } from '../cases/index.ts';
import { EvaluationIntegrityError, evaluationForReview, evaluationManifest, evaluationProblem, evaluationRequesters, listEvaluations, passagesByIds } from '../evaluations/index.ts';
import { ReviewIntegrityError, reviewsView } from './actions.ts';
import { buildReviewRecord, proposalsOf, ReviewRecordError, reviewRecordSha256, type RecordDecision, type RecordManualFinding } from './record.ts';

// The rows of a QA review and what the cores below give about its evaluation, read in the caller's
// transaction, and the checks every read of a submission makes (REV-D3, REV-D4): the record rebuilt
// from the rows with its own instant, each signature's manifest, and the evaluation's findings,
// citations and snapshot against the hashes the record signs.

export type ReviewRow = Selectable<Reviews>;

export interface ReviewRows {
  review: ReviewRow;
  /** Every decision, superseded ones included, oldest first. */
  decisions: Selectable<Decisions>[];
  manualFindings: Selectable<ManualFindings>[];
  retractions: Selectable<ManualFindingRetractions>[];
  citations: Selectable<ManualCitations>[];
  /** By number. */
  submissions: Selectable<Submissions>[];
  returns: Selectable<Returns>[];
  signatures: Selectable<Signatures>[];
}

/** The QA review of an evaluation of the case, locked until the caller's transaction ends with `lock` (after the case's lock: the order is case, QA review, audit). */
export async function reviewOf<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, evaluationId: string, lock: boolean): Promise<ReviewRow | undefined> {
  const query = reviewsView(trx).selectFrom('reviews').selectAll().where('organization_id', '=', organizationId).where('case_id', '=', caseId).where('evaluation_id', '=', evaluationId);
  return lock ? query.forUpdate().executeTakeFirst() : query.executeTakeFirst();
}

/** Every row of a QA review. */
export async function reviewRows<DB>(trx: Transaction<DB>, organizationId: string, review: ReviewRow): Promise<ReviewRows> {
  const db = reviewsView(trx);
  const [decisions, manualFindings, submissions] = await Promise.all([
    db.selectFrom('decisions').selectAll().where('organization_id', '=', organizationId).where('review_id', '=', review.id).orderBy('decided_at').orderBy('id').execute(),
    db.selectFrom('manual_findings').selectAll().where('organization_id', '=', organizationId).where('review_id', '=', review.id).orderBy('created_at').orderBy('id').execute(),
    db.selectFrom('submissions').selectAll().where('organization_id', '=', organizationId).where('review_id', '=', review.id).orderBy('number').execute(),
  ]);
  const findingIds = manualFindings.map((m) => m.id);
  const submissionIds = submissions.map((s) => s.id);
  const [retractions, citations, returns, signatures] = await Promise.all([
    findingIds.length === 0 ? [] : db.selectFrom('manual_finding_retractions').selectAll().where('organization_id', '=', organizationId).where('manual_finding_id', 'in', findingIds).execute(),
    findingIds.length === 0 ? [] : db.selectFrom('manual_citations').selectAll().where('organization_id', '=', organizationId).where('manual_finding_id', 'in', findingIds).orderBy('ordinal').execute(),
    submissionIds.length === 0 ? [] : db.selectFrom('returns').selectAll().where('organization_id', '=', organizationId).where('submission_id', 'in', submissionIds).execute(),
    submissionIds.length === 0 ? [] : db.selectFrom('signatures').selectAll().where('organization_id', '=', organizationId).where('submission_id', 'in', submissionIds).execute(),
  ]);
  return { review, decisions, manualFindings, retractions, citations, submissions, returns, signatures };
}

/**
 * The instant the database clock gives now, truncated to milliseconds as timestamptz(3) keeps it
 * (REV-D4): read after the case's lock, it orders a submission after everything written before it.
 */
export async function clockNow<DB>(trx: Transaction<DB>): Promise<Date> {
  const { rows } = await sql<{ at: Date }>`select date_trunc('milliseconds', clock_timestamp()) as at`.execute(trx);
  return (rows[0] as { at: Date }).at;
}

/** What the cores below give about the reviewed evaluation, as the record needs it. */
export interface Evaluated {
  revision: RevisionSnapshot;
  ruleRun: StoredRuleRun;
  evaluation: EvaluationReview;
  manifest: EvaluationManifest;
  /** Every evaluation of the revision. */
  evaluationsOfRevision: EvaluationView[];
  /** Everyone who asked for an evaluation of the revision or a rerun of one (REV-D5). */
  requesters: string[];
}

/** An evaluation checked whole, with the revision and the rule run it evaluated. */
export type VerifiedEvaluation = Pick<Evaluated, 'evaluation' | 'manifest' | 'revision' | 'ruleRun'>;

/**
 * An evaluation with what it evaluated, checked: the revision against its hash, the rule run against
 * what the rules gave (ruleRunStands), and what people read of the evaluation against its hashes and
 * that run (evaluationProblem). What does not match otherwise, by its ids. `snapshot: false` leaves
 * out the snapshot's own hash, the one check whose cost grows with the documents, for a list that
 * shows nothing of the evaluation.
 */
export async function verifiedEvaluation<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string, options: { snapshot: boolean } = { snapshot: true }): Promise<VerifiedEvaluation | string> {
  let evaluation: EvaluationReview | undefined;
  let manifest: EvaluationManifest | undefined;
  let revision: RevisionSnapshot | undefined;
  try {
    evaluation = await evaluationForReview(trx, organizationId, evaluationId);
    manifest = await evaluationManifest(trx, organizationId, evaluationId);
    revision = manifest && (await revisionSnapshot(trx, organizationId, manifest.revisionId));
  } catch (error) {
    if (!(error instanceof EvaluationIntegrityError || error instanceof CaseIntegrityError)) throw error;
    return error.message;
  }
  if (!evaluation || !manifest) return `evaluation ${evaluationId} is missing`;
  const run = manifest.ruleset.runId === null ? undefined : await ruleRun(trx, organizationId, manifest.ruleset.runId);
  if (!revision || !run) return `the revision or the rule run of evaluation ${evaluationId} is missing`;
  if (!ruleRunStands(run, revision)) return `rule run ${run.id} is not what the rules gave`;
  const problem = await evaluationProblem(trx, organizationId, evaluationId, { ...options, ruleResults: run.results });
  return problem === null ? { evaluation, manifest, revision, ruleRun: run } : `evaluation ${evaluationId}: ${problem}`;
}

/** The evaluation a QA review reviews (verifiedEvaluation) and the others of its revision. ReviewIntegrityError when it does not verify. */
export async function evaluated<DB>(trx: Transaction<DB>, organizationId: string, review: Pick<ReviewRow, 'id' | 'case_id' | 'revision_id' | 'evaluation_id'>, options?: { snapshot: boolean }): Promise<Evaluated> {
  const checked = await verifiedEvaluation(trx, organizationId, review.evaluation_id, options);
  if (typeof checked === 'string') throw new ReviewIntegrityError(review.id, checked);
  if (checked.revision.revisionId !== review.revision_id) throw new ReviewIntegrityError(review.id, `evaluation ${review.evaluation_id} is of another revision`);
  const [evaluationsOfRevision, requesters] = await Promise.all([
    listEvaluations(trx, organizationId, review.case_id, review.revision_id),
    evaluationRequesters(trx, organizationId, review.case_id, review.revision_id),
  ]);
  return { ...checked, evaluationsOfRevision, requesters };
}

/**
 * The passages the manual quotes name, by id, each checked (REV-D6): of the reviewed evaluation's
 * snapshot, with the handle the quote names, and with a content whose SHA-256, recomputed here, is
 * the `passage_content_sha256` signed with the quote (not only the hash its row says). Every read
 * and the preparation of every signature and return go through it. ReviewIntegrityError otherwise.
 */
export async function verifiedManualPassages<DB>(trx: Transaction<DB>, organizationId: string, rows: ReviewRows): Promise<Map<string, SnapshotPassageView>> {
  const ids = rows.citations.map((c) => c.passage_id);
  const passages = ids.length === 0 ? [] : await passagesByIds(trx, organizationId, rows.review.evaluation_id, ids);
  const byId = new Map(passages.map((p) => [p.id, p]));
  for (const c of rows.citations) {
    const passage = byId.get(c.passage_id);
    if (!passage || passage.handle !== c.passage_handle || passage.contentSha256 !== c.passage_content_sha256 || sha256Hex(passage.content) !== c.passage_content_sha256) {
      throw new ReviewIntegrityError(rows.review.id, `the passage of a quote of manual finding ${c.manual_finding_id} does not match`);
    }
  }
  return byId;
}

/** Whether an evaluation of the case ended with a result to review, by its state alone: nothing of the result is read. */
export async function isCompleted<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, evaluationId: string): Promise<boolean> {
  const evaluation = (await listEvaluations(trx, organizationId, caseId)).find((e) => e.id === evaluationId);
  return evaluation?.state === 'completed' && evaluation.currentRun.state === 'completed';
}

/** What a reviewer decides: every finding of the reviewed run and every proposal that kept a value (REV-D2). */
export function targetsOf(evaluation: EvaluationReview): { key: string; target: DecisionTargetRef; downgraded: boolean; aiValue: string | null }[] {
  return [
    ...evaluation.findings.map((f) => ({ key: `finding:${f.id}`, target: { kind: 'finding' as const, findingId: f.id }, downgraded: f.downgraded, aiValue: null })),
    ...proposalsOf(evaluation.sections).map((p) => ({ key: `proposal:${p.section}`, target: { kind: 'proposal' as const, section: p.section }, downgraded: false, aiValue: p.aiValue })),
  ];
}

export const targetOfRow = (d: Pick<Selectable<Decisions>, 'target_kind' | 'finding_id' | 'section'>): DecisionTargetRef =>
  d.target_kind === 'finding' ? { kind: 'finding', findingId: d.finding_id as string } : { kind: 'proposal', section: d.section as ProposalSection };
export const targetKey = (t: DecisionTargetRef) => (t.kind === 'finding' ? `finding:${t.findingId}` : `proposal:${t.section}`);

/** The current decision of each target: the head of its chain, the one no other decision supersedes. */
export function currentDecisions(decisions: readonly Selectable<Decisions>[]): Map<string, Selectable<Decisions>> {
  const superseded = new Set(decisions.flatMap((d) => (d.supersedes_id === null ? [] : [d.supersedes_id])));
  return new Map(decisions.filter((d) => !superseded.has(d.id)).map((d) => [targetKey(targetOfRow(d)), d]));
}

/**
 * Whether a signed submission covered a row written at `at` (REV-D2): it was there when one was
 * signed. Undoing it then needs its reason. Rows written after a submission always carry a later
 * instant (REV-D6).
 */
export const covered = (submissions: readonly Pick<Selectable<Submissions>, 'submitted_at'>[], at: Date) => submissions.some((s) => at <= s.submitted_at);

/** The sections the evaluation left as insufficient evidence: they propose nothing to decide. */
export const insufficientSections = (evaluation: Pick<EvaluationReview, 'sections'>): FindingSection[] => evaluation.sections.filter((s) => s.status === 'insufficient_evidence').map((s) => s.section);

/** Targets without a current decision. */
export function undecided(evaluation: EvaluationReview, decisions: readonly Selectable<Decisions>[]): number {
  const current = currentDecisions(decisions);
  return targetsOf(evaluation).filter((t) => !current.has(t.key)).length;
}

const recordDecision = (d: Selectable<Decisions>): RecordDecision => ({
  id: d.id,
  supersedesId: d.supersedes_id,
  target: targetOfRow(d),
  decision: d.decision as Decision,
  correctedStatement: d.corrected_statement,
  correctedSeverity: d.corrected_severity as FindingSeverity | null,
  correctedValue: d.corrected_value,
  comment: d.comment,
  decidedBy: d.decided_by,
  decidedRole: d.decided_role as Role,
  decidedAt: d.decided_at,
});

function recordManualFindings(rows: ReviewRows): RecordManualFinding[] {
  const retracted = new Map(rows.retractions.map((r) => [r.manual_finding_id, r.retracted_at]));
  return rows.manualFindings.map((m) => ({
    id: m.id,
    section: m.section as FindingSection,
    kind: m.kind as FindingKind,
    severity: m.severity as FindingSeverity,
    statement: m.statement,
    createdBy: m.created_by,
    createdRole: m.created_role as Role,
    createdAt: m.created_at,
    retractedAt: retracted.get(m.id) ?? null,
    citations: rows.citations
      .filter((c) => c.manual_finding_id === m.id)
      .map((c) => ({
        ordinal: c.ordinal,
        evaluationId: c.evaluation_id,
        passageId: c.passage_id,
        handle: c.passage_handle,
        passageContentSha256: c.passage_content_sha256,
        quote: c.quote,
        matchStart: c.match_start,
        matchEnd: c.match_end,
      })),
  }));
}

/**
 * The record of a submission at `asOf` (REV-D4): every row as it is, and the instant, so a stored
 * submission is rebuilt with its own values whatever came after it.
 */
export function recordOf(
  organizationId: string,
  caseReference: string,
  ev: Evaluated,
  rows: ReviewRows,
  submission: { asOf: Date; number: number; previousRecordSha256: string | null },
): ReviewRecordV1 {
  const { review } = rows;
  return buildReviewRecord({
    organizationId,
    caseReference,
    revision: ev.revision,
    ruleRun: ev.ruleRun,
    evaluation: ev.evaluation,
    manifest: ev.manifest,
    evaluationsOfRevision: ev.evaluationsOfRevision,
    review: { id: review.id, evaluationId: review.evaluation_id, runId: review.run_id, outputSha256: review.output_sha256 },
    submissionNumber: submission.number,
    previousRecordSha256: submission.previousRecordSha256,
    asOf: submission.asOf,
    decisions: rows.decisions.map(recordDecision),
    manualFindings: recordManualFindings(rows),
  });
}

/** The columns a signature's manifest covers: all of them but the manifest itself. */
export type SignatureFields = {
  id: string;
  organizationId: string;
  submissionId: string;
  kind: SignatureKind;
  signerUserId: string;
  signerName: string;
  /** The account's email when signing; null in a signature of before it was part of the manifest (v1). */
  signerEmail: string | null;
  signerRole: Role;
  meaningCode: SignatureMeaningCode;
  meaningVersion: number;
  meaningLocale: Locale;
  meaningText: string;
  declarationVersion: number;
  /** ISO 8601 UTC with milliseconds. */
  signedAt: string;
  method: SignatureMethod;
  recordSha256: string;
  previousSignatureSha256: string | null;
};

/** v2 is v1 with the signer's email. */
export const SIGNATURE_MANIFEST_SCHEMA = 'mezq.signature-manifest.v2';
const SIGNATURE_MANIFEST_SCHEMA_V1 = 'mezq.signature-manifest.v1';

/** A signature's manifest (REV-D3): the RFC 8785 SHA-256 of every column but itself, under its schema's name. One without an email is of v1, which had none. */
export function signatureManifestSha256({ signerEmail, ...v1 }: SignatureFields): string {
  return sha256Hex(canonicalJson(signerEmail === null ? { schema: SIGNATURE_MANIFEST_SCHEMA_V1, ...v1 } : { schema: SIGNATURE_MANIFEST_SCHEMA, ...v1, signerEmail }));
}

const signedAtOf = (s: Selectable<Signatures>) => instantText(s.signed_at) as string;

/** A stored signature's columns as its manifest covers them. */
export function signatureFields(s: Selectable<Signatures>): SignatureFields {
  return {
    id: s.id,
    organizationId: s.organization_id,
    submissionId: s.submission_id,
    kind: s.kind as SignatureKind,
    signerUserId: s.signer_user_id,
    signerName: s.signer_name,
    signerEmail: s.signer_email,
    signerRole: s.signer_role as Role,
    meaningCode: s.meaning_code as SignatureMeaningCode,
    meaningVersion: s.meaning_version,
    meaningLocale: s.meaning_locale as Locale,
    meaningText: s.meaning_text,
    declarationVersion: s.declaration_version,
    signedAt: signedAtOf(s),
    method: s.method as SignatureMethod,
    recordSha256: s.record_sha256,
    previousSignatureSha256: s.previous_signature_sha256,
  };
}

export function signatureView(s: Selectable<Signatures>): SignatureView {
  const f = signatureFields(s);
  return {
    id: f.id,
    kind: f.kind,
    signerName: f.signerName,
    signerEmail: f.signerEmail,
    signerRole: f.signerRole,
    meaningCode: f.meaningCode,
    meaningVersion: f.meaningVersion,
    meaningLocale: f.meaningLocale,
    meaningText: f.meaningText,
    declarationVersion: f.declarationVersion,
    signedAt: f.signedAt,
    method: f.method,
    recordSha256: f.recordSha256,
    previousSignatureSha256: f.previousSignatureSha256,
    manifestSha256: s.manifest_sha256,
  };
}

/** A submission whose record and signatures were checked against the rows. */
export interface VerifiedSubmission {
  row: Selectable<Submissions>;
  record: ReviewRecordV1;
  previousRecordSha256: string | null;
  reviewSignature: Selectable<Signatures>;
  approvalSignature: Selectable<Signatures> | null;
  returned: Selectable<Returns> | null;
}

/**
 * Every submission of the QA review, verified (REV-D3): each one's record is rebuilt from the rows
 * with its own instant, number and previous record, and must give the stored record and hash; each
 * one but the last was returned; each has its review signature, whose signer, role and instant are
 * the submission's, and an approval only on the last and of another person;
 * every signature's manifest is recomputed and must be the stored one, sign the submission's record
 * and, for an approval, chain the review signature; and the QA review's state is the one its last
 * submission leaves (none or returned: open; pending: submitted; approved). Throws
 * ReviewIntegrityError otherwise.
 */
export function verifySubmissions(organizationId: string, caseReference: string, ev: Evaluated, rows: ReviewRows): VerifiedSubmission[] {
  const reviewId = rows.review.id;
  const broken = (what: string): never => {
    throw new ReviewIntegrityError(reviewId, what);
  };
  let previousRecordSha256: string | null = null;
  const verified = rows.submissions.map((row, i) => {
    const where = `submission ${row.number}`;
    if (row.number !== i + 1) broken(`${where} is out of sequence`);
    let rebuilt: ReviewRecordV1 | undefined;
    try {
      rebuilt = recordOf(organizationId, caseReference, ev, rows, { asOf: row.submitted_at, number: row.number, previousRecordSha256 });
    } catch (error) {
      if (error instanceof ReviewRecordError) broken(`${where} cannot be rebuilt from its rows`);
      throw error;
    }
    const stored = reviewRecordV1.safeParse(row.record);
    if (!stored.success || reviewRecordSha256(stored.data) !== row.record_sha256 || reviewRecordSha256(rebuilt) !== row.record_sha256) {
      broken(`${where} does not match its record`);
    }
    const record = (stored as { data: ReviewRecordV1 }).data;
    const signatures = rows.signatures.filter((s) => s.submission_id === row.id);
    for (const s of signatures) {
      if (signatureManifestSha256(signatureFields(s)) !== s.manifest_sha256) broken(`signature ${s.id} does not match its manifest`);
      if (s.record_sha256 !== row.record_sha256 || s.meaning_code !== MEANING_OF_SIGNATURE[s.kind as SignatureKind]) broken(`signature ${s.id} does not sign ${where}`);
    }
    const reviewSignature = signatures.find((s) => s.kind === 'review') ?? broken(`${where} has no review signature`);
    // Who submitted, in what role and when is who signed it, in that role and then: the submission's
    // row is not covered by the manifest, so it must not say otherwise.
    if (row.submitted_by !== reviewSignature.signer_user_id || row.submitted_role !== reviewSignature.signer_role || row.submitted_at.getTime() !== reviewSignature.signed_at.getTime()) {
      broken(`${where} does not match its review signature`);
    }
    const approvalSignature = signatures.find((s) => s.kind === 'approval') ?? null;
    if (approvalSignature && approvalSignature.previous_signature_sha256 !== reviewSignature.manifest_sha256) broken(`signature ${approvalSignature.id} does not chain the review signature`);
    if (approvalSignature?.signer_user_id === reviewSignature.signer_user_id) broken(`${where} was reviewed and approved by one person`);
    const returned = rows.returns.find((r) => r.submission_id === row.id) ?? null;
    const last = i === rows.submissions.length - 1;
    if ((!last && returned === null) || (returned !== null && approvalSignature !== null) || (!last && approvalSignature !== null)) broken(`${where} does not end as its place in the chain says`);
    const submission = { row, record, previousRecordSha256, reviewSignature, approvalSignature, returned };
    previousRecordSha256 = row.record_sha256;
    return submission;
  });
  const last = verified.at(-1);
  const state = !last || last.returned ? 'open' : last.approvalSignature ? 'approved' : 'submitted';
  if (rows.review.state !== state) broken('its state does not follow its submissions');
  return verified;
}