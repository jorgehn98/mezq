import { z } from 'zod';
import { reasonText } from './auth.ts';
import { isoDate } from './corpus.ts';
import { VERSION_STATES } from './documents.ts';
import { LOCALES } from './locale.ts';
import { line, type OrgErrorCode, type Role } from './orgs.ts';

// Contracts of the cases core (docs/decisions/cases.md): who reads and writes a case, the content of
// a revision (schema v1), the roles of its documents and the output of the readiness rules. The
// server validates every revision with `caseContentV1`; the web uses the same rules while editing.

/**
 * Who reads cases and who writes them (CAS-D1, the same split as DOC-D7): review, approval and the
 * read-only audit read; review and approval write, and the core narrows writing to the case's
 * creator and assigned reviewer. Administration never reads GMP content.
 */
export const CASE_READERS: readonly Role[] = ['auditor', 'qa_reviewer', 'qa_approver'];
export const CASE_WRITERS: readonly Role[] = ['qa_reviewer', 'qa_approver'];

/**
 * Where a case stands (CAS-D3). `evaluated` (CAS-D11): an evaluation of its submitted revision
 * completed; it is still submitted and may be evaluated again. E5's states, which only the reviews
 * core reaches through the core's channels (CAS-D12): `in_approval` (the reviewer signed and sent the
 * QA review; it waits for the approver) and `review_approved` (the QA review was approved and signed;
 * only reopening it, into a new revision, leaves it).
 */
export const CASE_STATES = ['draft', 'ready_for_evaluation', 'evaluated', 'in_approval', 'review_approved', 'withdrawn'] as const;
export type CaseState = (typeof CASE_STATES)[number];

/** The version of `caseContentV1`, stored with every revision as `content_schema_version`. */
export const CASE_CONTENT_SCHEMA_VERSION = 1;

/** An empty string, or one of white space only, is a field left blank: it parses as null. */
const blank = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? null : value);

/** Several lines of text: NFC, trimmed, line feeds and tabs allowed, no other control characters. */
const paragraph = (max: number) =>
  z
    .string()
    .normalize('NFC')
    .trim()
    .min(1)
    .max(max)
    .refine((text) => text.isWellFormed() && !/[^\P{Cc}\n\t]/u.test(text), 'control characters or lone surrogates');

/** A field a draft may leave blank: absent, null and blank all parse as null. */
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(blank, schema.nullable()).default(null);

export const DETECTION_METHODS = [
  'in_process_control',
  'batch_record_review',
  'laboratory_testing',
  'environmental_monitoring',
  'equipment_alarm',
  'inspection_or_audit',
  'complaint',
  'other',
] as const;
export type DetectionMethod = (typeof DETECTION_METHODS)[number];

export const BATCH_STATUSES = ['quarantine', 'released', 'distributed'] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

/** Yes, no or unknown: whether the product is affected and each impact. */
export const ANSWERS = ['yes', 'no', 'unknown'] as const;
export type Answer = (typeof ANSWERS)[number];

