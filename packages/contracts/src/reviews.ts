import { z } from 'zod';
import { anyPassword, hasVisibleText, reasonText, totpCode } from './auth.ts';
import { CLASSIFICATIONS, type CaseMember } from './cases.ts';
import {
  CAPA_ADEQUACIES,
  FINDING_KINDS,
  FINDING_ORIGINS,
  FINDING_SECTIONS,
  FINDING_SEVERITIES,
  OUTPUT_LIMITS,
  PASSAGE_HANDLE,
  PROPOSALS,
  ROOT_CAUSE_STRENGTHS,
  type CitedPassageView,
  type FindingKind,
  type FindingSection,
  type FindingSeverity,
  type QuoteMatch,
} from './evaluations.ts';
import { LOCALES, type Locale } from './locale.ts';
import { ROLES, type Role } from './orgs.ts';
import { SIGNATURE_MEANING_CODES, type SignatureMeaningCode } from './signatures.ts';

// Contracts of the reviews core (decision 0017, docs/decisions/reviews.md): the AI-assisted QA
// review of an evaluated revision, its decisions, manual findings, submissions, returns and the two
// electronic signatures, and the canonical record both signatures sign (`mezq.review-record.v1`).
// «Approve» here approves the QA review: Mezq never closes a deviation, approves an investigation or
// a CAPA, or releases a batch.

/** Where a QA review stands (REV-D1): `open` → `submitted` → `approved`; a return goes back to `open`. */
export const REVIEW_STATES = ['open', 'submitted', 'approved'] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];
/**
 * As a QA review is read: an `open` one whose evaluation is no longer the case's, or whose revision
 * is no longer the head, or whose case was reopened, is `superseded`, derived and never written. An
 * approved one never is.
 */
export const REVIEW_VIEW_STATES = [...REVIEW_STATES, 'superseded'] as const;
export type ReviewViewState = (typeof REVIEW_VIEW_STATES)[number];

/** What a reviewer decides on each finding of the reviewed run and on each section proposal that survived verification (REV-D2). */
export const DECISIONS = ['accepted', 'rejected', 'corrected'] as const;
export type Decision = (typeof DECISIONS)[number];
/** Rejecting and correcting need a comment; accepting does not. */
export const COMMENT_REQUIRED: readonly Decision[] = ['rejected', 'corrected'];
/** A downgraded finding (insufficient evidence) is accepted or rejected, never corrected: a real finding is written as a manual one. */
export const DOWNGRADED_DECISIONS: readonly Decision[] = ['accepted', 'rejected'];

export const DECISION_TARGETS = ['finding', 'proposal'] as const;
export type DecisionTarget = (typeof DECISION_TARGETS)[number];

/** The sections whose value the model proposes, in the record's order. */
export const PROPOSAL_SECTIONS = ['classification', 'root_cause', 'capa', 'recommendation'] as const satisfies readonly FindingSection[];
export type ProposalSection = (typeof PROPOSAL_SECTIONS)[number];
/** The values each proposal takes: a correction is another value of the same list. */
export const PROPOSAL_VALUES: Record<ProposalSection, readonly string[]> = {
  classification: CLASSIFICATIONS,
  root_cause: ROOT_CAUSE_STRENGTHS,
  capa: CAPA_ADEQUACIES,
  recommendation: PROPOSALS,
};

/** The two signatures of a QA review and the meaning each one signs (REV-D3). */
export const SIGNATURE_KINDS = ['review', 'approval'] as const;
export type SignatureKind = (typeof SIGNATURE_KINDS)[number];
export const MEANING_OF_SIGNATURE: Record<SignatureKind, SignatureMeaningCode> = { review: 'qa_review_reviewed', approval: 'qa_review_approved' };
/** Password and TOTP on every signature (SC-14, decision 0008). */
export const SIGNATURE_METHODS = ['password_totp'] as const;
export type SignatureMethod = (typeof SIGNATURE_METHODS)[number];

/** Why a manual citation did not verify (EVL-D5): not a handle of the snapshot, too short, or not in the passage. */
export const CITATION_REFUSALS = ['unknown_ref', 'too_short', 'not_found'] as const;
export type CitationRefusal = (typeof CITATION_REFUSALS)[number];

