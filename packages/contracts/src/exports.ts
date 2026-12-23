import type { CaseContentV1, CaseDocumentRole, EvidenceKind, RuleId, RuleMessageKey, RuleResult } from './cases.ts';
import type { CitedPassageView, EvaluationErrorCode, EvaluationState, FindingKind, FindingOrigin, FindingSection, FindingSeverity, SectionStatus } from './evaluations.ts';
import type { Locale } from './locale.ts';
import type { Role } from './orgs.ts';
import type { Decision, ProposalSection, SignatureView } from './reviews.ts';

// Contracts of the exports core (decision 0017, docs/decisions/exports.md): the PDF reports of an
// approved QA review, one per language, and the model they are drawn from (`mezq.report.v1`). The
// report is an «Informe de revisión QA asistida por IA»: it manifests signatures recorded in Mezq and
// carries no cryptographic signature (no PAdES, no eIDAS).

/** A report row: `pending` → `ready` | `failed`, and «Reintentar» takes `failed` back to `pending`. A `ready` row never changes. */
export const REPORT_STATES = ['pending', 'ready', 'failed'] as const;
export type ReportState = (typeof REPORT_STATES)[number];

/**
 * Why a report failed or could not be served. `storage_unavailable` is retried by the worker;
 * `render_failed`, `integrity_failed` (a record or a signature that does not verify) and
 * `isolate_out_of_memory` are not, and stay on the row. `unexpected` is a failure without a code of
 * its own once its retries are spent (a database error, a lease that ran out). `integrity_mismatch`
 * and `object_missing` are the download's: the stored bytes do not give the row's hash, or there is no
 * stored copy, which says nothing of an alteration (500, audited).
 */
export const REPORT_ERROR_CODES = ['storage_unavailable', 'render_failed', 'integrity_failed', 'isolate_out_of_memory', 'unexpected', 'integrity_mismatch', 'object_missing'] as const;
export type ReportErrorCode = (typeof REPORT_ERROR_CODES)[number];

/** A report as the «Informe» panel lists it. `historical`: its QA review's revision is no longer the head (the case was reopened). */
export type ReportView = {
  id: string;
  reviewId: string;
  signatureId: string;
  caseId: string;
  revisionId: string;
  locale: Locale;
  templateVersion: string;
  /** The model's hash, the same in both languages; null until the first render of the approval built the model (EXP-D4). */
  contentSha256: string | null;
  state: ReportState;
  errorCode: ReportErrorCode | null;
  retries: number;
  fileSha256: string | null;
  sizeBytes: number | null;
  /** Characters IBM Plex has no glyph for, printed with its U+FFFD replacement glyph; the PDF says so in its header. */
  missingGlyphs: number | null;
  createdAt: string;
  readyAt: string | null;
  historical: boolean;
};

// ----- The report model, mezq.report.v1 (EXP-D4) -----

export const REPORT_MODEL_SCHEMA = 'mezq.report.v1';

/** Someone the report names: the user and their name as Mezq holds it (null when it holds none). */
export type ReportPerson = { userId: string; name: string | null };

/** A linked document, by reference only (never embedded): and how it entered the evaluation's context. */
export type ReportDocument = {
  role: CaseDocumentRole;
  evidenceKind: EvidenceKind | null;
  documentId: string;
  versionId: string;
  name: string;
  versionNumber: number;
  sha256: string;
  context: 'whole' | 'partial' | 'omitted';
  /** Its pages without readable text, which the model never received; null when the evaluation did not record it. */
  pagesWithoutText: number[] | null;
};

/** A signed submission to approval and how it ended: who signed it, as copied in the signature, and its return if it had one. */
export type ReportSubmission = {
  number: number;
  signedBy: { userId: string; name: string; email: string | null };
  role: Role;
  signedAt: string;
  recordSha256: string;
  returned: { by: ReportPerson; role: Role; reason: string; at: string } | null;
};

/** Where a quote is: the cited passage's anchor without its text (a field; a document, version, section and page; an SOP; a corpus source with its licence and attribution). */
export type ReportAnchor = Omit<CitedPassageView, 'content' | 'handle'>;
/** A verified quote (the PDF says it is a checked literal quote; its relevance was the reviewer's call) and where it is. */
export type ReportCitation = { quote: string; anchor: ReportAnchor };

export type ReportFindingDecision = {
  decision: Decision;
  correctedStatement: string | null;
  correctedSeverity: FindingSeverity | null;
  comment: string | null;
  decidedBy: ReportPerson;
  decidedRole: Role;
  decidedAt: string;
};

