import { CASE_DOCUMENT_ROLES, RULE_IDS, type RuleResult } from '@mezq/contracts/cases';
import type { CitedPassageView, EvaluationManifest, EvaluationReview, EvaluationView, RunView } from '@mezq/contracts/evaluations';
import { REPORT_MODEL_SCHEMA, type ReportAnchor, type ReportDocument, type ReportFinding, type ReportModelV1, type ReportPerson, type ReportSubmission } from '@mezq/contracts/exports';
import type { Role } from '@mezq/contracts/orgs';
import { instantText, MEANING_OF_SIGNATURE, type ReviewRecordV1, type SignatureView } from '@mezq/contracts/reviews';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import type { RevisionSnapshot, StoredRuleRun } from '../cases/index.ts';

// The model of a QA review report (EXP-D4, `mezq.report.v1`): everything the PDF prints, as data and
// in no language. The renderer adds the labels of the PDF's language; the model has none, so the ES
// and the EN report share its `content_sha256` when both are drawn from the same input. A pure
// function of what the channels give. The decisions and manual findings come from the approved
// submission's record, the one both signatures signed, so the PDF prints what was signed; the rest
// is read when the report is generated, and some of it can change afterwards (the organization's
// and people's names, a document's name and whether it is still current, a corpus source's state,
// the evaluations' states): EXP-D4 says how the two languages get the same reading.

type Instant = Date | string;

/** A signed submission as `reviews` verified it, with the previous record its own record chains. */
export type SubmissionInput = {
  number: number;
  signedBy: { userId: string; name: string; email: string | null };
  role: Role;
  submittedAt: Instant;
  recordSha256: string;
  previousRecordSha256: string | null;
  returned: { by: string; role: Role; reason: string; at: Instant } | null;
};

export type ReportInput = {
  organization: { id: string; name: string };
  caseReference: string;
  revision: Pick<RevisionSnapshot, 'caseId' | 'revisionId' | 'number' | 'contentSha256' | 'content' | 'documents'>;
  /** The library's name and number of each linked version (`documents.versionsForCase`). */
  library: { versionId: string; name: string; number: number }[];
  ruleRun: Pick<StoredRuleRun, 'id' | 'rulesetVersion' | 'rulesetSha256' | 'inputSha256' | 'submittedAt' | 'results'>;
  /** The reviewed evaluation (`evaluationForReview`) and its manifest. */
  evaluation: Pick<EvaluationReview, 'evaluation' | 'sections' | 'findings' | 'passages' | 'questions'>;
  manifest: EvaluationManifest;
  /** Every evaluation of the revision (`listEvaluations`), the same the record lists, with their states as read now. */
  evaluations: Pick<EvaluationView, 'id' | 'revisionId' | 'requestedBy' | 'requestedAt' | 'reason' | 'state'>[];
  /** Every run of each of them, by its evaluation (`runsOfRevision`). */
  runs: ReadonlyMap<string, Pick<RunView, 'number' | 'requestedBy' | 'requestedAt' | 'reason' | 'state' | 'errorCode'>[]>;
  /** The approved submission's record and hash, verified by `reviews` against its rows. */
  record: ReviewRecordV1;
  recordSha256: string;
  /** Every submission of the QA review. */
  submissions: SubmissionInput[];
  /** The earlier signed QA reviews of the same revision, all of whose submissions were returned. */
  earlierReviews: { id: string; evaluationId: string; submissions: SubmissionInput[] }[];
  signatures: { review: SignatureView; approval: SignatureView };
  /** The passages the manual citations name (`evaluations.passagesByIds`). */
  manualPassages: (CitedPassageView & { id: string; contentSha256: string })[];
  /** The `reviews.review.approved` event. */
  auditHead: { eventId: string; seq: number; hash: string };
  /** The name of everyone the report names, by user id. */
  names: Record<string, string | null>;
};

/** An input the report cannot be drawn from: it would print something other than what was signed. Messages name identifiers only. */
export class ReportModelError extends Error {
  constructor(message: string) {
    super(`report model: ${message}`);
    this.name = 'ReportModelError';
  }
}

