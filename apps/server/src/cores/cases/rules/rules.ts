import { hasVisibleText } from '@mezq/contracts/auth';
import {
  CASE_CONTENT_SCHEMA_VERSION,
  RULE_IDS,
  RULE_META,
  type CaseContentV1,
  type CaseDocumentRole,
  type RuleId,
  type RuleOutcome,
  type RuleResult,
} from '@mezq/contracts/cases';
import type { VersionState } from '@mezq/contracts/documents';
import { canonicalJson, sha256Hex } from '../../../kernel/hash.ts';

/**
 * The readiness rules of a case (CAS-D6): pure functions of a revision's content, its linked
 * versions and the moment it is submitted, never the system clock. Change what any rule decides and
 * RULESET_VERSION changes with it: a rule run records the version and the ruleset's hash, and E4 and
 * the exported report name them.
 */
export const RULESET_VERSION = '1.1.0';

/** The ruleset's parameters; the investigation limit is the owner's (2026-12-18), until the pilot confirms its own. */
export const RULESET_PARAMETERS = {
  investigationMaxDays: 30,
  /** The day an open investigation counts to (CAS-D7): the submission's day where EU texts apply. */
  investigationDayTimeZone: 'Europe/Brussels',
  /** The day date_order compares with (CAS-D7): the latest calendar day on Earth, so no true date blocks. */
  dateOrderUtcOffsetHours: 14,
  /** The dates date_range takes (CAS-D6): from this day to this many years after the submission's. Outside them a year was mistyped (0026 for 2026). */
  earliestDate: '2000-01-01',
  latestYearsAhead: 10,
} as const;

const canonicalRuleset = canonicalJson({
  version: RULESET_VERSION,
  contentSchemaVersion: CASE_CONTENT_SCHEMA_VERSION,
  parameters: RULESET_PARAMETERS,
  rules: RULE_IDS.map((id) => ({ id, ...RULE_META[id] })),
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
/** The dates given, as `[path, date]`, without the blank ones. */
const knownDates = (dates: [string, string | null][]) => dates.flatMap(([field, date]): [string, string][] => (date === null ? [] : [[field, date]]));
const docTarget = (d: LinkedVersion) => `document:${d.versionId}`;
/** Each row's fields, as `[path, value]`: `capa.actions[1].dueOn`. */
const rowFields = <Row, K extends keyof Row & string>(list: string, rows: readonly Row[], fields: readonly K[]): [string, unknown][] =>
  rows.flatMap((row, i) => fields.map((field): [string, unknown] => [`${list}[${i}].${field}`, row[field]]));

/**
 * The submission's calendar day that date_order compares with (CAS-D7): the latest day anywhere on
 * Earth at that instant (UTC+14). A date the user wrote as today, wherever they are, is never after
 * it, so the blocking rule refuses no true date; the price is at most a day of tolerance for a wrong
 * one. Only date_order and the coherence check of investigation_duration use it.
 */
const submissionDay = (at: Date) => new Date(at.getTime() + RULESET_PARAMETERS.dateOrderUtcOffsetHours * 3_600_000).toISOString().slice(0, 10);

/** The submission's calendar day in Brussels (CET/CEST), where an open investigation's duration ends (CAS-D7). */
const BRUSSELS_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: RULESET_PARAMETERS.investigationDayTimeZone, year: 'numeric', month: '2-digit', day: '2-digit' });

/** The same day `years` later (29 February becomes 28), as text. */
const yearsAfter = (day: string, years: number) => {
  const at = `${String(Number(day.slice(0, 4)) + years).padStart(4, '0')}${day.slice(4)}`;
  return at.endsWith('-02-29') && new Date(`${at}T00:00:00Z`).getUTCMonth() !== 1 ? `${at.slice(0, 8)}28` : at;
};

/** The content as the rules read it: a text with nothing to see (hasVisibleText) is a field left blank. */
const visible = <T>(value: T): T => {
  if (typeof value === 'string') return (hasVisibleText(value) ? value : null) as T;
  if (Array.isArray(value)) return value.map(visible) as T;
  return value !== null && typeof value === 'object' ? (Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visible(v)])) as T) : value;
};

