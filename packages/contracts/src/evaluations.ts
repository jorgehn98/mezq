import { z } from 'zod';
import { reasonText } from './auth.ts';
import { CLASSIFICATIONS, RULE_IDS, RULE_SEVERITIES, type CaseDocumentRole, type CaseMember, type RuleId, type RuleMessageKey } from './cases.ts';
import { LOCALES, type Locale } from './locale.ts';

// Contracts of the evaluations core (decision 0016, docs/decisions/evaluations.md): the states of an
// evaluation and its runs, the model's output (`mezq.evaluation.v1`) in its two forms, the findings
// and citations the web reads, and the error codes. An evaluation proposes; it never closes a
// deviation, approves anything or releases a batch.

/** Where an evaluation, and each of its runs, stands (SC-12). The last three are terminal. */
export const EVALUATION_STATES = ['queued', 'retrieving', 'dispatched', 'completed', 'failed', 'outcome_unknown'] as const;
export type EvaluationState = (typeof EVALUATION_STATES)[number];
export type RunState = EvaluationState;
export const TERMINAL_STATES: readonly EvaluationState[] = ['completed', 'failed', 'outcome_unknown'];

/** The sections of an evaluation, as findings store them. */
export const FINDING_SECTIONS = ['classification', 'impact', 'missing_evidence', 'contradictions', 'root_cause', 'capa', 'effectiveness', 'recommendation'] as const;
export type FindingSection = (typeof FINDING_SECTIONS)[number];

/** The same sections as the model's output names them, in the same order. */
export const OUTPUT_SECTIONS = ['classification', 'impact', 'missingEvidence', 'contradictions', 'rootCause', 'capa', 'effectiveness', 'recommendation'] as const;
export type OutputSection = (typeof OUTPUT_SECTIONS)[number];
export const SECTION_OF_OUTPUT: Record<OutputSection, FindingSection> = {
  classification: 'classification',
  impact: 'impact',
  missingEvidence: 'missing_evidence',
  contradictions: 'contradictions',
  rootCause: 'root_cause',
  capa: 'capa',
  effectiveness: 'effectiveness',
  recommendation: 'recommendation',
};

