import { z } from 'zod';
import { reasonText } from './auth.ts';
import { fileName, MAX_UPLOAD_BYTES } from './documents.ts';
import type { OrgErrorCode, Page } from './orgs.ts';

// Schemas and bodies of /api/ops/corpus, the operator's console of the regulatory corpus
// (docs/decisions/corpus.md). The server validates every body with them; the web uses the same rules.

/** Who publishes a source, and the only licence each one's texts come under (CRP-D2). PIC/S has none: it forbids commercial reproduction. */
export const PUBLISHERS = ['eur-lex', 'european-commission', 'ema', 'ich'] as const;
export type Publisher = (typeof PUBLISHERS)[number];
export const LICENCES = ['eu-decision-2011-833', 'cc-by-4.0', 'ema-reuse', 'ich-reuse'] as const;
export type Licence = (typeof LICENCES)[number];
export const LICENCE_OF: Record<Publisher, Licence> = {
  'eur-lex': 'eu-decision-2011-833',
  'european-commission': 'cc-by-4.0',
  ema: 'ema-reuse',
  ich: 'ich-reuse',
};

/** How each source's headings are recognized (KNW-D2): EUR-Lex articles, EudraLex numbered paragraphs, ICH decimal sections. */
export const CORPUS_ANCHOR_PROFILES = ['eurlex-articles', 'eudralex-numbered', 'ich-decimal'] as const;
export type CorpusAnchorProfile = (typeof CORPUS_ANCHOR_PROFILES)[number];

/** English, and Spanish only where the EU publishes it officially (carry-over of E2). */
export const CORPUS_LANGUAGES = ['en', 'es'] as const;
export type CorpusLanguage = (typeof CORPUS_LANGUAGES)[number];

/** Official hosts a version's URL may point at; the database checks the same list. */
export const CORPUS_URL = /^https:\/\/(eur-lex\.europa\.eu|health\.ec\.europa\.eu|ec\.europa\.eu|commission\.europa\.eu|www\.ema\.europa\.eu|database\.ich\.org|www\.ich\.org)\//;

/** Largest PDF of a source version: the library's limit (DOC-D2). */
export const MAX_CORPUS_FILE_BYTES = MAX_UPLOAD_BYTES;

/**
 * Where a source version stands (CRP-D3): waiting for its PDF, receiving it, then the pipeline of
 * documents (scan, extraction with the source's anchor profile, indexing); `rejected` and `failed`
 * carry a code.
 */
export const CORPUS_VERSION_STATES = ['awaiting_file', 'receiving', 'scanning', 'rejected', 'extracting', 'requires_ocr', 'indexing', 'indexed', 'failed'] as const;
export type CorpusVersionState = (typeof CORPUS_VERSION_STATES)[number];
/** States the pipeline is moving forward: the console polls while one is shown. */
export const CORPUS_IN_PROGRESS: readonly CorpusVersionState[] = ['receiving', 'scanning', 'extracting', 'indexing'];

/** The regulatory state a release freezes for each of its versions (CRP-D4). */
export const REGULATORY_STATES = ['current', 'draft', 'adopted_future', 'superseded'] as const;
export type RegulatoryState = (typeof REGULATORY_STATES)[number];

export const RELEASE_STATUSES = ['draft', 'active', 'retired'] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

const line = (max: number) =>
  z
    .string()
    .normalize('NFC')
    .trim()
    .min(1)
    .max(max)
    .refine((text) => text.isWellFormed() && !/\p{Cc}/u.test(text), 'control characters or lone surrogates');

/** A calendar date, YYYY-MM-DD, that exists. */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'not a date');

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

export const sourceCode = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);

/** A new source; its licence follows from its publisher (CRP-D2). */
export const createSourceRequest = z
  .strictObject({
    code: sourceCode,
    title: line(255),
    publisher: z.enum(PUBLISHERS),
    licence: z.enum(LICENCES),
    attribution: line(255),
    anchorProfile: z.enum(CORPUS_ANCHOR_PROFILES),
  })
  .refine((s) => LICENCE_OF[s.publisher] === s.licence, { message: 'licence of another publisher', path: ['licence'] });
export type CreateSourceRequest = z.infer<typeof createSourceRequest>;

/**
 * When a version applies (CRP-D3): a draft never does (its dates are left out); a final version from
 * `effectiveFrom`, until `effectiveTo` when it is known.
 */
const dates = {
  draft: z.boolean(),
  effectiveFrom: isoDate.nullable(),
  effectiveTo: isoDate.nullable(),
};
const datesHold = (d: { draft: boolean; effectiveFrom: string | null; effectiveTo: string | null }) =>
  (d.draft || d.effectiveFrom !== null) && (d.effectiveTo === null || (d.effectiveFrom !== null && d.effectiveTo > d.effectiveFrom));

/**
 * A new version of a source. `newRevision`: the same edition and language again as its next revision
 * (another extraction, such as a new pipeline), since a version's text is never replaced (CRP-D3).
 */
export const createVersionRequest = z
  .strictObject({
    edition: line(120),
    language: z.enum(CORPUS_LANGUAGES),
    url: z.string().trim().max(2048).regex(CORPUS_URL),
    newRevision: z.boolean().optional(),
    ...dates,
  })
  .refine(datesHold, { message: 'a final version needs its start, before its end', path: ['effectiveFrom'] });
export type CreateVersionRequest = z.infer<typeof createVersionRequest>;

