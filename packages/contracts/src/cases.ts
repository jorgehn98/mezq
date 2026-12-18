import { z } from 'zod';
import { isoDate } from './corpus.ts';
import { LOCALES } from './locale.ts';
import { line, type Role } from './orgs.ts';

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

/** Where a case stands (CAS-D3). E4 and E5 add their states through the core's channels. */
export const CASE_STATES = ['draft', 'ready_for_evaluation', 'withdrawn'] as const;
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
 * The content of one revision (CAS-D2). Every field may be blank in a draft: the readiness rules,
 * not this schema, say what a submission needs. Dates are calendar days (YYYY-MM-DD); there are no
 * numbers, so the content always has a canonical JSON form to hash (CAS-D4). A CAPA action's owner
 * is a function (`QA Manager`), never a person's name.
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
      immediateActions: z.array(z.strictObject({ description: paragraph(4000), takenOn: optional(isoDate) })).max(50).default([]),
    })
    .prefault({}),
  product: z
    .strictObject({
      nameOrCode: optional(line(200)),
      batches: z.array(z.strictObject({ lot: line(100), status: optional(z.enum(BATCH_STATUSES)) })).max(200).default([]),
      affected: optional(z.enum(ANSWERS)),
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
      closedOn: optional(isoDate),
    })
    .prefault({}),
  capa: z
    .strictObject({
      actions: z
        .array(
          z.strictObject({
            type: z.enum(CAPA_ACTION_TYPES),
            description: paragraph(4000),
            ownerFunction: optional(line(120)),
            dueOn: optional(isoDate),
            status: z.enum(CAPA_ACTION_STATUSES).default('planned'),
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
 * The readiness rules (CAS-D6). The first five block a submission when they fail; the others are
 * findings E4 receives as known gaps (`origin: 'rule'`).
 */
export const RULE_IDS = [
  'required_fields',
  'deviation_report',
  'documents_ready',
  'date_order',
  'capa_action_complete',
  'capa_effectiveness',
  'human_root_cause',
  'minor_with_impact',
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

/** The catalog key of a result's text: one per rule and outcome; the web's i18n catalogs hold the text. */
export type RuleMessageKey = `cases.rules.${RuleId}.${RuleOutcome}`;

/**
 * An identifier, a date, a field path or a code: never free text, so a result can hold no customer
 * content (no spaces, at most 120 characters).
 */
const ruleCode = z.string().regex(/^[A-Za-z0-9._:[\]-]{1,120}$/);

/**
 * One result of one rule. `target` is a content path (`event.detectedOn`, `capa.actions[1]`) or a
 * linked version (`document:<versionId>`), or null for the whole case; `blocking` is the rule's,
 * whatever the outcome.
 */
export const ruleResult = z.strictObject({
  ruleId: z.enum(RULE_IDS),
  outcome: z.enum(RULE_OUTCOMES),
  blocking: z.boolean(),
  severity: z.enum(RULE_SEVERITIES),
  findingType: z.enum(FINDING_TYPES),
  target: ruleCode.nullable(),
  messageKey: z.custom<RuleMessageKey>((key) => typeof key === 'string'),
  params: z.record(z.string().regex(/^[a-zA-Z]{1,40}$/), z.union([ruleCode, z.number().int()])),
}).refine((r) => r.messageKey === `cases.rules.${r.ruleId}.${r.outcome}`, { message: 'the key of another rule or outcome', path: ['messageKey'] });
export type RuleResult = z.infer<typeof ruleResult>;