export const FINDING_KINDS = ['gap', 'contradiction', 'missing_evidence', 'observation', 'risk'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
/** The rules' severities (RULE_SEVERITIES): one scale for both origins. */
export const FINDING_SEVERITIES = RULE_SEVERITIES;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export const FINDING_ORIGINS = ['rule', 'model'] as const;
export type FindingOrigin = (typeof FINDING_ORIGINS)[number];

/**
 * Whether a finding stands on verified text: a model claim without any verified citation is
 * `insufficient_evidence` (abstention); its statement is kept but never shown as a conclusion.
 */
export const SUPPORT = ['supported', 'insufficient_evidence'] as const;
export type Support = (typeof SUPPORT)[number];

export const SECTION_STATUSES = ['assessed', 'insufficient_evidence'] as const;
export type SectionStatus = (typeof SECTION_STATUSES)[number];

/** The model's proposals. None closes, approves or releases anything; QA decides (pending confirmation with the pilot's QA). */
export const PROPOSALS = ['complete_for_qa_decision', 'needs_more_information', 'needs_reclassification', 'needs_investigation'] as const;
export type Proposal = (typeof PROPOSALS)[number];
export const ROOT_CAUSE_STRENGTHS = ['supported', 'weak', 'unsupported'] as const;
export type RootCauseStrength = (typeof ROOT_CAUSE_STRENGTHS)[number];
export const CAPA_ADEQUACIES = ['adequate', 'partially_adequate', 'inadequate'] as const;
export type CapaAdequacy = (typeof CAPA_ADEQUACIES)[number];

/** What a passage of an evaluation's snapshot is: a field of the case, a chunk of a linked document, of a current SOP or of the corpus. */
export const PASSAGE_KINDS = ['case_field', 'case_document', 'sop', 'corpus'] as const;
export type PassageKind = (typeof PASSAGE_KINDS)[number];

// ----- The model's output, mezq.evaluation.v1 -----

export const EVALUATION_OUTPUT_SCHEMA_VERSION = 'mezq.evaluation.v1';

/**
 * The caps that keep an answer inside the profile's output tokens, which its reasoning shares (stage
 * E4, «Presupuesto de contexto y coste»; AI-D1): at worst about 7.9k tokens at 3 characters per token.
 */
export const OUTPUT_LIMITS = {
  claims: 20,
  statement: 400,
  citationsPerClaim: 2,
  quoteMin: 20,
  quoteMax: 240,
  questions: 6,
  question: 200,
} as const;

/** A passage handle as the model sees it: P001…P999. */
export const PASSAGE_HANDLE = /^P\d{3}$/;
const CLAIM_ID = /^c\d{2}$/;

/**
 * The rules a claim may name (`ruleRef`): the ones mezq.evaluation.v1 was published with. `date_range`
 * came later and blocks the submission, so no evaluation ever receives it as failed; naming it here
 * would change the schema the provider gets and its hash.
 */
const CITABLE_RULES = RULE_IDS.filter((id): id is Exclude<RuleId, 'date_range'> => id !== 'date_range');
const nullableEnum = (values: readonly string[]) => ({ anyOf: [{ type: 'string', enum: values }, { type: 'null' }] });
const claimJson = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'kind', 'severity', 'statement', 'citations', 'ruleRef'],
  properties: {
    id: { type: 'string', pattern: CLAIM_ID.source },
    kind: { type: 'string', enum: FINDING_KINDS },
    severity: { type: 'string', enum: FINDING_SEVERITIES },
    statement: { type: 'string', minLength: 1, maxLength: OUTPUT_LIMITS.statement },
    citations: {
      type: 'array',
      minItems: 1,
      maxItems: OUTPUT_LIMITS.citationsPerClaim,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'quote'],
        properties: {
          ref: { type: 'string', pattern: PASSAGE_HANDLE.source },
          quote: { type: 'string', minLength: OUTPUT_LIMITS.quoteMin, maxLength: OUTPUT_LIMITS.quoteMax },
        },
      },
    },
    ruleRef: nullableEnum(CITABLE_RULES),
  },
} as const;
// JSON Schema cannot cap the claims of all sections together, so each list takes up to the total and
// the zod form adds the total (the one difference between the two forms, pinned by a test).
const claimsJson = { type: 'array', maxItems: OUTPUT_LIMITS.claims, items: claimJson } as const;
const statusJson = { type: 'string', enum: SECTION_STATUSES } as const;
/** A section with its status, its value (`proposed`, `strength`…) when it has one, and its claims. */
const sectionJson = (value?: readonly [string, object]) => ({
  type: 'object',
  additionalProperties: false,
  required: ['status', ...(value ? [value[0]] : []), 'claims'],
  properties: { status: statusJson, ...(value ? { [value[0]]: value[1] } : {}), claims: claimsJson },
});
const claimsOnlyJson = { type: 'object', additionalProperties: false, required: ['claims'], properties: { claims: claimsJson } } as const;

/**
 * mezq.evaluation.v1 as strict JSON Schema, for `response_format` (AI-D5), which the evaluations core
 * sends without the limits the provider refuses (AI-D2, output.ts): every property required,
 * no other property at any level. Written by hand, not generated, so what the provider receives does
 * not move with a zod release; a test checks that it accepts and refuses the same answers as
 * `evaluationOutputV1`, and another pins its SHA-256.
 */
export const EVALUATION_OUTPUT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['language', 'sections', 'questions'],
  properties: {
    language: { type: 'string', enum: LOCALES },
    sections: {
      type: 'object',
      additionalProperties: false,
      required: [...OUTPUT_SECTIONS],
      properties: {
        classification: sectionJson(['proposed', nullableEnum(CLASSIFICATIONS)]),
        impact: sectionJson(),
        missingEvidence: claimsOnlyJson,
        contradictions: claimsOnlyJson,
        rootCause: sectionJson(['strength', nullableEnum(ROOT_CAUSE_STRENGTHS)]),
        capa: sectionJson(['adequacy', nullableEnum(CAPA_ADEQUACIES)]),
        effectiveness: sectionJson(),
        recommendation: sectionJson(['proposal', nullableEnum(PROPOSALS)]),
      },
    },
    questions: { type: 'array', maxItems: OUTPUT_LIMITS.questions, items: { type: 'string', minLength: 1, maxLength: OUTPUT_LIMITS.question } },
  },
} as const;

