import {
  CASE_CONTENT_SCHEMA_VERSION,
  RULE_IDS,
  type CaseContentV1,
  type CaseDocumentRole,
  type FindingType,
  type RuleId,
  type RuleOutcome,
  type RuleResult,
  type RuleSeverity,
} from '@mezq/contracts/cases';
import type { VersionState } from '@mezq/contracts/documents';
import { canonicalJson, sha256Hex } from '../../../kernel/hash.ts';

/**
 * The readiness rules of a case (CAS-D6): pure functions of a revision's content, its linked
 * versions and the moment it is submitted, never the system clock. Change what any rule decides and
 * RULESET_VERSION changes with it: a rule run records the version and the ruleset's hash, and E4 and
 * the exported report name them.
 */
export const RULESET_VERSION = '1.0.0';

/** The ruleset's parameters; the investigation limit is the owner's (2026-12-18), until the pilot confirms its own. */
export const RULESET_PARAMETERS = { investigationMaxDays: 30 } as const;

const RULES: Record<RuleId, { blocking: boolean; severity: RuleSeverity; findingType: FindingType }> = {
  required_fields: { blocking: true, severity: 'high', findingType: 'gap' },
  deviation_report: { blocking: true, severity: 'high', findingType: 'missing_evidence' },
  documents_ready: { blocking: true, severity: 'high', findingType: 'missing_evidence' },
  date_order: { blocking: true, severity: 'high', findingType: 'contradiction' },
  capa_action_complete: { blocking: true, severity: 'high', findingType: 'gap' },
  capa_effectiveness: { blocking: false, severity: 'medium', findingType: 'gap' },
  human_root_cause: { blocking: false, severity: 'medium', findingType: 'gap' },
  minor_with_impact: { blocking: false, severity: 'high', findingType: 'contradiction' },
  investigation_present: { blocking: false, severity: 'high', findingType: 'missing_evidence' },
  investigation_duration: { blocking: false, severity: 'low', findingType: 'gap' },
  latest_versions: { blocking: false, severity: 'medium', findingType: 'gap' },
};

const canonicalRuleset = canonicalJson({
  version: RULESET_VERSION,
  contentSchemaVersion: CASE_CONTENT_SCHEMA_VERSION,
  parameters: RULESET_PARAMETERS,
  rules: RULE_IDS.map((id) => ({ id, ...RULES[id] })),
});

/** The ruleset's RFC 8785 form and its SHA-256: version, parameters and each rule's id, blocking, severity and type. */
export const RULESET = { version: RULESET_VERSION, canonical: canonicalRuleset, sha256: sha256Hex(canonicalRuleset) } as const;

/**
 * A document version linked to the revision, as `documents` reports it at submission:
 * `latestVersionId` is the newest version of the same document that has text (indexed or extracted
 * with gaps), or null if none has.
 */
export interface LinkedVersion {
  role: CaseDocumentRole;
  documentId: string;
  versionId: string;
  state: VersionState;
  latestVersionId: string | null;
}

export interface RuleInput {
  content: CaseContentV1;
  documents: readonly LinkedVersion[];
  /** The submission's instant (`submitted_at`): the rules' only "now". */
  submittedAt: Date;
}

/** What a submission stores as its rule run. `passed` is false when any blocking rule failed. */
export interface RuleRun {
  rulesetVersion: string;
  rulesetSha256: string;
  inputSha256: string;
  results: RuleResult[];
  passed: boolean;
}

/** States whose text E4 can read (DOC-D3): any other linked version blocks the submission. */
const READY_STATES: readonly VersionState[] = ['indexed', 'extracted_with_gaps'];

type Failure = { target: string | null; params?: Record<string, string | number> };
/** A rule gives its failures, `[]` when it passes, or null when it does not apply. */
type Check = (input: RuleInput, submittedOn: string) => Failure[] | null;

const isBlank = (value: unknown) => value === null || (Array.isArray(value) && value.length === 0);
const daysBetween = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
const docTarget = (d: LinkedVersion) => `document:${d.versionId}`;

/**
 * The submission's calendar day for comparing dates (CAS-D7): the latest day anywhere on Earth at
 * that instant (UTC+14). A date the user wrote as today, wherever they are, is never after it, so
 * the date rule blocks no true date; the price is at most a day of tolerance for a wrong one.
 */
const submissionDay = (at: Date) => new Date(at.getTime() + 14 * 3_600_000).toISOString().slice(0, 10);