const fail = (message: string): never => {
  throw new ReportModelError(message);
};

/** A row's Date, or a view's text in the contract's form (INSTANT); anything else throws. */
const iso = (value: Instant, what: string): string => instantText(value) ?? fail(`${what} is not an instant in UTC with milliseconds`);

/** Code-unit order, never the locale's. */
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The anchor of a passage, field by field: nothing else of the input (its text, its id) reaches the model. */
const anchorOf = (p: CitedPassageView): ReportAnchor => ({
  kind: p.kind,
  path: p.path,
  role: p.role,
  sourceId: p.sourceId,
  sectionPath: [...p.sectionPath],
  pageLabelStart: p.pageLabelStart,
  pageLabelEnd: p.pageLabelEnd,
  document: p.document && { documentId: p.document.documentId, versionId: p.document.versionId, name: p.document.name, number: p.document.number, current: p.document.current },
  corpus: p.corpus && {
    sourceCode: p.corpus.sourceCode,
    sourceTitle: p.corpus.sourceTitle,
    edition: p.corpus.edition,
    language: p.corpus.language,
    state: p.corpus.state,
    licence: p.corpus.licence,
    attribution: p.corpus.attribution,
  },
});

const signatureOf = (s: SignatureView, kind: SignatureView['kind']): SignatureView => {
  if (s.kind !== kind || s.meaningCode !== MEANING_OF_SIGNATURE[kind]) fail(`signature ${s.id} is not the ${kind} signature`);
  return {
    id: s.id,
    kind: s.kind,
    signerName: s.signerName,
    signerEmail: s.signerEmail,
    signerRole: s.signerRole,
    meaningCode: s.meaningCode,
    meaningVersion: s.meaningVersion,
    meaningLocale: s.meaningLocale,
    meaningText: s.meaningText,
    declarationVersion: s.declarationVersion,
    signedAt: iso(s.signedAt, `signature ${s.id}`),
    method: s.method,
    recordSha256: s.recordSha256,
    previousSignatureSha256: s.previousSignatureSha256,
    manifestSha256: s.manifestSha256,
  };
};

const ruleOrder = (r: Pick<RuleResult, 'ruleId' | 'target' | 'params'>) => [RULE_IDS.indexOf(r.ruleId), r.target ?? '', canonicalJson(r.params)] as const;

/**
 * The model of the report of an approved QA review. Lists come out in a fixed order whatever the
 * input's: documents by role, document and version; failed rules by rule, target and parameters;
 * evaluations by `requestedAt` and id, and their runs by number; calls by attempt; submissions by
 * number, and the earlier reviews by their first one; the run's findings by
 * ordinal, then the manual ones as the record orders them. A finding's citations keep the order the
 * evaluation stored them in (`evaluationForReview` reads them by ordinal), and only verified ones
 * are printed: the PDF says each is a checked literal quote. Throws ReportModelError when the
 * record, the signatures, the submissions, the evaluations or the findings do not belong together:
 * the review signature chains nothing and the approval chains it, both sign the last submission's
 * record; every earlier submission was returned, those of an earlier review of the revision too, and
 * each record chains the one before; the
 * evaluations are exactly the record's; each finding is the record's, with its origin and whether
 * it was downgraded.
 */