/**
 * A string of `min` to `max` characters counted as JSON Schema counts them (`minLength`,
 * `maxLength`): Unicode code points, not the UTF-16 units of zod's `min` and `max`. An astral
 * character (`𝔸`, an emoji) is one. A NUL or a lone surrogate, which a model can write as an escape
 * and Postgres cannot store, is refused here: the answer is then invalid, and the run says so.
 */
const text = (min: number, max: number) =>
  z
    .string()
    .refine((s) => {
      const n = [...s].length;
      return n >= min && n <= max;
    }, `${min} to ${max} characters`)
    .refine((s) => s.isWellFormed() && !s.includes('\u0000'), 'no NUL and no lone surrogate');

const citation = z.strictObject({
  ref: z.string().regex(PASSAGE_HANDLE),
  quote: text(OUTPUT_LIMITS.quoteMin, OUTPUT_LIMITS.quoteMax),
});
const claim = z.strictObject({
  id: z.string().regex(CLAIM_ID),
  kind: z.enum(FINDING_KINDS),
  severity: z.enum(FINDING_SEVERITIES),
  statement: text(1, OUTPUT_LIMITS.statement),
  citations: z.array(citation).min(1).max(OUTPUT_LIMITS.citationsPerClaim),
  ruleRef: z.enum(CITABLE_RULES).nullable(),
});
export type OutputClaim = z.infer<typeof claim>;
const claims = z.array(claim).max(OUTPUT_LIMITS.claims);
const status = z.enum(SECTION_STATUSES);

/**
 * mezq.evaluation.v1 for `parse` (AI-D5), the same schema as EVALUATION_OUTPUT_JSON_SCHEMA plus the
 * cap on all claims together and the refusal of text that cannot be stored, lengths in code points as JSON Schema counts them. It validates and
 * changes nothing. It runs on the answer as the model wrote it, before the gateway restores
 * pseudonymized terms (EVL-D7): the caps hold for what the model produced, markers included.
 */
export const evaluationOutputV1 = z
  .strictObject({
    language: z.enum(LOCALES),
    sections: z.strictObject({
      classification: z.strictObject({ status, proposed: z.enum(CLASSIFICATIONS).nullable(), claims }),
      impact: z.strictObject({ status, claims }),
      missingEvidence: z.strictObject({ claims }),
      contradictions: z.strictObject({ claims }),
      rootCause: z.strictObject({ status, strength: z.enum(ROOT_CAUSE_STRENGTHS).nullable(), claims }),
      capa: z.strictObject({ status, adequacy: z.enum(CAPA_ADEQUACIES).nullable(), claims }),
      effectiveness: z.strictObject({ status, claims }),
      recommendation: z.strictObject({ status, proposal: z.enum(PROPOSALS).nullable(), claims }),
    }),
    questions: z.array(text(1, OUTPUT_LIMITS.question)).max(OUTPUT_LIMITS.questions),
  })
  .refine((output) => OUTPUT_SECTIONS.reduce((n, s) => n + output.sections[s].claims.length, 0) <= OUTPUT_LIMITS.claims, {
    message: `at most ${OUTPUT_LIMITS.claims} claims in all`,
    path: ['sections'],
  });
export type EvaluationOutputV1 = z.infer<typeof evaluationOutputV1>;

// ----- What the web reads (E4 views, E5 decides on them) -----

/**
 * Where a verified quote is in its passage: offsets (UTF-16 code units, end excluded) in the
 * passage's content as stored, in clear, so the web highlights `content.slice(start, end)` as it is.
 * Null when the restored quote cannot be found in clear (EVL-D5); the citation stays verified.
 */
export type QuoteMatch = { start: number; end: number };

/** What a run counted: the model's claims, its verified citations and the claims left without any. */
export type RunCounts = { claims: number; citations: number; verifiedCitations: number; downgradedClaims: number; ruleFindings: number };

export type RunView = {
  id: string;
  number: number;
  state: RunState;
  /** Who asked for this run (the first one's is the evaluation's) and when. */
  requestedBy: CaseMember;
  requestedAt: string;
  /** The reason of a rerun; null for the first run. */
  reason: string | null;
  profileId: string | null;
  promptVersion: string;
  outputSchemaVersion: string;
  dispatchedAt: string | null;
  finishedAt: string | null;
  errorCode: EvaluationErrorCode | null;
  counts: RunCounts | null;
};