/**
 * The refusals of the reviews core's commands, as error bodies. `undecided` carries the count of
 * targets without a decision, `invalid_citation` the index and reason of the first refused citation.
 */
export const REVIEW_ERROR_CODES = [
  'not_found',
  'forbidden',
  /** The decision, the record or the case changed since the page loaded it: reload. */
  'stale',
  /** The QA review's evaluation or revision is no longer the case's: it is read only. */
  'superseded',
  /** The case is not evaluated: there is nothing to review. */
  'not_reviewable',
  /** The evaluation, its rule run or the QA review does not match its hashes, or the evaluation has none (made before they were kept): evaluate again. */
  'not_verifiable',
  'undecided',
  'comment_required',
  'invalid_correction',
  'invalid_citation',
  /** No approver assigned, or the assignee lost qa_approver. */
  'approver_required',
  'invalid_approver',
  /** Segregation (CAS-D8, REV-D5): the approver authored, decided, signed or asked for something in this review. */
  'same_person',
  'not_submitted',
  'already_submitted',
  /** The signature's meaning, its version, its language or the declaration's version is not the current one for this signer: show it again. */
  'meaning_changed',
  'reason_required',
  'key_reused',
  'invalid_credentials',
  'too_many_attempts',
  'busy',
] as const;
export type ReviewErrorCode = (typeof REVIEW_ERROR_CODES)[number];
export type ReviewError =
  | { error: Exclude<ReviewErrorCode, 'undecided' | 'invalid_citation'> }
  | { error: 'undecided'; undecided: number }
  | { error: 'invalid_citation'; citation: number; reason: CitationRefusal };

// ----- Requests: the bodies the server validates and the web checks before asking -----

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * One line of human text: NFC, trimmed, 1 to `max` code points (as the model's statements count,
 * EVL-D4), with something to see, no control characters or lone surrogates. `message` names the
 * refusal it stands for.
 */
const statementText = (max: number, message = `1 to ${max} characters of one line`) =>
  z
    .string()
    .normalize('NFC')
    .trim()
    .refine((text) => {
      const n = [...text].length;
      return n <= max && hasVisibleText(text) && text.isWellFormed() && !/\p{Cc}/u.test(text);
    }, message);

/** A blank text is no text: a field with nothing to see (hasVisibleText) is read as absent. */
const blankAsAbsent = (value: unknown) => (typeof value === 'string' && !hasVisibleText(value) ? undefined : value);

/**
 * A quote as the reviewer copies it from the passage: 20 to 240 code points, like the model's
 * (EVL-D4), never NUL or a lone surrogate. Verification normalizes it (EVL-D5); the schema does not.
 */
const quoteText = z.string().refine((text) => {
  const n = [...text].length;
  return n >= OUTPUT_LIMITS.quoteMin && n <= OUTPUT_LIMITS.quoteMax && text.isWellFormed() && !text.includes('\u0000');
}, `${OUTPUT_LIMITS.quoteMin} to ${OUTPUT_LIMITS.quoteMax} characters`);

export const decisionTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('finding'), findingId: uuid }),
  z.strictObject({ kind: z.literal('proposal'), section: z.enum(PROPOSAL_SECTIONS) }),
]);
export type DecisionTargetRef = z.infer<typeof decisionTarget>;

/**
 * One decision on top of the current one (`expectedDecisionId`, null for the first of a target): a
 * comment to reject or correct; a corrected finding gives its statement and, optionally, its
 * severity; a corrected proposal gives another value of its section. A blank comment or statement is
 * read as absent. Every issue of the comment's presence or of the correction carries, as its
 * message, the refusal it stands for (REV-D2): a missing or blank comment where one is required is
 * `comment_required`; a missing, blank, too long or multi-line statement, an unknown severity or a
 * value outside the section's list is `invalid_correction`. Any other issue (a comment over 500
 * characters, a malformed target) is an invalid request. Whether the correction changes anything,
 * whether the finding is downgraded and whether the decision replaces one a signed submission
 * covered (which needs a comment whatever it decides) only the core knows.
 */