export const CLASSIFICATIONS = ['minor', 'major', 'critical'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

export const IMPACT_AREAS = ['quality', 'patient', 'marketingAuthorization', 'validation', 'otherBatches'] as const;
export type ImpactArea = (typeof IMPACT_AREAS)[number];

export const INVESTIGATION_METHODS = ['five_whys', 'ishikawa', 'fault_tree', 'fmea', 'other', 'none'] as const;
export type InvestigationMethod = (typeof INVESTIGATION_METHODS)[number];

export const ROOT_CAUSE_CATEGORIES = ['human', 'equipment', 'method', 'material', 'environment', 'measurement', 'unknown'] as const;
export type RootCauseCategory = (typeof ROOT_CAUSE_CATEGORIES)[number];

export const CAPA_ACTION_TYPES = ['correction', 'corrective', 'preventive'] as const;
export type CapaActionType = (typeof CAPA_ACTION_TYPES)[number];

export const CAPA_ACTION_STATUSES = ['planned', 'in_progress', 'completed'] as const;
export type CapaActionStatus = (typeof CAPA_ACTION_STATUSES)[number];

const impact = z.strictObject({ answer: optional(z.enum(ANSWERS)), notes: optional(paragraph(4000)) }).prefault({});

/**
 * The content of one revision (CAS-D2). Every field may be blank in a draft, inside the rows of a
 * list too: the readiness rules, not this schema, say what a submission needs. Dates are calendar days (YYYY-MM-DD); there are no
 * numbers, so the content always has a canonical JSON form to hash (CAS-D4). A CAPA action's owner
 * is a function (`QA Manager`), never a person's name. Frozen: stored revisions parse with it, so any
 * change is a new `caseContentV2` beside it (a test pins its shape).
 */
export const caseContentV1 = z.strictObject({
  header: z.strictObject({ externalReference: optional(line(100)), title: optional(line(200)), language: z.enum(LOCALES) }),
  event: z
    .strictObject({
      occurredOn: optional(isoDate),
      detectedOn: optional(isoDate),
      recordedOn: optional(isoDate),
      detectionMethod: optional(z.enum(DETECTION_METHODS)),
      areaOrProcess: optional(line(200)),
      description: optional(paragraph(20_000)),
      immediateActions: z.array(z.strictObject({ description: optional(paragraph(4000)), takenOn: optional(isoDate) })).max(50).default([]),
      /** Why no immediate action applies («no procede»): stands in for the immediate actions at submission. */
      immediateActionsNotApplicable: optional(paragraph(4000)),
    })
    .prefault({}),
  product: z
    .strictObject({
      nameOrCode: optional(line(200)),
      batches: z.array(z.strictObject({ lot: optional(line(100)), status: optional(z.enum(BATCH_STATUSES)) })).max(200).default([]),
      affected: optional(z.enum(ANSWERS)),
      /** The assessment of a market action (recall) for released or distributed batches, and its decision: answers market_action. */
      marketActionAssessment: optional(paragraph(4000)),
    })
    .prefault({}),
  classification: z
    .strictObject({ proposed: optional(z.enum(CLASSIFICATIONS)), justification: optional(paragraph(4000)) })
    .prefault({}),
  impact: z
    .strictObject({ quality: impact, patient: impact, marketingAuthorization: impact, validation: impact, otherBatches: impact })
    .prefault({}),
  investigation: z
    .strictObject({
      method: optional(z.enum(INVESTIGATION_METHODS)),
      rootCauseCategory: optional(z.enum(ROOT_CAUSE_CATEGORIES)),
      rootCauseStatement: optional(paragraph(20_000)),
      /** Why a human root cause is not a systemic one (procedure, training, workload, design): EU GMP chapter 1, 1.4(xiv). */
      systemicCausesExcluded: optional(paragraph(4000)),
      closedOn: optional(isoDate),
    })
    .prefault({}),
  capa: z
    .strictObject({
      actions: z
        .array(
          z.strictObject({
            type: optional(z.enum(CAPA_ACTION_TYPES)),
            description: optional(paragraph(4000)),
            ownerFunction: optional(line(120)),
            dueOn: optional(isoDate),
            status: optional(z.enum(CAPA_ACTION_STATUSES)),
            /** When a completed action was done; a completed action needs it instead of its due date. */
            completedOn: optional(isoDate),
          }),
        )
        .max(100)
        .default([]),
      effectiveness: z
        .strictObject({
          criterion: optional(paragraph(4000)),
          method: optional(paragraph(4000)),
          plannedOn: optional(isoDate),
          notNeededJustification: optional(paragraph(4000)),
        })
        .prefault({}),
      /** Why no CAPA applies («no procede»): answers capa_present. */
      notApplicable: optional(paragraph(4000)),
    })
    .prefault({}),
});
export type CaseContentV1 = z.infer<typeof caseContentV1>;

/**
 * The role of a document in a revision (CAS-D5). A submission needs exactly one deviation report;
 * a revision holds at most one of each of the first three and any number of evidence and SOPs.
 * `sop` links the organization's SOPs the case relies on; E4 also searches every current SOP.
 */
export const CASE_DOCUMENT_ROLES = ['deviation_report', 'investigation_report', 'capa_plan', 'evidence', 'sop'] as const;
export type CaseDocumentRole = (typeof CASE_DOCUMENT_ROLES)[number];
export const SINGLE_DOCUMENT_ROLES: readonly CaseDocumentRole[] = ['deviation_report', 'investigation_report', 'capa_plan'];

/** What an evidence document is; only `evidence` links carry one. */
export const EVIDENCE_KINDS = ['batch_record', 'laboratory_result', 'monitoring_data', 'equipment_record', 'training_record', 'other'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** One document version linked to a revision, with its role. */
export const caseDocumentLink = z
  .strictObject({ role: z.enum(CASE_DOCUMENT_ROLES), versionId: uuid, evidenceKind: z.enum(EVIDENCE_KINDS).nullable().default(null) })
  .refine((link) => (link.role === 'evidence') === (link.evidenceKind !== null), { message: 'evidence, and only evidence, has a kind', path: ['evidenceKind'] });
export type CaseDocumentLink = z.infer<typeof caseDocumentLink>;

/** The documents of a revision: each version once, at most one of each single role. */
export const caseDocumentLinks = z
  .array(caseDocumentLink)
  .max(200)
  .refine((links) => new Set(links.map((l) => l.versionId)).size === links.length, 'a version linked twice')
  .refine((links) => SINGLE_DOCUMENT_ROLES.every((role) => links.filter((l) => l.role === role).length <= 1), 'a single role linked twice');

/**
 * The readiness rules (CAS-D6). The first six block a submission when they fail; the others are
 * findings E4 receives as known gaps (`origin: 'rule'`).
 */
export const RULE_IDS = [
  'required_fields',
  'deviation_report',
  'documents_ready',
  'date_order',
  'date_range',
  'capa_action_complete',
  'capa_effectiveness',
  'capa_present',
  'human_root_cause',
  'classification_justified',
  'minor_with_impact',
  'market_action',
  'investigation_present',
  'investigation_duration',
  'latest_versions',
] as const;
export type RuleId = (typeof RULE_IDS)[number];

export const RULE_OUTCOMES = ['passed', 'failed', 'not_applicable'] as const;
export type RuleOutcome = (typeof RULE_OUTCOMES)[number];
export const RULE_SEVERITIES = ['high', 'medium', 'low'] as const;
export type RuleSeverity = (typeof RULE_SEVERITIES)[number];
export const FINDING_TYPES = ['gap', 'contradiction', 'missing_evidence'] as const;
export type FindingType = (typeof FINDING_TYPES)[number];

/** What each rule is: whether it blocks a submission, its severity and the kind of finding it gives. The single home of both. */
export const RULE_META: Record<RuleId, { blocking: boolean; severity: RuleSeverity; findingType: FindingType }> = {
  required_fields: { blocking: true, severity: 'high', findingType: 'gap' },
  deviation_report: { blocking: true, severity: 'high', findingType: 'missing_evidence' },
  documents_ready: { blocking: true, severity: 'high', findingType: 'missing_evidence' },
  date_order: { blocking: true, severity: 'high', findingType: 'contradiction' },
  date_range: { blocking: true, severity: 'high', findingType: 'contradiction' },
  capa_action_complete: { blocking: true, severity: 'high', findingType: 'gap' },
  capa_effectiveness: { blocking: false, severity: 'medium', findingType: 'gap' },
  capa_present: { blocking: false, severity: 'high', findingType: 'gap' },
  human_root_cause: { blocking: false, severity: 'medium', findingType: 'gap' },
  classification_justified: { blocking: false, severity: 'medium', findingType: 'gap' },
  minor_with_impact: { blocking: false, severity: 'high', findingType: 'contradiction' },
  market_action: { blocking: false, severity: 'high', findingType: 'gap' },
  investigation_present: { blocking: false, severity: 'high', findingType: 'missing_evidence' },
  investigation_duration: { blocking: false, severity: 'low', findingType: 'gap' },
  latest_versions: { blocking: false, severity: 'medium', findingType: 'gap' },
};

/** The catalog key of a result's text: one per rule and outcome; the web's i18n catalogs hold the text. */
export type RuleMessageKey = `cases.rules.${RuleId}.${RuleOutcome}`;

/** The zod internals the path walker reads: each wrapper's inner schema, an object's shape, an array's element and checks. */
type SchemaDef = {
  type: string;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  innerType?: z.ZodType;
  out?: z.ZodType;
  checks?: { _zod: { def: { check: string; maximum?: number } } }[];
};

/**
 * Every path of `caseContentV1`, an array's items written `[]` (`event.immediateActions[].takenOn`),
 * and the most items each list takes (`event.immediateActions` → 50).
 */
function contentPaths(schema: z.ZodType, prefix: string, paths: Set<string>, lists: Map<string, number>) {
  const def = schema._zod.def as unknown as SchemaDef;
  if (def.type === 'object' && def.shape) {
    for (const [key, child] of Object.entries(def.shape)) {
      const path = prefix ? `${prefix}.${key}` : key;
      paths.add(path);
      contentPaths(child, path, paths, lists);
    }
  } else if (def.type === 'array' && def.element) {
    const max = def.checks?.find((c) => c._zod.def.check === 'max_length')?._zod.def.maximum;
    if (max === undefined) throw new Error(`content list ${prefix} has no maximum`);
    lists.set(prefix, max);
    paths.add(`${prefix}[]`);
    contentPaths(def.element, `${prefix}[]`, paths, lists);
  } else if (def.type === 'pipe' && def.out) {
    contentPaths(def.out, prefix, paths, lists);
  } else if (def.innerType) {
    contentPaths(def.innerType, prefix, paths, lists);
  }
}
const CONTENT_PATHS = new Set<string>();
const CONTENT_LISTS = new Map<string, number>();
contentPaths(caseContentV1, '', CONTENT_PATHS, CONTENT_LISTS);

/**
 * A path of the content with its indices (`capa.actions[1].dueOn`): the closed grammar a result may
 * point at. Each index is written without leading zeros and stays below its list's maximum; brackets
 * appear only as such an index.
 */
export function isContentPath(path: string): boolean {
  const index = /\[(0|[1-9][0-9]{0,3})\]/g;
  let template = '';
  let last = 0;
  for (let match = index.exec(path); match; match = index.exec(path)) {
    const segment = path.slice(last, match.index);
    if (/[[\]]/.test(segment)) return false;
    template += segment;
    if (Number(match[1]) >= (CONTENT_LISTS.get(template) ?? 0)) return false;
    template += '[]';
    last = index.lastIndex;
  }
  const tail = path.slice(last);
  return !/[[\]]/.test(tail) && CONTENT_PATHS.has(template + tail);
}

const contentPath = z.string().max(120).refine(isContentPath, 'not a path of the content');

const none = z.strictObject({});
const dateField = z.union([z.literal('submittedOn'), contentPath]);

/**
 * The parameters a failed result of each rule carries: enum values, ISO dates, integers, UUIDs and
 * paths of the content, never text. A result that passed or does not apply carries none.
 */
export const RULE_PARAMS: Record<RuleId, z.ZodType<Record<string, string | number>>> = {
  required_fields: none,
  deviation_report: none,
  documents_ready: z.strictObject({ role: z.enum(CASE_DOCUMENT_ROLES), state: z.enum(VERSION_STATES) }),
  date_order: z.strictObject({ earlier: dateField, earlierDate: isoDate, later: dateField, laterDate: isoDate }),
  date_range: z.strictObject({ date: isoDate, min: isoDate, max: isoDate }),
  capa_action_complete: none,
  capa_effectiveness: none,
  capa_present: z.strictObject({ classification: z.enum(['major', 'critical']) }),
  human_root_cause: none,
  classification_justified: none,
  minor_with_impact: none,
  market_action: z.strictObject({ status: z.enum(['released', 'distributed']) }),
  investigation_present: z.strictObject({ classification: z.enum(['major', 'critical']) }),
  investigation_duration: z.strictObject({ from: isoDate, to: isoDate, days: z.number().int().min(0), maxDays: z.number().int().min(1) }),
  latest_versions: z.strictObject({ role: z.enum(CASE_DOCUMENT_ROLES), latestVersionId: uuid }),
};

const documentTarget = /^document:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * One result of one rule. Nothing in it can hold customer content: `target` is a path of the
 * content (`event.detectedOn`, `capa.actions[1].dueOn`) or a linked version (`document:<versionId>`),
 * or null for the whole case; `params` follow their rule's schema (RULE_PARAMS); `blocking`,
 * `severity` and `findingType` are the rule's (RULE_META), whatever the outcome.
 */
export const ruleResult = z
  .strictObject({
    ruleId: z.enum(RULE_IDS),
    outcome: z.enum(RULE_OUTCOMES),
    blocking: z.boolean(),
    severity: z.enum(RULE_SEVERITIES),
    findingType: z.enum(FINDING_TYPES),
    target: z.string().nullable(),
    messageKey: z.custom<RuleMessageKey>((key) => typeof key === 'string'),
    params: z.record(z.string(), z.union([z.string(), z.number()])),
  })
  .superRefine((r, ctx) => {
    const meta = RULE_META[r.ruleId];
    if (r.blocking !== meta.blocking || r.severity !== meta.severity || r.findingType !== meta.findingType) {
      ctx.addIssue({ code: 'custom', message: 'the metadata of another rule', path: ['ruleId'] });
    }
    if (r.messageKey !== `cases.rules.${r.ruleId}.${r.outcome}`) ctx.addIssue({ code: 'custom', message: 'the key of another rule or outcome', path: ['messageKey'] });
    if (r.outcome !== 'failed') {
      if (r.target !== null || Object.keys(r.params).length > 0) ctx.addIssue({ code: 'custom', message: 'only a failure has a target and parameters', path: ['target'] });
      return;
    }
    if (r.target !== null && !isContentPath(r.target) && !documentTarget.test(r.target)) ctx.addIssue({ code: 'custom', message: 'not a path of the content or a version', path: ['target'] });
    if (!RULE_PARAMS[r.ruleId].safeParse(r.params).success) ctx.addIssue({ code: 'custom', message: 'parameters of another shape', path: ['params'] });
  });
export type RuleResult = z.infer<typeof ruleResult>;

/** A member as a case shows them: null when nobody is assigned or the assignee is no longer an active member («sin asignar», CAS-D8). */
export type CaseMember = { userId: string; displayName: string | null };

/** A case in the lists (CAS-D8): «Mi trabajo» is the cases the user reviews or is to approve, in draft, ready for evaluation or evaluated. */
export type CaseSummary = {
  id: string;
  /** Mezq's reference, DEV-0001, numbered per organization; the customer's own lives in the content. */
  reference: string;
  /** The head revision's title, null while blank. */
  title: string | null;
  state: CaseState;
  /** E4 is evaluating the submitted revision: nothing is edited until it ends (CAS-D3). */
  evaluationInProgress: boolean;
  reviewer: CaseMember | null;
  approver: CaseMember | null;
  createdAt: string;
  updatedAt: string;
};

/** A document version linked to a revision, with its SHA-256 when linked and where it stands now in the library. */
export type LinkedDocumentView = {
  role: CaseDocumentRole;
  evidenceKind: EvidenceKind | null;
  documentId: string;
  versionId: string;
  sha256: string;
  state: (typeof VERSION_STATES)[number];
  latestVersionId: string | null;
};

/** One revision whole: its content, its links and who saved it. */
export type RevisionView = {
  id: string;
  number: number;
  contentSchemaVersion: number;
  content: CaseContentV1;
  contentSha256: string;
  parentRevisionId: string | null;
  changeReason: string | null;
  createdAt: string;
  createdBy: CaseMember;
  documents: LinkedDocumentView[];
};

/** A stored rule run of a submission (CAS-D6), or the readiness check of the head revision (not stored, id null). */
export type RuleRunView = {
  id: string | null;
  revisionId: string;
  rulesetVersion: string;
  rulesetSha256: string;
  inputSha256: string;
  submittedAt: string;
  passed: boolean;
  results: RuleResult[];
};

/**
 * What the reading user may do on the case now, as the core's commands decide it (CAS-D8): the web
 * offers only these. Nothing is reserved by it; every command checks again when it runs.
 */
export type CasePermissions = {
  /** Save a new revision: a writing member who created the case or reviews it, never its approver, while it is open. */
  edit: boolean;
  /** Whether a save needs a reason: a submission of the case passed once (CAS-D8). */
  saveNeedsReason: boolean;
  submit: boolean;
  /** Back to draft, the same head revision: an editor, on a submitted case (ready for evaluation or evaluated). */
  reopen: boolean;
  /** Reopen an approved QA review (CAS-D12): an editor, on `review_approved`; it makes a new revision and needs a reason. */
  reopenApproved: boolean;
  withdraw: boolean;
  /** Ask E4 for an evaluation (CAS-D11): an editor, on a submitted case not being evaluated. */
  evaluate: boolean;
  /** An approver of the organization, or the case's own reviewer, while it is not withdrawn. */
  reassign: boolean;
};

export type CaseDetail = CaseSummary & {
  createdBy: CaseMember;
  submittedAt: string | null;
  head: RevisionView;
  /** The latest stored run of the head revision: the last submission of it, passed or blocked. */
  lastRuleRun: RuleRunView | null;
  permissions: CasePermissions;
};

/** One revision in the history (CAS-D8): what it changed from its parent, without its content. */
export type RevisionSummary = {
  id: string;
  number: number;
  contentSha256: string;
  changeReason: string | null;
  createdAt: string;
  createdBy: CaseMember;
  /** Paths of the content fields that differ from the parent (`event.description`, `capa.actions`). */
  changedFields: string[];
  /** A version whose role or evidence kind changed is removed and added again. */
  documentsAdded: { role: CaseDocumentRole; evidenceKind: EvidenceKind | null; documentId: string; versionId: string }[];
  documentsRemoved: { role: CaseDocumentRole; evidenceKind: EvidenceKind | null; documentId: string; versionId: string }[];
};

// ----- /api/orgs/:slug/cases (T19): the bodies and queries the server validates and the web checks before asking -----

/** The cases list: by state, or `mine=1` («Mi trabajo»: reviewer or approver), with the opaque cursor the previous page returned. */
export const casesQuery = z.strictObject({
  state: z.enum(CASE_STATES).optional(),
  mine: z.literal('1').optional(),
  cursor: z
    .string()
    .regex(/^[0-9]{1,15}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/** A new case: its first revision's content and links, and optionally its approver (CAS-D8). */
export const createCaseRequest = z.strictObject({ content: caseContentV1, documents: caseDocumentLinks.default([]), approverUserId: uuid.nullable().default(null) });
export type CreateCaseRequest = z.input<typeof createCaseRequest>;

/** A new revision on top of the head the editor loaded; a reason after a passed submission (CAS-D8). */
export const saveRevisionRequest = z.strictObject({ expectedHeadRevisionId: uuid, content: caseContentV1, documents: caseDocumentLinks.default([]), reason: reasonText.optional() });
export type SaveRevisionRequest = z.input<typeof saveRevisionRequest>;

/** Submits the head the user saw (CAS-D3). */
export const submitCaseRequest = z.strictObject({ expectedHeadRevisionId: uuid });

/**
 * Reopens or withdraws the case the page showed, with a reason: the head and the state it was in.
 * What a reopening does depends on the state (a submitted case goes back to draft; an approved one
 * gets a new revision and needs its cycle again), so on another head it is `stale` and in another
 * state `case_changed`, and nothing happens that the user did not read (CAS-D3).
 */
export const caseTransitionRequest = z.strictObject({ expectedHeadRevisionId: uuid, expectedState: z.enum(CASE_STATES), reason: reasonText });
export type CaseTransitionRequest = z.infer<typeof caseTransitionRequest>;

/**
 * A new reviewer, a new approver (null: nobody yet) or both, with a reason. Only what changes, each
 * with who the page showed (`expected`, null for «sin asignar»): when someone else changed it since,
 * it is `case_changed`, never undone in silence (CAS-D8).
 */
export const reassignCaseRequest = z
  .strictObject({
    reviewer: z.strictObject({ expected: uuid.nullable(), userId: uuid }).optional(),
    approver: z.strictObject({ expected: uuid.nullable(), userId: uuid.nullable() }).optional(),
    reason: reasonText,
  })
  .refine((r) => r.reviewer !== undefined || r.approver !== undefined, 'nothing to assign');
export type ReassignCaseRequest = z.infer<typeof reassignCaseRequest>;

export type CaseCreatedResponse = { caseId: string; reference: string; revisionId: string };
export type RevisionSavedResponse = { status: 'done'; revisionId: string; number: number } | { status: 'unchanged' };
/** A submission's outcome: ready for evaluation, or blocked with the stored run that says why (SC-10). */
export type SubmitCaseResponse = { outcome: 'submitted' | 'blocked'; ruleRun: RuleRunView };

/** A member a case can be assigned to: a writing role for the reviewer, qa_approver for the approver. */
export type CaseAssignee = { userId: string; displayName: string; roles: Role[] };

/**
 * Error bodies of the case routes, besides the organization's: each refusal of the core's commands
 * (CAS-D3, CAS-D8). A case of another organization is `not_found`, as one that does not exist.
 */
export type CaseErrorCode =
  | OrgErrorCode
  /** Someone saved a newer revision since the editor loaded the case: reload it. */
  | 'stale'
  /** The case moved on since the page loaded it (its state or its assignment is another): reload it. */
  | 'case_changed'
  | 'withdrawn'
  | 'evaluation_in_progress'
  | 'reason_required'
  | 'invalid_content'
  | 'invalid_documents'
  | 'document_not_found'
  | 'document_not_ready'
  | 'invalid_reviewer'
  | 'invalid_approver'
  | 'same_person'
  | 'already_submitted'
  | 'not_submitted'
  /** The case waits for its approver (CAS-D12): nothing but returning, approving or reassigning changes it. */
  | 'in_approval'
  /** Its QA review was approved (CAS-D12): only reopening it, with a reason, or reassigning changes it. */
  | 'review_approved'
  /** A reassignment while the case is in approval must keep an approver (CAS-D12). */
  | 'approver_required';