export type EvaluationView = {
  id: string;
  caseId: string;
  revisionId: string;
  revisionSha256: string;
  state: EvaluationState;
  requestedBy: CaseMember;
  requestedAt: string;
  /** Required when the revision already had an evaluation. */
  reason: string | null;
  language: Locale;
  currentRun: RunView;
  /** The corpus release, ruleset and retrieval it was frozen with. */
  rulesetVersion: string;
  corpusReleaseNumber: number | null;
  retrievalVersion: string;
  contextTruncated: boolean;
  /** Whether its snapshot was frozen: a run that failed before has none, and a rerun freezes it first. */
  frozen: boolean;
  /** Linked document versions that entered only through search. */
  partialDocumentVersionIds: string[];
  /** Linked document versions that did not fit and none of whose chunks entered. */
  omittedDocumentVersionIds: string[];
};

/** A passage a finding cites, with its anchor: a field of the case, a document's chunk or a corpus text. */
export type CitedPassageView = {
  handle: string;
  kind: PassageKind;
  /** The content path of a case field (`event.description`). */
  path: string | null;
  role: CaseDocumentRole | null;
  /** The document version, SOP version or corpus source version. */
  sourceId: string | null;
  sectionPath: string[];
  pageLabelStart: string | null;
  pageLabelEnd: string | null;
  content: string;
  /**
   * The library version a linked document's or an SOP's passage was copied from: its document, name
   * (as it is now), number, and whether it is still its document's newest version with text (and,
   * for an SOP, still an SOP). Null for a case field, the corpus, or a version this organization no
   * longer holds.
   */
  document: { documentId: string; versionId: string; name: string; number: number; current: boolean } | null;
  corpus: { sourceCode: string; sourceTitle: string; edition: string; language: string; state: string; licence: string; attribution: string } | null;
};

/**
 * A passage of an evaluation's snapshot as E5 picks and shows it for a manual citation (EVL-D11):
 * its anchor as a cited one has it, its id, its evaluation and the SHA-256 of its clear content.
 */
export type SnapshotPassageView = CitedPassageView & { id: string; evaluationId: string; contentSha256: string };

/** A page of a snapshot's passages in handle order; `nextCursor` is the last handle shown while more follow. */
export type SnapshotPassagePage = { items: SnapshotPassageView[]; nextCursor: string | null };

export type CitationView = {
  id: string;
  passageHandle: string;
  quote: string;
  /** Verified text only: whether the quote is literally in the passage. Its relevance is the reviewer's call. */
  verified: boolean;
  match: QuoteMatch | null;
};

export type FindingView = {
  id: string;
  ordinal: number;
  origin: FindingOrigin;
  section: FindingSection;
  kind: FindingKind;
  severity: FindingSeverity;
  /** The model's statement; null for a rule's finding, which carries its catalog key and parameters instead. */
  statement: string | null;
  messageKey: RuleMessageKey | null;
  params: Record<string, string | number> | null;
  support: Support;
  downgraded: boolean;
  ruleRef: { ruleId: RuleId; target: string | null } | null;
  /** AI Act art. 50 (decision 0006): true for every finding of the model. */
  aiGenerated: boolean;
  citations: CitationView[];
};

/** A section after verification: its status and value, nulled when nothing in it stands on verified text. */
export type SectionView = {
  section: FindingSection;
  status: SectionStatus | null;
  value: string | null;
};

/**
 * A linked document of the evaluated revision and how much of it the model received, as its snapshot
 * was frozen: whole, only the passages a search found, or nothing because it did not fit. Its pages
 * without text (scanned, for example) reached nobody, whatever the rest did; null when the
 * snapshot was frozen before they were kept with it: unknown, not none. The name is the library's now; null once the
 * organization no longer holds the version.
 */
export type ReadDocumentView = {
  documentId: string;
  versionId: string;
  name: string | null;
  number: number | null;
  entered: 'whole' | 'partial' | 'omitted';
  pagesWithoutText: number[] | null;
};