/** A correction of a version's dates, with its reason: releases keep the states they froze (CRP-D5). */
export const changeDatesRequest = z.strictObject({ ...dates, reason: reasonText }).refine(datesHold, { message: 'a final version needs its start, before its end', path: ['effectiveFrom'] });
export type ChangeDatesRequest = z.infer<typeof changeDatesRequest>;

/** The PDF's name, sent with its bytes (`?fileName=`): one line ending in .pdf. */
export const corpusFileName = fileName.refine((name) => /\.pdf$/i.test(name), 'a PDF');

/** A release of these versions, in the states they have on `asOf` (today when left out). */
export const buildReleaseRequest = z.strictObject({ versionIds: z.array(uuid).min(1).max(200), asOf: isoDate.optional() });
export type BuildReleaseRequest = z.infer<typeof buildReleaseRequest>;

export type CorpusVersionView = {
  id: string;
  sourceId: string;
  edition: string;
  language: CorpusLanguage;
  revision: number;
  url: string;
  draft: boolean;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  /** The state these dates give today, for the console; a release freezes its own. */
  stateToday: RegulatoryState;
  fileName: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  state: CorpusVersionState;
  /** While `receiving`: when its reservation expires, after which another upload may take it (CRP-D3). */
  receivingUntil: string | null;
  rejection: { code: string; detail: string | null } | null;
  failure: { stage: string; code: string } | null;
  retryable: boolean;
  /** The canonical text's SHA-256, its chunks and its PDF pages without text, once extracted. */
  contentSha256: string | null;
  chunks: number | null;
  pagesWithoutText: number | null;
  createdAt: string;
};

export type CorpusSourceView = {
  id: string;
  code: string;
  title: string;
  publisher: Publisher;
  licence: Licence;
  attribution: string;
  anchorProfile: CorpusAnchorProfile;
  createdAt: string;
  versions: CorpusVersionView[];
};

export type ReleaseItemView = {
  versionId: string;
  sourceId: string;
  sourceCode: string;
  sourceTitle: string;
  edition: string;
  language: CorpusLanguage;
  revision: number;
  state: RegulatoryState;
  /** The state the version's dates give today: different from `state` once a date has passed or changed. */
  stateToday: RegulatoryState;
  licence: Licence;
  attribution: string;
};

/** One question against one version: each current or adopted version of its source must answer it (CRP-D6). */
export type RegressionResultView = { source: string; versionId: string; state: RegulatoryState; query: string; anchor: string; rank: number | null };

export type RegressionRunView = {
  id: string;
  passed: boolean;
  regressionSha256: string;
  /** Whether it ran with the query set in force (a run of an older set does not allow activation). */
  current: boolean;
  ranAt: string;
  /** Sources of the release without a query in the set: each needs at least one. */
  uncovered: string[];
  results: RegressionResultView[];
};

/** Why a draft cannot be activated yet (CRP-D6). */
export const ACTIVATION_BLOCKERS = ['regression_missing', 'regression_failed', 'embeddings_missing', 'states_outdated', 'texts_changed'] as const;
export type ActivationBlocker = (typeof ACTIVATION_BLOCKERS)[number];

export type ReleaseSummary = {
  id: string;
  number: number;
  asOf: string;
  origin: 'operator' | 'date_change';
  status: ReleaseStatus;
  manifestSha256: string;
  items: number;
  createdAt: string;
  activatedAt: string | null;
  retiredAt: string | null;
  /** The active release whose frozen states no longer hold today (CRP-D5). */
  outdated: boolean;
};

export type ReleaseDetail = ReleaseSummary & {
  embeddingProfile: string;
  pipelineVersion: number;
  itemsDetail: ReleaseItemView[];
  /** Chunks of its versions still without a vector under its profile. */
  missingEmbeddings: number;
  lastRegression: RegressionRunView | null;
  /** Empty for a draft that can be activated now. */
  blockers: ActivationBlocker[];
};

/** The console's lists: one page each, with a total and an opaque cursor (pass back `nextCursor`). */
export const corpusPageQuery = z.strictObject({
  cursor: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,62}$|^\d{1,9}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type CorpusSources = Page<CorpusSourceView>;
export type CorpusReleases = Page<ReleaseSummary>;

/** A version a release may include (it has its text), for the console's picker. */
export type ReadyVersion = { id: string; sourceCode: string; sourceTitle: string; edition: string; language: CorpusLanguage; revision: number; stateToday: RegulatoryState };

/**
 * What the operator must look at (CRP-D5): the active release no longer holds today, with the draft
 * release made in today's states, or the conflict that kept one from being made.
 */
export type CorpusAlert = { kind: 'outdated'; releaseId: string; number: number; items: number; draftReleaseId: string | null; conflict: 'duplicate_state' | 'mixed_pipeline' | null };

/**
 * Error bodies of the corpus console besides the organizations': a code or version that exists,
 * a file refused as it arrived, a version or release in the wrong state for the command.
 */
export type CorpusErrorCode =
  | OrgErrorCode
  | 'code_taken'
  | 'version_exists'
  | 'unsupported_format'
  | 'file_too_large'
  | 'storage_unavailable'
  | 'upload_interrupted'
  | 'upload_too_slow'
  | 'not_retryable'
  | 'not_ready'
  | 'duplicate_state'
  | 'not_draft'
  | 'regression_unavailable'
  | 'mixed_pipeline'
  | 'uploads_busy'
  | ActivationBlocker;
export type CorpusErrorResponse = { error: CorpusErrorCode };