export const decisionRequest = z
  .strictObject({
    target: decisionTarget,
    expectedDecisionId: uuid.nullable(),
    decision: z.enum(DECISIONS),
    comment: z.preprocess(blankAsAbsent, reasonText.optional()),
    correctedStatement: z.preprocess(blankAsAbsent, statementText(OUTPUT_LIMITS.statement, 'invalid_correction').optional()),
    correctedSeverity: z.enum(FINDING_SEVERITIES, { error: 'invalid_correction' }).optional(),
    correctedValue: z.string().optional(),
  })
  .superRefine((r, ctx) => {
    if (COMMENT_REQUIRED.includes(r.decision) && r.comment === undefined) ctx.addIssue({ code: 'custom', message: 'comment_required', path: ['comment'] });
    const invalid = (path: string) => ctx.addIssue({ code: 'custom', message: 'invalid_correction', path: [path] });
    if (r.decision !== 'corrected') {
      for (const key of ['correctedStatement', 'correctedSeverity', 'correctedValue'] as const) if (r[key] !== undefined) invalid(key);
      return;
    }
    if (r.target.kind === 'finding') {
      if (r.correctedStatement === undefined) invalid('correctedStatement');
      if (r.correctedValue !== undefined) invalid('correctedValue');
    } else {
      if (r.correctedValue === undefined || !PROPOSAL_VALUES[r.target.section].includes(r.correctedValue)) invalid('correctedValue');
      if (r.correctedStatement !== undefined) invalid('correctedStatement');
      if (r.correctedSeverity !== undefined) invalid('correctedSeverity');
    }
  });
export type DecisionRequest = z.infer<typeof decisionRequest>;

/**
 * A finding the reviewer writes, with 1 or 2 quotes of passages of the reviewed evaluation's snapshot
 * (REV-D2). `idempotencyKey` is made once per finding written and sent again with every attempt: the
 * same finding is added once, and the key with another one is `key_reused`.
 */
export const manualFindingRequest = z.strictObject({
  idempotencyKey: uuid,
  section: z.enum(FINDING_SECTIONS),
  kind: z.enum(FINDING_KINDS),
  severity: z.enum(FINDING_SEVERITIES),
  statement: statementText(OUTPUT_LIMITS.statement),
  citations: z
    .array(z.strictObject({ evaluationId: uuid, ref: z.string().regex(PASSAGE_HANDLE), quote: quoteText }))
    .min(1)
    .max(OUTPUT_LIMITS.citationsPerClaim),
});
export type ManualFindingRequest = z.infer<typeof manualFindingRequest>;

/** Why a manual finding is retracted: optional until a signed submission covered it, then required (REV-D2). A blank reason is read as absent. */
export const retractionRequest = z.strictObject({ reason: z.preprocess(blankAsAbsent, reasonText.optional()) });
export type RetractionRequest = z.infer<typeof retractionRequest>;

/**
 * Submit (the reviewer's signature) or approve (the approver's), the same body: the record hash the
 * dialog showed, the meaning it showed (code, version and language) and the declaration's version,
 * the password and the TOTP code. The server fills the stored text from that meaning and refuses
 * one that is no longer the current one for this signature and signer (`meaning_changed`, REV-D6).
 * The signer is the session's user, never the body's.
 */
export const signRequest = z.strictObject({
  expectedRecordSha256: sha256,
  meaningCode: z.enum(SIGNATURE_MEANING_CODES),
  meaningVersion: z.int().min(1),
  meaningLocale: z.enum(LOCALES),
  declarationVersion: z.int().min(1),
  password: anyPassword,
  code: totpCode,
});
export type SignRequest = z.infer<typeof signRequest>;

/**
 * The approver gives a submission back to the reviewer, with an audited reason: the submission the
 * page showed (`expectedSubmissionId`), so a page left open on an earlier cycle returns nothing (`stale`).
 */
export const returnRequest = z.strictObject({ expectedSubmissionId: uuid, reason: reasonText });
export type ReturnRequest = z.infer<typeof returnRequest>;

/**
 * Which QA review a command of the «Revisión» tab acts on: the evaluation the page showed, as a query
 * parameter beside the command's body. A page left open on an evaluation the case no longer has is
 * refused (`superseded`) instead of acting on the new one.
 */