export type EvaluationReview = {
  evaluation: EvaluationView;
  sections: SectionView[];
  /**
   * The model proposes `complete_for_qa_decision` while a finding of high severity stands (a failed rule
   * or a supported claim of its own): the value is kept as it proposed it, and shown with this notice (EVL-D5).
   */
  recommendationConflict: boolean;
  findings: FindingView[];
  passages: CitedPassageView[];
  questions: string[];
};

/**
 * Error bodies and run codes of evaluations. A run's `error_code` holds the codes of `ai`
 * (`refused`, `unavailable`, `rejected_route`, `invalid_output`, `outcome_unknown`) or its own.
 */
export type EvaluationErrorCode =
  /** No active corpus release: the evaluation fails closed before any call. */
  | 'corpus_unavailable'
  /** The case content and its failed rules exceed 40k estimated tokens. */
  | 'case_too_large'
  /** The pseudonymized request body exceeds MAX_REQUEST_BYTES. */
  | 'context_too_large'
  | 'budget_exhausted'
  /** The organization was suspended before the call was sent: nothing was. A rerun works once it is active again. */
  | 'organization_suspended'
  /** No OpenRouter key: AI is not configured. */
  | 'ai_unavailable'
  /** An idempotency key already used for another case, revision or evaluation. */
  | 'key_reused'
  /** The job's last lease expired before the run was dispatched. */
  | 'lease_expired'
  /** The answer passed the schema in another language than the case's (EVL-D4): the run fails with this code. */
  | 'language_mismatch'
  /**
   * The organization's pseudonym terms, or the scheme that replaces them, changed after the snapshot
   * was frozen: its markers would be restored to other terms, or a term it left in clear sent again,
   * so nothing is sent (EVL-D8). A new evaluation freezes with today's.
   */
  | 'pseudonym_terms_changed'
  /** The organization's list has a term today's rules refuse, stored under earlier ones (AI-D8): nothing is sent until it is corrected. */
  | 'pseudonym_terms_invalid'
  /**
   * The case was submitted again (another rule run) after the order and before its snapshot was
   * frozen: the run evaluated nothing (EVL-D8). That submission needs an evaluation of its own.
   */
  | 'submission_changed'
  | 'refused'
  | 'unavailable'
  | 'rejected_route'
  | 'invalid_output'
  | 'outcome_unknown';
/** What the evaluation tab shows (T23): the review of the current run, every run, the versions it ran with and what its calls cost. */
export type EvaluationDetail = EvaluationReview & {
  /** Every linked document of the evaluated revision; empty before the snapshot is frozen. */
  documents: ReadDocumentView[];
  runs: RunView[];
  versions: { profileId: string; promptVersion: string; outputSchemaVersion: string; retrievalVersion: string; rulesetVersion: string | null; corpusReleaseNumber: number | null };
  /** Over every run's ai.calls: what is known of the cost, and what is still reserved while an outcome is dispatched or unknown (AI-D4). Whole micro-USD. */
  cost: { costMicroUsd: number; reservedMicroUsd: number };
};

/** Before asking: the most one evaluation reserves and what is left of the month (AI-D4). Whole micro-USD; a null limit is none set, which allows nothing. */
export type EvaluationEstimate = { month: string; maxReservationMicroUsd: number; limitMicroUsd: number | null; usedMicroUsd: number; remainingMicroUsd: number };

/** One ai.calls attempt of a run, as the manifest lists it: identifiers, money and route, never content. */
export type ManifestCall = { callId: string; attempt: number; status: string; errorCode: string | null; costMicroUsd: number | null; reservedMicroUsd: number; provider: string | null; model: string | null };

