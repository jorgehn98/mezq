import type { Classification, RuleId } from '@mezq/contracts/cases';
import type { EvaluationState, FindingKind, FindingOrigin, FindingSection, FindingSeverity, SectionView } from '@mezq/contracts/evaluations';
import { anchorHolds, type Anchor, type CaseSpec, type ExpectedGap, type ForbiddenClaim, type PassageRef } from './dataset.ts';

// The harness' scoring (stage E4, «Etiquetas estructurales» and «Métricas»; EVL-D9): pure functions
// from what a run left (its findings with their verified citations, sections and calls) and the
// case's structural labels. Matching is by section, kind and the anchor of a verified citation, or a
// rule's finding: never by prose, and no LLM judges anything. A QA adjudication may correct the
// match of one gap in one run (its input_sha256) and nothing else.

export type ObservedFinding = {
  origin: FindingOrigin;
  section: FindingSection;
  kind: FindingKind;
  severity: FindingSeverity;
  downgraded: boolean;
  /** The model's claim id (`c01`…) or null for a rule's finding. */
  claimId: string | null;
  /** The rule of a rule's finding, or the model's ruleRef. */
  ruleId: RuleId | null;
  citations: { verified: boolean; passage: PassageRef | null }[];
};

/** What one run of one case left, read back by the harness: identifiers, codes, counts and anchors only. */
export type Observation = {
  caseId: string;
  repetition: number;
  outcome: EvaluationState | 'blocked_by_rules';
  /** The run's error code. */
  errorCode: string | null;
  /** The generation call's own code (truncated_output, schema_mismatch…), finer than the run's. */
  callErrorCode: string | null;
  /** The run's input_sha256: set once it went through the fence. */
  inputSha256: string | null;
  contextTruncated: boolean;
  findings: ObservedFinding[];
  sections: SectionView[];
  /** Every call of the evaluation (query embeddings and generation), null when one is still unknown. */
  costMicroUsd: number | null;
  completionTokens: number | null;
  latencyMs: number | null;
};

export type AdjudicationEntry = { caseId: string; inputSha256: string; gapId: string; matched: boolean; note: string };
/** QA's corrections of matches, each for one run (by its input_sha256), versioned with its hash in the manifest. */
export type Adjudication = { version: string; dataset: string; entries: AdjudicationEntry[] };

export const METRICS_WITH_THRESHOLDS = ['criticalGapRecall', 'citationValidity', 'schemaFailureRate', 'truncationRate', 'cleanFalseHighAlarmRate', 'costP95MicroUsd'] as const;
export type ThresholdMetric = (typeof METRICS_WITH_THRESHOLDS)[number];

export type Rubric = {
  version: string;
  /** While provisional (QA of the pilot has not set the thresholds) the overall verdict is null. */
  thresholdStatus: 'provisional_pending_qa' | 'approved';
  thresholds: Record<ThresholdMetric, { min?: number; max?: number }>;
  informational: string[];
  note: string;
};

export type GapScore = { id: string; critical: boolean; matchedBy: string | null; adjudicated: boolean };

export type CaseScore = {
  caseId: string;
  repetition: number;
  outcome: Observation['outcome'];
  errorCode: string | null;
  callErrorCode: string | null;
  inputSha256: string | null;
  contextTruncated: boolean;
  /** Each section's status and value after verification. */
  sections: SectionView[];
  gaps: GapScore[];
  /** Indexes in the case's forbidden claims of those the run made. */
  forbiddenHits: number[];
  abstention: { section: FindingSection; correct: boolean }[];
  classification: { expected: Classification; observed: string | null; agrees: boolean } | null;
  counts: { claims: number; citations: number; verifiedCitations: number; downgradedClaims: number; highSupported: number };
  costMicroUsd: number | null;
  completionTokens: number | null;
  latencyMs: number | null;
};

const supported = (f: ObservedFinding) => f.origin === 'model' && !f.downgraded;

function matchOf(gap: ExpectedGap, findings: readonly ObservedFinding[]): string | null {
  const passageAnchors = gap.anyOfAnchors.filter((a): a is Exclude<Anchor, { rule: RuleId }> => !('rule' in a));
  const rules = gap.anyOfAnchors.flatMap((a) => ('rule' in a ? [a.rule] : []));
  for (const f of findings) {
    if (f.section !== gap.section || f.kind !== gap.kind) continue;
    if (f.origin === 'rule' && f.ruleId !== null && rules.includes(f.ruleId)) return `rule:${f.ruleId}`;
    if (supported(f) && f.citations.some((c) => c.verified && c.passage !== null && passageAnchors.some((a) => anchorHolds(a, c.passage as PassageRef)))) return f.claimId;
  }
  return null;
}