export function buildReportModel(input: ReportInput): ReportModelV1 {
  const { record, revision, manifest, recordSha256 } = input;
  const { evaluation } = input.evaluation;
  const person = (userId: string): ReportPerson => (Object.hasOwn(input.names, userId) ? { userId, name: input.names[userId] ?? null } : fail(`user ${userId} has no name entry`));

  if (record.organizationId !== input.organization.id || record.caseId !== revision.caseId || record.caseReference !== input.caseReference) fail(`record of review ${record.reviewId} is of another case`);
  if (record.revision.id !== revision.revisionId || record.revision.contentSha256 !== revision.contentSha256 || record.ruleRun.id !== input.ruleRun.id) fail(`record of review ${record.reviewId} is of another revision or rule run`);
  if (record.evaluation.id !== evaluation.id || manifest.evaluationId !== evaluation.id || evaluation.revisionId !== revision.revisionId) fail(`evaluation ${evaluation.id} is not the record's`);

  const review = signatureOf(input.signatures.review, 'review');
  const approval = signatureOf(input.signatures.approval, 'approval');
  if (review.previousSignatureSha256 !== null || review.recordSha256 !== recordSha256 || approval.recordSha256 !== recordSha256 || approval.previousSignatureSha256 !== review.manifestSha256) fail(`signatures ${review.id} and ${approval.id} do not sign record ${recordSha256}`);

  /** The submissions of one QA review, in order and chained: all of them returned but, in the approved review, the last. */
  const chained = (given: readonly SubmissionInput[], reviewId: string, approvedLast: boolean) => {
    const ordered = [...given].sort((a, b) => a.number - b.number);
    ordered.forEach((s, i) => {
      const pending = approvedLast && i === ordered.length - 1;
      const previous = i === 0 ? null : (ordered[i - 1] as SubmissionInput).recordSha256;
      if (s.number !== i + 1 || s.previousRecordSha256 !== previous || (s.returned === null) !== pending) fail(`submission ${s.number} of review ${reviewId} breaks the chain of submissions`);
    });
    return ordered;
  };
  const submissionOf = (s: SubmissionInput): ReportSubmission => ({
    number: s.number,
    signedBy: { userId: s.signedBy.userId, name: s.signedBy.name, email: s.signedBy.email },
    role: s.role,
    signedAt: iso(s.submittedAt, `submission ${s.number}`),
    recordSha256: s.recordSha256,
    returned: s.returned && { by: person(s.returned.by), role: s.returned.role, reason: s.returned.reason, at: iso(s.returned.at, `return of submission ${s.number}`) },
  });
  const ordered = chained(input.submissions, record.reviewId, true);
  const earlierReviews = input.earlierReviews
    .map((r) => {
      if (r.id === record.reviewId || r.submissions.length === 0 || !input.evaluations.some((e) => e.id === r.evaluationId)) fail(`review ${r.id} is not an earlier one of revision ${revision.revisionId}`);
      return { id: r.id, evaluationId: r.evaluationId, submissions: chained(r.submissions, r.id, false).map(submissionOf) };
    })
    .sort((a, b) => byText(a.submissions[0]?.signedAt ?? '', b.submissions[0]?.signedAt ?? '') || byText(a.id, b.id));
  const approved = ordered.at(-1);
  if (!approved || approved.number !== record.submissionNumber || approved.recordSha256 !== recordSha256 || approved.previousRecordSha256 !== record.previousRecordSha256) fail(`the last submission is not the approved one (${record.submissionNumber})`);

  const partial = new Set(evaluation.partialDocumentVersionIds);
  const omitted = new Set(evaluation.omittedDocumentVersionIds);
  const pagesWithoutText = new Map(manifest.snapshot?.linkedDocuments.map((d) => [d.versionId, d.pagesWithoutText]));
  const documents: ReportDocument[] = revision.documents
    .map((link) => {
      const version = input.library.find((v) => v.versionId === link.versionId) ?? fail(`linked version ${link.versionId} has no library entry`);
      return {
        role: link.role,
        evidenceKind: link.evidenceKind,
        documentId: link.documentId,
        versionId: link.versionId,
        name: version.name,
        versionNumber: version.number,
        sha256: link.sha256,
        context: omitted.has(link.versionId) ? ('omitted' as const) : partial.has(link.versionId) ? ('partial' as const) : ('whole' as const),
        // Not recorded is not «none»: the report says it is unknown.
        pagesWithoutText: pagesWithoutText.get(link.versionId)?.toSorted((a, b) => a - b) ?? null,
      };
    })
    .sort((a, b) => CASE_DOCUMENT_ROLES.indexOf(a.role) - CASE_DOCUMENT_ROLES.indexOf(b.role) || byText(a.documentId, b.documentId) || byText(a.versionId, b.versionId));

  const failed = input.ruleRun.results
    .filter((r) => r.outcome === 'failed')
    .map((r) => ({ ruleId: r.ruleId, blocking: r.blocking, severity: r.severity, findingType: r.findingType, target: r.target, messageKey: r.messageKey, params: { ...r.params } }))
    .sort((a, b) => {
      const [x, y] = [ruleOrder(a), ruleOrder(b)];
      return x[0] - y[0] || byText(x[1], y[1]) || byText(x[2], y[2]);
    });

  // The same evaluations as the record, each with the three fields it signed: id, who asked and when.
  const signedEvaluations = record.evaluationsOfRevision.map((e) => canonicalJson([e.id, e.requestedBy, e.requestedAt])).sort(byText);
  const givenEvaluations = input.evaluations.map((e) => canonicalJson([e.id, e.requestedBy.userId, iso(e.requestedAt, `evaluation ${e.id}`)])).sort(byText);
  if (canonicalJson(givenEvaluations) !== canonicalJson(signedEvaluations)) fail(`the evaluations given are not the ${signedEvaluations.length} of record ${recordSha256}`);
  const evaluations = input.evaluations
    .map((e) => {
      if (e.revisionId !== revision.revisionId) fail(`evaluation ${e.id} is of another revision`);
      const runs = [...(input.runs.get(e.id) ?? [])].sort((a, b) => a.number - b.number);
      if (runs.length === 0 || runs.some((r, i) => r.number !== i + 1) || runs.at(-1)?.state !== e.state) fail(`the runs of evaluation ${e.id} are not all its own`);
      return {
        id: e.id,
        requestedBy: person(e.requestedBy.userId),
        requestedAt: iso(e.requestedAt, `evaluation ${e.id}`),
        reason: e.reason,
        state: e.state,
        runs: runs.map((r) => ({ number: r.number, requestedBy: person(r.requestedBy.userId), requestedAt: iso(r.requestedAt, `run ${r.number} of evaluation ${e.id}`), reason: r.reason, state: r.state, errorCode: r.errorCode })),
      };
    })
    .sort((a, b) => byText(a.requestedAt, b.requestedAt) || byText(a.id, b.id));

  const run = manifest.runs.find((r) => r.runId === record.evaluation.runId) ?? fail(`run ${record.evaluation.runId} is not in the manifest`);
  const snapshot = manifest.snapshot ?? fail(`evaluation ${evaluation.id} has no snapshot`);
  if (run.outputSha256 !== record.evaluation.outputSha256 || run.resultSha256 !== record.evaluation.resultSha256 || snapshot.sha256 !== record.evaluation.snapshotSha256) fail(`manifest of evaluation ${evaluation.id} is not the record's`);

  const passages = new Map(input.evaluation.passages.map((p) => [p.handle, p]));
  const signed = new Map(record.findings.map((f) => [f.findingId, f]));
  if (signed.size !== input.evaluation.findings.length) fail(`the findings of evaluation ${evaluation.id} are not the record's`);
  const runFindings: ReportFinding[] = [...input.evaluation.findings]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((f) => {
      const entry = signed.get(f.id) ?? fail(`finding ${f.id} is not in the record`);
      if (entry.origin !== f.origin || entry.downgraded !== f.downgraded) fail(`finding ${f.id} is not the one the record signed`);
      const d = entry.decision;
      return {
        id: f.id,
        origin: f.origin,
        section: f.section,
        kind: f.kind,
        severity: f.severity,
        statement: f.statement,
        messageKey: f.messageKey,
        params: f.params && { ...f.params },
        ruleRef: f.ruleRef && { ruleId: f.ruleRef.ruleId, target: f.ruleRef.target },
        downgraded: f.downgraded,
        aiGenerated: f.aiGenerated,
        citations: f.citations
          .filter((c) => c.verified)
          .map((c) => ({ quote: c.quote, anchor: anchorOf(passages.get(c.passageHandle) ?? fail(`citation ${c.id} names no passage`)) })),
        decision: {
          decision: d.decision,
          correctedStatement: d.correctedStatement,
          correctedSeverity: d.correctedSeverity,
          comment: d.comment,
          decidedBy: person(d.decidedBy),
          decidedRole: d.decidedRole,
          decidedAt: d.decidedAt,
        },
        author: null,
      };
    });

  const manualPassages = new Map(input.manualPassages.map((p) => [p.id, p]));
  const manualFindings: ReportFinding[] = record.manualFindings.map((m) => ({
    id: m.id,
    origin: 'manual',
    section: m.section,
    kind: m.kind,
    severity: m.severity,
    statement: m.statement,
    messageKey: null,
    params: null,
    ruleRef: null,
    downgraded: false,
    aiGenerated: false,
    citations: m.citations.map((c) => {
      const passage = manualPassages.get(c.passageId);
      if (!passage || passage.contentSha256 !== c.passageContentSha256) fail(`manual citation of passage ${c.passageId} does not match it`);
      return { quote: c.quote, anchor: anchorOf(passage as CitedPassageView) };
    }),
    decision: null,
    author: { by: person(m.createdBy), role: m.createdRole, at: m.createdAt },
  }));

  return {
    schema: REPORT_MODEL_SCHEMA,
    organization: { id: input.organization.id, name: input.organization.name },
    case: { id: revision.caseId, reference: input.caseReference },
    revision: { id: revision.revisionId, number: revision.number, contentSha256: revision.contentSha256, content: revision.content, documents },
    review: { id: record.reviewId, submissionNumber: record.submissionNumber, recordSha256 },
    auditHead: { eventId: input.auditHead.eventId, seq: input.auditHead.seq, hash: input.auditHead.hash },
    signatures: { review, approval },
    submissions: ordered.map(submissionOf),
    earlierReviews,
    ruleRun: { id: input.ruleRun.id, rulesetVersion: input.ruleRun.rulesetVersion, rulesetSha256: input.ruleRun.rulesetSha256, inputSha256: input.ruleRun.inputSha256, submittedAt: iso(input.ruleRun.submittedAt, `rule run ${input.ruleRun.id}`), failed },
    evaluations,
    evaluation: {
      id: evaluation.id,
      language: evaluation.language,
      runId: run.runId,
      profile: { id: run.profile.id, hash: run.profile.hash },
      calls: [...run.calls].sort((a, b) => a.attempt - b.attempt || byText(a.callId, b.callId)).map((c) => ({ attempt: c.attempt, status: c.status, provider: c.provider, model: c.model })),
      prompt: { version: run.prompt.version, sha256: run.prompt.sha256 },
      outputSchema: { version: run.outputSchema.version, sha256: run.outputSchema.sha256 },
      retrievalVersion: snapshot.retrievalVersion,
      corpusRelease: { id: snapshot.corpusRelease.id, number: snapshot.corpusRelease.number, manifestSha256: snapshot.corpusRelease.manifestSha256 },
      ruleset: { version: manifest.ruleset.version, sha256: manifest.ruleset.sha256 },
      snapshotSha256: snapshot.sha256,
      // What this run sent; the snapshot's is of the messages in clear, under the prompt it was frozen with.
      inputSha256: run.inputSha256 ?? fail(`run ${run.runId} has no input hash`),
      outputSha256: record.evaluation.outputSha256,
      resultSha256: record.evaluation.resultSha256,
      pseudonymization: { enabled: snapshot.pseudonymization.enabled, termCount: snapshot.pseudonymization.termCount, schemeVersion: snapshot.pseudonymization.schemeVersion },
      contextTruncated: evaluation.contextTruncated,
    },
    sections: input.evaluation.sections.flatMap((s) => (s.status === null ? [] : [{ section: s.section, status: s.status }])),
    proposals: record.proposals.map((p) => ({
      section: p.section,
      aiValue: p.aiValue,
      decision: { decision: p.decision.decision, correctedValue: p.decision.correctedValue, comment: p.decision.comment, decidedBy: person(p.decision.decidedBy), decidedRole: p.decision.decidedRole, decidedAt: p.decision.decidedAt },
    })),
    findings: [...runFindings, ...manualFindings],
    questions: [...input.evaluation.questions],
  };
}

/** The report's `content_sha256`: RFC 8785 (`canonicalJson`, integers only) and SHA-256 of the model, the same for every language. */
export function reportContentSha256(model: ReportModelV1): string {
  return sha256Hex(canonicalJson(model));
}