/** What an evaluation ran with, for E5's PDF (SC-15): versions and hashes, the release and ruleset, the snapshot's hash, the calls and their cost, and the pseudonymization (never its terms). */
export type EvaluationManifest = {
  evaluationId: string;
  caseId: string;
  revisionId: string;
  revisionSha256: string;
  /** The rule run of the submission it evaluated (EVL-D8), by id: E5 rebuilds a record with this one, never the revision's latest (REV-D4). */
  ruleset: { runId: string | null; version: string | null; sha256: string | null };
  snapshot: {
    sha256: string;
    frozenAt: string;
    retrievalVersion: string;
    retrievalParams: Record<string, number>;
    libraryEmbeddingProfile: string;
    corpusRelease: { id: string; number: number; manifestSha256: string; embeddingProfile: string };
    embeddingCallIds: string[];
    /**
     * The linked documents and the pages of each whose text could not be read (from 1), which the
     * model never received; null when the snapshot was frozen before that was recorded.
     */
    linkedDocuments: { versionId: string; pagesWithoutText: number[] | null }[];
    pseudonymization: { enabled: boolean; termCount: number; termsSha256: string; schemeVersion: string };
    /** SHA-256 of the messages in clear, with the prompt it was frozen under; each run has the hash of what it sent. */
    inputSha256: string;
  } | null;
  runs: {
    runId: string;
    number: number;
    state: RunState;
    profile: { id: string; hash: string };
    prompt: { version: string; sha256: string };
    outputSchema: { version: string; sha256: string };
    /** SHA-256 of the messages it sent, as sent; null before its dispatch. The profile, prompt and schema are its dispatch's too. */
    inputSha256: string | null;
    aiRequestId: string;
    outputSha256: string | null;
    /** SHA-256 of its findings, their citations and its sections as stored (EVL-D12); null in a run that did not complete, or completed before it was kept. */
    resultSha256: string | null;
    calls: ManifestCall[];
  }[];
  costMicroUsd: number;
};

// ----- /api/orgs/:slug/cases/:caseId/evaluations (T23): the bodies and queries the server validates -----

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** The client's key of one order (a UUID made when the dialog opens): the same key gives back the same evaluation or run. */
export const idempotencyKey = z.string().regex(/^[\x21-\x7e]{1,200}$/);

/** The history of a case's evaluations, or of one revision's. */
export const evaluationsQuery = z.strictObject({ revisionId: uuid.optional() });

/** Ask for an evaluation of the case's submitted revision; the reason is required when that revision was evaluated before. */
export const evaluationRequest = z.strictObject({ revisionId: uuid, idempotencyKey, reason: reasonText.optional() });
export type EvaluationRequest = z.infer<typeof evaluationRequest>;

/** Run a failed or unknown evaluation again, always with a reason. */
export const rerunRequest = z.strictObject({ idempotencyKey, reason: reasonText });
export type RerunRequest = z.infer<typeof rerunRequest>;

/** The answer to an order (202): the evaluation it made, or the one its key already made (`created: false`). */
export type EvaluationRequested = { evaluationId: string; created: boolean };

/** The launch dialog's estimate, and whether the server can evaluate at all (no OpenRouter key: `aiAvailable` false). */
export type EvaluationEstimateView = EvaluationEstimate & { aiAvailable: boolean };

/** The refusals of the evaluation routes, as their `error`. */
export type EvaluationApiError =
  | 'invalid_request'
  | 'not_found'
  | 'forbidden'
  | 'not_ready'
  | 'stale'
  | 'in_progress'
  | 'budget_exhausted'
  | 'not_rerunnable'
  /** What is stored of the evaluation does not have its shape: it cannot be shown. */
  | 'not_verifiable'
  | 'reason_required'
  | 'key_reused'
  | 'ai_unavailable';

// The evals harness' QA adjudication file (EVL-D10): versioned, and each entry corrects the model's
// match of one expected gap in one completed run, named by its case, repetition, input and output.
// One entry per match: with two, which one counts would depend on their order.
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const shortText = z.string().trim().min(1).max(200);

export const evalsAdjudication = z.strictObject({
  version: shortText,
  dataset: shortText,
  entries: z
    .array(
      z.strictObject({
        caseId: shortText,
        repetition: z.int().min(1).max(5),
        inputSha256: sha256Hex,
        outputSha256: sha256Hex,
        gapId: shortText,
        matched: z.boolean(),
        note: z.string().trim().min(1).max(2000),
      }),
    )
    .max(5000)
    .superRefine((entries, issues) => {
      const seen = new Set<string>();
      entries.forEach((e, index) => {
        const match = JSON.stringify([e.caseId, e.repetition, e.inputSha256, e.outputSha256, e.gapId]);
        if (seen.has(match)) issues.addIssue({ code: 'custom', message: 'another entry for the same match', path: [index] });
        seen.add(match);
      });
    }),
});
export type EvalsAdjudication = z.infer<typeof evalsAdjudication>;