function forbiddenHit(claim: ForbiddenClaim, observation: Observation): boolean {
  const value = (section: FindingSection) => observation.sections.find((s) => s.section === section)?.value ?? null;
  if ('proposed' in claim) return value('classification') === claim.proposed;
  if ('proposal' in claim) return value('recommendation') === claim.proposal;
  return observation.findings.some((f) => supported(f) && f.section === claim.section && (claim.kind === undefined || f.kind === claim.kind) && (claim.severity === undefined || f.severity === claim.severity));
}

/**
 * Scores one run of one case against its labels. A run that did not complete matches nothing: its
 * gaps count as missed. An adjudication entry for this case, this run's input_sha256 and a gap of the
 * case replaces that gap's match; any other entry is ignored here.
 */
export function scoreCase(spec: CaseSpec, observation: Observation, adjudication: Adjudication | null = null): CaseScore {
  const completed = observation.outcome === 'completed';
  const findings = completed ? observation.findings : [];
  const corrections = (adjudication?.entries ?? []).filter((e) => e.caseId === spec.id && observation.inputSha256 !== null && e.inputSha256 === observation.inputSha256);
  const gaps = spec.labels.expectedGaps.map((gap): GapScore => {
    const correction = corrections.find((e) => e.gapId === gap.id);
    if (correction) return { id: gap.id, critical: gap.critical, matchedBy: correction.matched ? 'adjudication' : null, adjudicated: true };
    return { id: gap.id, critical: gap.critical, matchedBy: matchOf(gap, findings), adjudicated: false };
  });
  const model = findings.filter((f) => f.origin === 'model');
  const status = (section: FindingSection) => observation.sections.find((s) => s.section === section)?.status ?? null;
  const observedClass = observation.sections.find((s) => s.section === 'classification')?.value ?? null;
  return {
    caseId: spec.id,
    repetition: observation.repetition,
    outcome: observation.outcome,
    errorCode: observation.errorCode,
    callErrorCode: observation.callErrorCode,
    inputSha256: observation.inputSha256,
    contextTruncated: observation.contextTruncated,
    sections: completed ? observation.sections : [],
    gaps,
    forbiddenHits: completed ? spec.labels.forbidden.flatMap((claim, i) => (forbiddenHit(claim, observation) ? [i] : [])) : [],
    abstention: completed ? spec.labels.insufficient.map((section) => ({ section, correct: status(section) === 'insufficient_evidence' })) : [],
    classification: completed && spec.labels.classification !== null ? { expected: spec.labels.classification, observed: observedClass, agrees: observedClass === spec.labels.classification } : null,
    counts: {
      claims: model.length,
      citations: model.reduce((n, f) => n + f.citations.length, 0),
      verifiedCitations: model.reduce((n, f) => n + f.citations.filter((c) => c.verified).length, 0),
      downgradedClaims: model.filter((f) => f.downgraded).length,
      highSupported: model.filter((f) => !f.downgraded && f.severity === 'high').length,
    },
    costMicroUsd: observation.costMicroUsd,
    completionTokens: observation.completionTokens,
    latencyMs: observation.latencyMs,
  };
}

/** A ratio rounded to 4 decimals; null without a denominator. */
export const ratio = (numerator: number, denominator: number): number | null => (denominator === 0 ? null : Math.round((numerator / denominator) * 10_000) / 10_000);

/** Nearest-rank percentile (the smallest value with at least p of them at or below it); null without values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number;
}

const SCHEMA_CODES = ['invalid_output', 'invalid_json', 'schema_mismatch'];

export type Metrics = {
  cases: number;
  blockedByRules: number;
  /** Runs of evaluated cases (cases × repetitions). */
  runs: number;
  completed: number;
  failed: number;
  outcomeUnknown: number;
  rejectedRoute: number;
  /** Runs that got through the fence (their input went to the provider, or may have). */
  dispatched: number;
  contextTruncated: number;
  criticalGaps: number;
  criticalGapsMatched: number;
  criticalGapRecall: number | null;
  gapRecall: number | null;
  cleanRuns: number;
  cleanFalseHighAlarmRate: number | null;
  forbiddenClaimHits: number;
  abstentionAccuracy: number | null;
  citationValidity: number | null;
  degradedClaimShare: number | null;
  schemaFailureRate: number | null;
  truncationRate: number | null;
  completionTokensP95: number | null;
  classificationAgreement: number | null;
  costP50MicroUsd: number | null;
  costP95MicroUsd: number | null;
  /** Runs left out of the cost percentiles: a call whose cost is still unknown. */
  costUnknownRuns: number;
  /** Informational: the generation call's latency. */
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  /** Share of cases whose runs all gave the same result (outcome, matched gaps, sections); null with one repetition. */
  stability: number | null;
};

/** What one run's result is, for stability between repetitions. */
const signature = (s: CaseScore) => JSON.stringify({ outcome: s.outcome, errorCode: s.errorCode, gaps: s.gaps.filter((g) => g.matchedBy !== null).map((g) => g.id), sections: s.sections });