export const reviewCommandQuery = z.strictObject({ evaluationId: uuid });
export type ReviewCommandQuery = z.infer<typeof reviewCommandQuery>;

/** The picker of manual citations: a page of the reviewed snapshot's passages, filtered by text, after a handle. */
export const passagesQuery = z.strictObject({
  evaluationId: uuid,
  query: z.string().max(200).optional(),
  cursor: z.string().regex(PASSAGE_HANDLE).optional(),
});
export type PassagesQuery = z.infer<typeof passagesQuery>;

/**
 * A quote checked while the reviewer writes it, nothing stored: any length the field holds, so a quote
 * still too short is answered `too_short` by the check itself (EVL-D5).
 */
export const quoteCheckRequest = z.strictObject({
  evaluationId: uuid,
  ref: z.string().regex(PASSAGE_HANDLE),
  quote: z.string().min(1).max(1000).refine((text) => text.isWellFormed() && !text.includes('\u0000')),
});
export type QuoteCheckRequest = z.infer<typeof quoteCheckRequest>;
/** The answer of a quote check: verified with where it was found, or why not. */
export type QuoteCheckView = { verified: true; match: QuoteMatch | null; reason: null } | { verified: false; match: null; reason: CitationRefusal };

// ----- The canonical record, mezq.review-record.v1 (REV-D4) -----

export const REVIEW_RECORD_SCHEMA = 'mezq.review-record.v1';

/** An instant as records and views write it: ISO 8601 in UTC with milliseconds. */
export const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/**
 * An instant as INSTANT writes it, from a row's Date or a view's text; undefined for anything else:
 * an invalid Date, text in another form (no milliseconds, an offset) or a day that does not exist.
 */
export function instantText(value: Date | string): string | undefined {
  const date = typeof value === 'string' ? new Date(value) : value;
  const text = Number.isNaN(date.getTime()) ? '' : date.toISOString();
  return INSTANT.test(text) && (typeof value !== 'string' || value === text) ? text : undefined;
}
/** As instantText reads it: the form and a day that exists (`2026-02-30T…` is refused). */
const instant = z.string().refine((text) => instantText(text) === text, 'an instant in UTC with milliseconds');
const role = z.enum(ROLES);
const comment = z.string().min(1);

/**
 * What the reviewer and the approver sign: small, by reference and in no language. Heavy content is
 * covered by its hash (the revision's `contentSha256`, the snapshot's, the run's output and result); comments
 * and human statements go in clear, because they are what is signed. A stored record names its
 * schema: changing a field or an order is a v2 beside it (as CAS-D2), and a test pins the SHA-256 of
 * a fixture's record for v1. Every list has a fixed order that does not depend on the input.
 */