const CHECKS: Record<RuleId, Check> = {
  required_fields: ({ content: c }) =>
    (
      [
        ['header.title', c.header.title],
        ['event.description', c.event.description],
        ['event.occurredOn', c.event.occurredOn],
        ['event.detectedOn', c.event.detectedOn],
        ['event.recordedOn', c.event.recordedOn],
        ['classification.proposed', c.classification.proposed],
        ['event.immediateActions', c.event.immediateActions],
      ] as const
    )
      .filter(([, value]) => isBlank(value))
      .map(([target]) => ({ target })),

  deviation_report: ({ documents }) => (documents.some((d) => d.role === 'deviation_report') ? [] : [{ target: null }]),

  documents_ready: ({ documents }) =>
    documents.length === 0 ? null : documents.filter((d) => !READY_STATES.includes(d.state)).map((d) => ({ target: docTarget(d), params: { role: d.role, state: d.state } })),

  // Occurrence, detection, record and submission, in that order: each known date against the
  // previous known one, so a missing date does not hide a disorder around it.
  date_order: ({ content: { event } }, submittedOn) => {
    const dates: [string, string | null][] = [
      ['event.occurredOn', event.occurredOn],
      ['event.detectedOn', event.detectedOn],
      ['event.recordedOn', event.recordedOn],
    ];
    const known = dates.flatMap(([field, date]): [string, string][] => (date === null ? [] : [[field, date]]));
    if (known.length === 0) return null;
    const slots: [string, string][] = [...known, ['submittedOn', submittedOn]];
    const failures: Failure[] = [];
    for (let i = 1; i < slots.length; i++) {
      const [earlier, earlierDate] = slots[i - 1]!;
      const [later, laterDate] = slots[i]!;
      if (laterDate < earlierDate) failures.push({ target: later === 'submittedOn' ? earlier : later, params: { earlier, earlierDate, later, laterDate } });
    }
    return failures;
  },

  capa_action_complete: ({ content: { capa } }) =>
    capa.actions.length === 0
      ? null
      : capa.actions.flatMap((action, i) =>
          (['ownerFunction', 'dueOn'] as const).filter((field) => action[field] === null).map((field) => ({ target: `capa.actions[${i}].${field}` })),
        ),

  // Corrections fix the instance; corrective and preventive actions need their effectiveness shown.
  capa_effectiveness: ({ content: { capa } }) => {
    if (!capa.actions.some((a) => a.type !== 'correction')) return null;
    const e = capa.effectiveness;
    const planned = e.criterion !== null && e.method !== null && e.plannedOn !== null;
    return planned || e.notNeededJustification !== null ? [] : [{ target: 'capa.effectiveness' }];
  },

  human_root_cause: ({ content: { investigation: inv } }) => {
    if (inv.rootCauseCategory !== 'human') return null;
    const failures: Failure[] = [];
    if (inv.method === null || inv.method === 'none') failures.push({ target: 'investigation.method' });
    if (inv.rootCauseStatement === null) failures.push({ target: 'investigation.rootCauseStatement' });
    return failures;
  },

  minor_with_impact: ({ content: c }) => {
    if (c.classification.proposed !== 'minor') return null;
    const failures: Failure[] = [];
    if (c.impact.patient.answer === 'yes') failures.push({ target: 'impact.patient' });
    if (c.product.affected === 'yes') {
      for (const [i, batch] of c.product.batches.entries()) if (batch.status === 'distributed') failures.push({ target: `product.batches[${i}]` });
    }
    return failures;
  },

  investigation_present: ({ content: c, documents }) => {
    const proposed = c.classification.proposed;
    if (proposed !== 'major' && proposed !== 'critical') return null;
    const investigated = c.investigation.rootCauseStatement !== null || documents.some((d) => d.role === 'investigation_report');
    return investigated ? [] : [{ target: 'investigation', params: { classification: proposed } }];
  },

  // From detection to the investigation's closure or, while it is open, to the submission.
  investigation_duration: ({ content: c }, submittedOn) => {
    const from = c.event.detectedOn;
    if (from === null) return null;
    const to = c.investigation.closedOn ?? submittedOn;
    const days = daysBetween(from, to);
    const maxDays = RULESET_PARAMETERS.investigationMaxDays;
    return days > maxDays ? [{ target: 'investigation', params: { from, to, days, maxDays } }] : [];
  },

  latest_versions: ({ documents }) =>
    documents.length === 0
      ? null
      : documents
          .flatMap((d) => (d.latestVersionId !== null && d.latestVersionId !== d.versionId ? [{ target: docTarget(d), params: { role: d.role, latestVersionId: d.latestVersionId } }] : [])),
};

function resultOf(ruleId: RuleId, outcome: RuleOutcome, failure: Failure = { target: null }): RuleResult {
  return { ruleId, outcome, ...RULES[ruleId], target: failure.target, messageKey: `cases.rules.${ruleId}.${outcome}`, params: failure.params ?? {} };
}

/**
 * Every rule, in RULE_IDS order, on one submission: a rule that passes or does not apply gives one
 * result; one that fails gives one per thing it found. Linked versions are taken in version id
 * order, so the run and its input hash do not depend on the order the caller listed them.
 */
export function runRules(input: RuleInput): RuleRun {
  const documents = [...input.documents].sort((a, b) => (a.versionId < b.versionId ? -1 : a.versionId > b.versionId ? 1 : 0));
  const sorted: RuleInput = { ...input, documents };
  const submittedOn = submissionDay(input.submittedAt);
  const results = RULE_IDS.flatMap((ruleId) => {
    const failures = CHECKS[ruleId](sorted, submittedOn);
    if (failures === null) return [resultOf(ruleId, 'not_applicable')];
    return failures.length === 0 ? [resultOf(ruleId, 'passed')] : failures.map((f) => resultOf(ruleId, 'failed', f));
  });
  const inputSha256 = sha256Hex(canonicalJson({ content: input.content, documents: documents.map((d) => ({ ...d })), submittedAt: input.submittedAt.toISOString() }));
  return {
    rulesetVersion: RULESET.version,
    rulesetSha256: RULESET.sha256,
    inputSha256,
    results,
    passed: !results.some((r) => r.blocking && r.outcome === 'failed'),
  };
}