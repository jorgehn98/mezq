import type { Transaction } from 'kysely';
import { listEvents } from '../audit/index.ts';
import { revisionSnapshot, ruleRun } from '../cases/index.ts';
import { versionsForCase } from '../documents/index.ts';
import { evaluationForReview, evaluationManifest, listEvaluations, runsOfRevision } from '../evaluations/index.ts';
import { userProfiles } from '../identity/index.ts';
import { organizationName } from '../organizations/index.ts';
import type { SignatureView } from '@mezq/contracts/reviews';
import type { ReviewReport } from '../reviews/index.ts';
import { ReportModelError, type ReportInput } from './model.ts';

// What the report of an approved QA review is drawn from, read through the other cores' channels in
// the caller's transaction (a read-only snapshot, EXP-D4): the approved review as reviews verified it,
// and everything else the model prints as it is now. Something missing is a ReportModelError: the
// report would print something other than what was signed.

const APPROVED_EVENT = 'reviews.review.approved';

const missing = (what: string): never => {
  throw new ReportModelError(`${what} is missing`);
};

/**
 * The `reviews.review.approved` event of the approval signature: the head of the organization's
 * stream when it was signed. It names the record and the manifest signed then: a signature rewritten
 * with its rows since would still verify against them, and not against the chained event.
 */
async function approvalEvent<DB>(trx: Transaction<DB>, organizationId: string, reviewId: string, { id: signatureId, recordSha256, manifestSha256 }: SignatureView) {
  let cursor: string | undefined;
  for (;;) {
    const page = await listEvents(trx, organizationId, { action: APPROVED_EVENT, objectType: 'review', objectId: reviewId }, { cursor, limit: 200 });
    const event = page.items.find((e) => e.newValues?.signature_id === signatureId);
    if (event && (event.newValues?.record_sha256 !== recordSha256 || event.newValues.manifest_sha256 !== manifestSha256)) throw new ReportModelError(`signature ${signatureId} is not the one its audit event recorded`);
    if (event) return { eventId: event.id, seq: event.seq, hash: event.hash };
    if (page.nextCursor === null) return missing(`the approval event of signature ${signatureId}`);
    cursor = page.nextCursor;
  }
}

/** The report input of `report` (reviewForReport's, verified), read in the caller's transaction. */
export async function readReportInput<DB>(trx: Transaction<DB>, organizationId: string, report: ReviewReport): Promise<ReportInput> {
  const { review, record } = report;
  const revision = (await revisionSnapshot(trx, organizationId, review.revisionId)) ?? missing(`revision ${review.revisionId}`);
  const rules = (await ruleRun(trx, organizationId, review.ruleRunId)) ?? missing(`rule run ${review.ruleRunId}`);
  const evaluation = (await evaluationForReview(trx, organizationId, review.evaluationId)) ?? missing(`evaluation ${review.evaluationId}`);
  const manifest = (await evaluationManifest(trx, organizationId, review.evaluationId)) ?? missing(`the manifest of evaluation ${review.evaluationId}`);
  const evaluations = await listEvaluations(trx, organizationId, review.caseId, review.revisionId);
  const runs = await runsOfRevision(trx, organizationId, review.caseId, review.revisionId);
  const versions = await versionsForCase(trx, organizationId, revision.documents.map((d) => d.versionId));
  const name = (await organizationName(trx, organizationId)) ?? missing(`organization ${organizationId}`);
  const auditHead = await approvalEvent(trx, organizationId, review.id, report.signatures.approval);

  // Everyone the model names by their name now: who returned, decided, wrote a manual finding or asked
  // for an evaluation or a rerun. Who signed is named as the signature copied them.
  const people = new Set<string>([
    ...[report, ...report.earlierReviews].flatMap((r) => r.submissions.flatMap((s) => (s.returned ? [s.returned.by] : []))),
    ...record.findings.map((f) => f.decision.decidedBy),
    ...record.proposals.map((p) => p.decision.decidedBy),
    ...record.manualFindings.map((m) => m.createdBy),
    ...evaluations.map((e) => e.requestedBy.userId),
    ...[...runs.values()].flat().map((r) => r.requestedBy.userId),
  ]);
  const profiles = await userProfiles(trx, [...people]);

  return {
    organization: { id: organizationId, name },
    caseReference: report.caseReference,
    revision,
    library: [...versions.values()].map((v) => ({ versionId: v.versionId, name: v.name, number: v.number })),
    ruleRun: rules,
    evaluation,
    manifest,
    evaluations,
    runs,
    record,
    recordSha256: report.recordSha256,
    submissions: report.submissions,
    earlierReviews: report.earlierReviews,
    signatures: report.signatures,
    manualPassages: report.manualPassages,
    auditHead,
    names: Object.fromEntries([...people].map((id) => [id, profiles.get(id)?.displayName ?? null])),
  };
}