/**
 * A finding of the reviewed run (origin `rule` or `model`, in its order) or a manual one, after
 * them. A rule's finding has its catalog key and parameters, never text; the model's and a
 * person's have their statement in its original language.
 */
export type ReportFinding = {
  id: string;
  origin: FindingOrigin | 'manual';
  section: FindingSection;
  kind: FindingKind;
  severity: FindingSeverity;
  statement: string | null;
  messageKey: RuleMessageKey | null;
  params: Record<string, string | number> | null;
  ruleRef: { ruleId: RuleId; target: string | null } | null;
  downgraded: boolean;
  /** AI Act art. 50 (decision 0006): the PDF marks it «IA». */
  aiGenerated: boolean;
  citations: ReportCitation[];
  /** The signed decision on a finding of the run; null for a manual one, which is not decided. */
  decision: ReportFindingDecision | null;
  /** Who wrote a manual finding; null for the run's. */
  author: { by: ReportPerson; role: Role; at: string } | null;
};

export type ReportProposal = {
  section: ProposalSection;
  aiValue: string;
  decision: { decision: Decision; correctedValue: string | null; comment: string | null; decidedBy: ReportPerson; decidedRole: Role; decidedAt: string };
};

/**
 * Everything the PDF prints (SC-15, stage E5 «Contenido») as data: codes, parameters, the
 * customer's, the model's and people's text, and hashes; never a catalog label and never the
 * language of the PDF, so the ES and the EN report print the same `content_sha256` (its RFC 8785
 * SHA-256). Changing a field or an order is a `mezq.report.v2` (EXP-D4: v1 was last amended in place
 * before its first use in production).
 */
export type ReportModelV1 = {
  schema: typeof REPORT_MODEL_SCHEMA;
  organization: { id: string; name: string };
  case: { id: string; reference: string };
  /** The approved revision whole: its content field by field (title, external reference and language included) and its links. */
  revision: { id: string; number: number; contentSha256: string; content: CaseContentV1; documents: ReportDocument[] };
  review: { id: string; submissionNumber: number; recordSha256: string };
  /** The `reviews.review.approved` event, head of the organization's stream when the approval was signed. */
  auditHead: { eventId: string; seq: number; hash: string };
  signatures: { review: SignatureView; approval: SignatureView };
  /** Every submission of the QA review, by number, with its return if it had one. */
  submissions: ReportSubmission[];
  /**
   * The earlier QA reviews of the same revision that were signed and submitted, by opening: the
   * approver returned them and the revision was evaluated again, so theirs are not in `submissions`.
   */
  earlierReviews: { id: string; evaluationId: string; submissions: ReportSubmission[] }[];
  /** The rule run of the submission: ruleset and its failed results, by rule. */
  ruleRun: { id: string; rulesetVersion: string; rulesetSha256: string; inputSha256: string; submittedAt: string; failed: Omit<RuleResult, 'outcome'>[] };
  /** Every evaluation of the revision, by `requestedAt` and id. */
  evaluations: {
    id: string;
    requestedBy: ReportPerson;
    requestedAt: string;
    reason: string | null;
    state: EvaluationState;
    /** Every run, by number: the first is the request's own; each later one, a rerun with who asked for it and why. */
    runs: { number: number; requestedBy: ReportPerson; requestedAt: string; reason: string | null; state: EvaluationState; errorCode: EvaluationErrorCode | null }[];
  }[];
  /** What the reviewed evaluation ran with (its manifest). */
  evaluation: {
    id: string;
    language: Locale;
    runId: string;
    profile: { id: string; hash: string };
    /** The ai.calls of the reviewed run, by attempt: the provider and model that served it. */
    calls: { attempt: number; status: string; provider: string | null; model: string | null }[];
    prompt: { version: string; sha256: string };
    outputSchema: { version: string; sha256: string };
    retrievalVersion: string;
    corpusRelease: { id: string; number: number; manifestSha256: string };
    ruleset: { version: string | null; sha256: string | null };
    snapshotSha256: string;
    inputSha256: string;
    outputSha256: string;
    /** Of the findings, citations and sections shown, which the signed record covers (EVL-D12). */
    resultSha256: string;
    pseudonymization: { enabled: boolean; termCount: number; schemeVersion: string };
    contextTruncated: boolean;
  };
  /** Each assessed section and how it ended, in the evaluation's order: one with insufficient evidence proposes nothing. */
  sections: { section: FindingSection; status: SectionStatus }[];
  proposals: ReportProposal[];
  findings: ReportFinding[];
  /** The model's questions for the reviewer, marked «IA». */
  questions: string[];
};