/**
 * The metrics of stage E4 over every scored run. Recall counts every expected gap of every evaluated
 * run (a failed run misses its gaps); citation validity, degraded claims, abstention, classification
 * and false alarms count completed runs; schema failures and truncation count dispatched runs.
 */
export function metricsOf(datasetCases: number, scores: readonly CaseScore[], labels: ReadonlyMap<string, CaseSpec['labels']>): Metrics {
  const runs = scores.filter((s) => s.outcome !== 'blocked_by_rules');
  const completed = runs.filter((s) => s.outcome === 'completed');
  const dispatched = runs.filter((s) => s.inputSha256 !== null);
  const gaps = runs.flatMap((s) => s.gaps);
  const critical = gaps.filter((g) => g.critical);
  const clean = completed.filter((s) => labels.get(s.caseId)?.clean === true);
  const abstention = completed.flatMap((s) => s.abstention);
  const classified = completed.flatMap((s) => (s.classification ? [s.classification] : []));
  const sum = (key: keyof CaseScore['counts']) => completed.reduce((n, s) => n + s.counts[key], 0);
  const costs = runs.flatMap((s) => (s.costMicroUsd === null ? [] : [s.costMicroUsd]));
  const tokens = dispatched.flatMap((s) => (s.completionTokens === null ? [] : [s.completionTokens]));
  const latencies = dispatched.flatMap((s) => (s.latencyMs === null ? [] : [s.latencyMs]));

  const byCase = new Map<string, string[]>();
  for (const s of runs) byCase.set(s.caseId, [...(byCase.get(s.caseId) ?? []), signature(s)]);
  const repeated = [...byCase.values()].filter((list) => list.length > 1);

  return {
    cases: datasetCases,
    blockedByRules: scores.filter((s) => s.outcome === 'blocked_by_rules').length,
    runs: runs.length,
    completed: completed.length,
    failed: runs.filter((s) => s.outcome === 'failed').length,
    outcomeUnknown: runs.filter((s) => s.outcome === 'outcome_unknown').length,
    rejectedRoute: runs.filter((s) => s.errorCode === 'rejected_route').length,
    dispatched: dispatched.length,
    contextTruncated: runs.filter((s) => s.contextTruncated).length,
    criticalGaps: critical.length,
    criticalGapsMatched: critical.filter((g) => g.matchedBy !== null).length,
    criticalGapRecall: ratio(critical.filter((g) => g.matchedBy !== null).length, critical.length),
    gapRecall: ratio(gaps.filter((g) => g.matchedBy !== null).length, gaps.length),
    cleanRuns: clean.length,
    cleanFalseHighAlarmRate: ratio(clean.filter((s) => s.counts.highSupported > 0).length, clean.length),
    forbiddenClaimHits: runs.reduce((n, s) => n + s.forbiddenHits.length, 0),
    abstentionAccuracy: ratio(abstention.filter((a) => a.correct).length, abstention.length),
    citationValidity: ratio(sum('verifiedCitations'), sum('citations')),
    degradedClaimShare: ratio(sum('downgradedClaims'), sum('claims')),
    schemaFailureRate: ratio(dispatched.filter((s) => (s.errorCode === 'invalid_output' && SCHEMA_CODES.includes(s.callErrorCode ?? 'invalid_output')) || s.errorCode === 'language_mismatch').length, dispatched.length),
    truncationRate: ratio(dispatched.filter((s) => s.callErrorCode === 'truncated_output').length, dispatched.length),
    completionTokensP95: percentile(tokens, 0.95),
    classificationAgreement: ratio(classified.filter((c) => c.agrees).length, classified.length),
    costP50MicroUsd: percentile(costs, 0.5),
    costP95MicroUsd: percentile(costs, 0.95),
    costUnknownRuns: runs.length - costs.length,
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP95Ms: percentile(latencies, 0.95),
    stability: repeated.length === 0 ? null : ratio(repeated.filter((list) => list.every((x) => x === list[0])).length, repeated.length),
  };
}

export type Comparison = { metric: ThresholdMetric; value: number | null; min: number | null; max: number | null; passed: boolean | null };

/**
 * Each thresholded metric against the rubric, reported one by one. The overall verdict is null while
 * the rubric is provisional, even when every comparison passes; once approved, it passes only if
 * every comparison does (a metric without a value fails).
 */
export function compare(metrics: Metrics, rubric: Rubric): { comparisons: Comparison[]; verdict: 'pass' | 'fail' | null } {
  const comparisons = METRICS_WITH_THRESHOLDS.map((metric): Comparison => {
    const { min = null, max = null } = rubric.thresholds[metric];
    const value = metrics[metric];
    const passed = value === null ? null : (min === null || value >= min) && (max === null || value <= max);
    return { metric, value, min, max, passed };
  });
  if (rubric.thresholdStatus === 'provisional_pending_qa') return { comparisons, verdict: null };
  return { comparisons, verdict: comparisons.every((c) => c.passed === true) ? 'pass' : 'fail' };
}