export const reviewRecordV1 = z.strictObject({
  schema: z.literal(REVIEW_RECORD_SCHEMA),
  organizationId: uuid,
  caseId: uuid,
  caseReference: z.string().regex(/^DEV-\d{4,}$/),
  revision: z.strictObject({ id: uuid, number: z.int().min(1), contentSha256: sha256 }),
  ruleRun: z.strictObject({ id: uuid, rulesetVersion: z.string().min(1), rulesetSha256: sha256, inputSha256: sha256 }),
  evaluation: z.strictObject({
    id: uuid,
    snapshotSha256: sha256,
    runId: uuid,
    outputSha256: sha256,
    /** The findings, their citations and the sections people decided on, as stored (EVL-D12). */
    resultSha256: sha256,
    profileId: z.string().min(1),
    profileHash: z.string().min(1),
    promptVersion: z.string().min(1),
    promptSha256: sha256,
    outputSchemaVersion: z.string().min(1),
    outputSchemaSha256: sha256,
    corpusReleaseId: uuid,
    corpusManifestSha256: sha256,
  }),
  /**
   * The evaluations of the revision requested up to the submission, by `requestedAt` and id: only
   * what never changes (a rerun changes an evaluation's state, run and hashes).
   */
  evaluationsOfRevision: z.array(z.strictObject({ id: uuid, requestedBy: uuid, requestedAt: instant })).min(1),
  reviewId: uuid,
  submissionNumber: z.int().min(1),
  /** The record of the returned submission before this one: null in the first submission, and only there. */
  previousRecordSha256: sha256.nullable(),
  /** Every finding of the reviewed run, by ordinal. */
  findings: z.array(
    z.strictObject({
      findingId: uuid,
      origin: z.enum(FINDING_ORIGINS),
      downgraded: z.boolean(),
      decision: z.strictObject({
        id: uuid,
        decision: z.enum(DECISIONS),
        correctedStatement: z.string().min(1).nullable(),
        correctedSeverity: z.enum(FINDING_SEVERITIES).nullable(),
        comment: comment.nullable(),
        decidedBy: uuid,
        decidedRole: role,
        decidedAt: instant,
      }),
    }),
  ),
  /** The proposals that kept a value after verification, in the order of PROPOSAL_SECTIONS. */
  proposals: z.array(
    z.strictObject({
      section: z.enum(PROPOSAL_SECTIONS),
      aiValue: z.string().min(1),
      decision: z.strictObject({
        id: uuid,
        decision: z.enum(DECISIONS),
        correctedValue: z.string().min(1).nullable(),
        comment: comment.nullable(),
        decidedBy: uuid,
        decidedRole: role,
        decidedAt: instant,
      }),
    }),
  ),
  /** The manual findings not retracted, by `createdAt` and id; their citations by ordinal. */
  manualFindings: z.array(
    z.strictObject({
      id: uuid,
      section: z.enum(FINDING_SECTIONS),
      kind: z.enum(FINDING_KINDS),
      severity: z.enum(FINDING_SEVERITIES),
      statement: z.string().min(1),
      createdBy: uuid,
      createdRole: role,
      createdAt: instant,
      citations: z
        .array(
          z.strictObject({
            evaluationId: uuid,
            passageId: uuid,
            handle: z.string().regex(PASSAGE_HANDLE),
            passageContentSha256: sha256,
            quote: z.string().min(1),
            matchStart: z.int().min(0).nullable(),
            matchEnd: z.int().min(0).nullable(),
          }),
        )
        .min(1)
        .max(OUTPUT_LIMITS.citationsPerClaim),
    }),
  ),
}).refine((r) => (r.submissionNumber === 1) === (r.previousRecordSha256 === null), { message: 'only the first submission has no previous record', path: ['previousRecordSha256'] });
export type ReviewRecordV1 = z.infer<typeof reviewRecordV1>;

// ----- What the web reads -----

/** A decision as the review tab shows it; the current one of a target is the head of its chain. */
export type DecisionView = {
  id: string;
  target: DecisionTargetRef;
  decision: Decision;
  correctedStatement: string | null;
  correctedSeverity: FindingSeverity | null;
  correctedValue: string | null;
  comment: string | null;
  decidedBy: CaseMember;
  decidedRole: Role;
  decidedAt: string;
  supersedesId: string | null;
};

/** A quote of a manual finding: the passage of the reviewed snapshot it cites, verified when written. */
export type ManualCitationView = {
  ordinal: number;
  evaluationId: string;
  passageId: string;
  passageContentSha256: string;
  quote: string;
  match: QuoteMatch | null;
  passage: CitedPassageView;
};

export type ManualFindingView = {
  id: string;
  section: FindingSection;
  kind: FindingKind;
  severity: FindingSeverity;
  statement: string;
  createdBy: CaseMember;
  createdRole: Role;
  createdAt: string;
  /** Retracted: kept and shown as such, out of the records signed after it. Its reason is null when none was needed or given. */
  retracted: { by: CaseMember; at: string; reason: string | null } | null;
  citations: ManualCitationView[];
};

/**
 * The manifestation of a signature (§11.50): name and account email (copied when signing, and both
 * covered by the manifest), role, meaning as shown, instant in UTC, method and hashes. The email
 * tells two people of the same name apart. Never the signer's session.
 */
export type SignatureView = {
  id: string;
  kind: SignatureKind;
  signerName: string;
  /** Null only in a signature made before the email was part of it (manifest v1). */
  signerEmail: string | null;
  signerRole: Role;
  meaningCode: SignatureMeaningCode;
  meaningVersion: number;
  meaningLocale: Locale;
  /** The filled text exactly as the dialog showed it, in the signer's language. */
  meaningText: string;
  declarationVersion: number;
  signedAt: string;
  method: SignatureMethod;
  recordSha256: string;
  /** In an approval, the review signature's manifest it chains; null in a review signature. */
  previousSignatureSha256: string | null;
  manifestSha256: string;
};