const CHECKS: Record<RuleId, Check> = {
  // The case's minimum, then every row a draft left half filled.
  required_fields: ({ content: c }) =>
    (
      [
        ['header.title', c.header.title],
        ['event.description', c.event.description],
        ['event.occurredOn', c.event.occurredOn],
        ['event.detectedOn', c.event.detectedOn],
        ['event.recordedOn', c.event.recordedOn],
        ['classification.proposed', c.classification.proposed],
        // A justified «no procede» stands in for the immediate actions.
        ...(c.event.immediateActionsNotApplicable === null ? [['event.immediateActions', c.event.immediateActions] as [string, unknown]] : []),
        ...rowFields('event.immediateActions', c.event.immediateActions, ['description', 'takenOn']),
        ...rowFields('product.batches', c.product.batches, ['lot', 'status']),
      ] as [string, unknown][]
    )
      .filter(([, value]) => isBlank(value))
      .map(([target]) => ({ target })),

  deviation_report: ({ documents }) => (documents.some((d) => d.role === 'deviation_report') ? [] : [{ target: null }]),

  documents_ready: ({ documents }) =>
    documents.length === 0 ? null : documents.filter((d) => !READY_STATES.includes(d.state)).map((d) => ({ target: docTarget(d), params: { role: d.role, state: d.state } })),

  // Occurrence, detection, record and submission, in that order: each known date against the
  // previous known one, so a missing date does not hide a disorder around it. Immediate actions, the
  // investigation's closure and the completion of CAPA actions answer a detected event: never before
  // the detection (the occurrence when the detection is unknown), never after the submission.
  date_order: ({ content: c }, submittedOn) => {
    const event = c.event;
    const chain = knownDates([
      ['event.occurredOn', event.occurredOn],
      ['event.detectedOn', event.detectedOn],
      ['event.recordedOn', event.recordedOn],
    ]);
    const responses = knownDates([
      ...event.immediateActions.map((action, i): [string, string | null] => [`event.immediateActions[${i}].takenOn`, action.takenOn]),
      ['investigation.closedOn', c.investigation.closedOn],
      ...c.capa.actions.map((action, i): [string, string | null] => [`capa.actions[${i}].completedOn`, action.completedOn]),
    ]);
    if (chain.length === 0 && responses.length === 0) return null;
    const failures: Failure[] = [];
    const slots: [string, string][] = [...chain, ['submittedOn', submittedOn]];
    for (let i = 1; i < slots.length; i++) {
      const [earlier, earlierDate] = slots[i - 1]!;
      const [later, laterDate] = slots[i]!;
      if (laterDate < earlierDate) failures.push({ target: later === 'submittedOn' ? earlier : later, params: { earlier, earlierDate, later, laterDate } });
    }
    const anchor = chain.find(([field]) => field === 'event.detectedOn') ?? chain.find(([field]) => field === 'event.occurredOn');
    for (const [field, date] of responses) {
      if (anchor && date < anchor[1]) failures.push({ target: field, params: { earlier: anchor[0], earlierDate: anchor[1], later: field, laterDate: date } });
      else if (date > submittedOn) failures.push({ target: field, params: { earlier: field, earlierDate: date, later: 'submittedOn', laterDate: submittedOn } });
    }
    return failures;
  },

  // Every date of the case within a plausible range: a native date field stores «26» as the year 0026,
  // and date_order says nothing of the first date of the chain nor of the ones that look forward.
  date_range: ({ content: c }, submittedOn) => {
    const dates = knownDates([
      ['event.occurredOn', c.event.occurredOn],
      ['event.detectedOn', c.event.detectedOn],
      ['event.recordedOn', c.event.recordedOn],
      ...c.event.immediateActions.map((action, i): [string, string | null] => [`event.immediateActions[${i}].takenOn`, action.takenOn]),
      ['investigation.closedOn', c.investigation.closedOn],
      ...c.capa.actions.flatMap((action, i): [string, string | null][] => [[`capa.actions[${i}].dueOn`, action.dueOn], [`capa.actions[${i}].completedOn`, action.completedOn]]),
      ['capa.effectiveness.plannedOn', c.capa.effectiveness.plannedOn],
    ]);
    if (dates.length === 0) return null;
    const min = RULESET_PARAMETERS.earliestDate;
    const max = yearsAfter(submittedOn, RULESET_PARAMETERS.latestYearsAhead);
    return dates.filter(([, date]) => date < min || date > max).map(([target, date]) => ({ target, params: { date, min, max } }));
  },

  capa_action_complete: ({ content: { capa } }) =>
    capa.actions.length === 0
      ? null
      : capa.actions.flatMap((action, i) =>
          // A completed action shows when it was done; an open one, when it is due.
          (['type', 'description', 'ownerFunction', action.status === 'completed' ? 'completedOn' : 'dueOn', 'status'] as const)
            .filter((field) => action[field] === null)
            .map((field) => ({ target: `capa.actions[${i}].${field}` })),
        ),

  // Corrections fix the instance; corrective and preventive actions need their effectiveness shown.
  capa_effectiveness: ({ content: { capa } }) => {
    if (!capa.actions.some((a) => a.type === 'corrective' || a.type === 'preventive')) return null;
    const e = capa.effectiveness;
    const planned = e.criterion !== null && e.method !== null && e.plannedOn !== null;
    return planned || e.notNeededJustification !== null ? [] : [{ target: 'capa.effectiveness' }];
  },

  // A major or critical deviation needs its CAPA, as corrective or preventive actions or as a linked
  // plan: corrections alone fix the instance and do not prevent recurrence.
  capa_present: ({ content: c, documents }) => {
    const proposed = c.classification.proposed;
    if (proposed !== 'major' && proposed !== 'critical') return null;
    const preventsRecurrence = c.capa.actions.some((a) => a.type === 'corrective' || a.type === 'preventive');
    const answered = preventsRecurrence || c.capa.notApplicable !== null || documents.some((d) => d.role === 'capa_plan');
    return answered ? [] : [{ target: 'capa.actions', params: { classification: proposed } }];
  },

  human_root_cause: ({ content: { investigation: inv } }) => {
    if (inv.rootCauseCategory !== 'human') return null;
    const failures: Failure[] = [];
    if (inv.method === null || inv.method === 'none') failures.push({ target: 'investigation.method' });
    if (inv.rootCauseStatement === null) failures.push({ target: 'investigation.rootCauseStatement' });
    // EU GMP chapter 1, 1.4(xiv): human error is a root cause only once systemic causes are ruled out.
    if (inv.systemicCausesExcluded === null) failures.push({ target: 'investigation.systemicCausesExcluded' });
    return failures;
  },

  classification_justified: ({ content: { classification } }) =>
    classification.proposed === null ? null : classification.justification === null ? [{ target: 'classification.justification' }] : [],

  minor_with_impact: ({ content: c }) => {
    if (c.classification.proposed !== 'minor') return null;
    const failures: Failure[] = [];
    for (const area of ['quality', 'patient', 'marketingAuthorization'] as const) if (c.impact[area].answer === 'yes') failures.push({ target: `impact.${area}` });
    if (c.product.affected === 'yes') {
      for (const [i, batch] of c.product.batches.entries()) if (batch.status === 'distributed') failures.push({ target: `product.batches[${i}]` });
    }
    return failures;
  },

  // A product that is, may be or is not yet known to be affected, with batches already released or on
  // the market: assess a market action (EU GMP chapter 8). Only a product declared not affected is spared.
  market_action: ({ content: { product } }) => {
    if (product.affected === 'no') return null;
    if (product.marketActionAssessment !== null) return [];
    return product.batches.flatMap((batch, i) =>
      batch.status === 'released' || batch.status === 'distributed' ? [{ target: `product.batches[${i}]`, params: { status: batch.status } }] : [],
    );
  },

  investigation_present: ({ content: c, documents }) => {
    const proposed = c.classification.proposed;
    if (proposed !== 'major' && proposed !== 'critical') return null;
    const investigated = c.investigation.rootCauseStatement !== null || documents.some((d) => d.role === 'investigation_report');
    return investigated ? [] : [{ target: 'investigation', params: { classification: proposed } }];
  },

  // From detection to the investigation's closure or, while it is open, to the submission. Dates
  // date_order refuses (a closure before detection, anything after the submission) give no duration.
  investigation_duration: ({ content: c, submittedAt }, submittedOn) => {
    const from = c.event.detectedOn;
    const to = c.investigation.closedOn ?? BRUSSELS_DAY.format(submittedAt);
    if (from === null || to < from || from > submittedOn || to > submittedOn) return null;
    const days = daysBetween(from, to);
    const maxDays = RULESET_PARAMETERS.investigationMaxDays;
    return days > maxDays ? [{ target: 'investigation', params: { from, to, days, maxDays } }] : [];
  },

  // Only readable versions: one still being read (or refused) is documents_ready's, which blocks.
  latest_versions: ({ documents }) => {
    const readable = documents.filter((d) => READY_STATES.includes(d.state));
    return readable.length === 0
      ? null
      : readable
          .flatMap((d) => (d.latestVersionId !== null && d.latestVersionId !== d.versionId ? [{ target: docTarget(d), params: { role: d.role, latestVersionId: d.latestVersionId } }] : []));
  },
};

function resultOf(ruleId: RuleId, outcome: RuleOutcome, failure: Failure = { target: null }): RuleResult {
  return { ruleId, outcome, ...RULE_META[ruleId], target: failure.target, messageKey: `cases.rules.${ruleId}.${outcome}`, params: failure.params ?? {} };
}

/**
 * Every rule, in RULE_IDS order, on one submission: a rule that passes or does not apply gives one
 * result; one that fails gives one per thing it found. Linked versions are taken in version id
 * order, so the run and its input hash do not depend on the order the caller listed them. The hash is
 * of the content as given.
 */
export function runRules(input: RuleInput): RuleRun {
  const documents = [...input.documents].sort((a, b) => (a.versionId < b.versionId ? -1 : a.versionId > b.versionId ? 1 : 0));
  const sorted: RuleInput = { ...input, documents, content: visible(input.content) };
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