export type ReturnView = { id: string; returnedBy: CaseMember; returnedRole: Role; reason: string; returnedAt: string };

/** A submission to approval: its record's hash, the reviewer's signature and how it ended, if it did. */
export type SubmissionView = {
  id: string;
  number: number;
  submittedBy: CaseMember;
  submittedRole: Role;
  submittedAt: string;
  recordSha256: string;
  reviewSignature: SignatureView;
  approvalSignature: SignatureView | null;
  returned: ReturnView | null;
};

/** What the reading user may do on the QA review now, as the commands decide it; every command checks again under its locks. */
export type ReviewPermissions = {
  decide: boolean;
  addManualFinding: boolean;
  retractManualFinding: boolean;
  /** Sign and submit to approval: an editor who is not the assigned approver, with every target decided. */
  submit: boolean;
  /** The assigned approver, on a submitted review. */
  return: boolean;
  approve: boolean;
};

/** The QA review of an evaluation, as the «Revisión» tab reads it. */
export type ReviewView = {
  id: string;
  caseId: string;
  revisionId: string;
  revisionNumber: number;
  revisionSha256: string;
  evaluationId: string;
  runId: string;
  outputSha256: string;
  state: ReviewViewState;
  openedBy: CaseMember;
  openedAt: string;
  updatedAt: string;
  /** The current decision of each decided target. */
  decisions: DecisionView[];
  /** Every decision of the QA review, superseded ones included, oldest first: each target's history. */
  decisionHistory: DecisionView[];
  manualFindings: ManualFindingView[];
  submissions: SubmissionView[];
  /** Targets to decide: every finding of the reviewed run and every proposal that kept a value. */
  progress: { decided: number; total: number };
  /** The sections of the reviewed evaluation left as insufficient evidence: they propose nothing, so nothing of them is decided. */
  insufficientSections: FindingSection[];
  /**
   * The SHA-256 of the record the next signature signs: of the record a submission would store
   * while open with every target decided, of the pending submission's while submitted; null otherwise.
   */
  recordSha256: string | null;
  permissions: ReviewPermissions;
  /**
   * Why a permission is denied, as the command would answer now (`forbidden`, `superseded`,
   * `undecided`, `approver_required`, `same_person`…): one code for each false permission.
   */
  refusals: Partial<Record<keyof ReviewPermissions, ReviewErrorCode>>;
};

/**
 * One cycle of a case's QA reviews, as the history lists them (`listReviews`), oldest first. An
 * approved one whose revision is no longer the case's head (it was reopened) is `historic`.
 */
export type ReviewSummary = {
  id: string;
  revisionId: string;
  revisionNumber: number;
  evaluationId: string;
  state: ReviewViewState;
  historic: boolean;
  /** False when it no longer matches its hashes: it cannot be read, and its submissions are not listed. */
  verifiable: boolean;
  openedAt: string;
  updatedAt: string;
  submissions: SubmissionView[];
};

/**
 * `GET …/review`: the case's current evaluation (the one a first decision or manual finding opens a
 * QA review of; null when the case has none), the QA review the tab shows (`reviewView`: the current
 * one, else the last opened, superseded or approved; null when none was), and what the reading user
 * may do on the current evaluation's review now, opened or not, with the progress of its targets.
 * `verifiable`: false when the current evaluation does not match its hashes, or has none: nothing of it
 * is shown or decided, and `not_verifiable` says so to whoever could act.
 * `evaluationInProgress`: another evaluation of the case is running, which nothing else here implies.
 */
export type ReviewTabView = {
  evaluationId: string | null;
  evaluationInProgress: boolean;
  verifiable: boolean;
  review: ReviewView | null;
  permissions: ReviewPermissions;
  refusals: Partial<Record<keyof ReviewPermissions, ReviewErrorCode>>;
  progress: { decided: number; total: number };
  /** The sections of the case's current evaluation left as insufficient evidence; empty without one. */
  insufficientSections: FindingSection[];
};
