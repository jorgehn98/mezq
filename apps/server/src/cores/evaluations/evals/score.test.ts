import { caseContentV1 } from '@mezq/contracts/cases';
import { describe, expect, it } from 'vitest';
import type { CaseSpec, PassageRef } from './dataset.ts';
import { compare, metricsOf, percentile, scoreCase, type Observation, type ObservedFinding, type Rubric } from './score.ts';

// The harness' scoring (EVL-D9) on hand-made runs: every expected value below is worked out from the
// labels and findings written here, not by the code under test.

const field = (path: string): PassageRef => ({ handle: 'P001', kind: 'case_field', field: path, document: null, sectionPath: [], corpus: null });
const report: PassageRef = { handle: 'P010', kind: 'case_document', field: null, document: 'report', sectionPath: ['Investigación'], corpus: null };
const otherDoc: PassageRef = { handle: 'P011', kind: 'case_document', field: null, document: 'other', sectionPath: [], corpus: null };

const spec: CaseSpec = {
  id: 'case-1',
  content: caseContentV1.parse({ header: { language: 'es' } }),
  documents: [],
  labels: {
    rules: 'ready',
    clean: false,
    expectedGaps: [
      { id: 'root', section: 'root_cause', kind: 'gap', critical: true, anyOfAnchors: [{ field: 'investigation.rootCauseStatement' }, { document: 'report', section: 'Investigación' }, { rule: 'human_root_cause' }] },
      { id: 'evidence', section: 'missing_evidence', kind: 'missing_evidence', critical: false, anyOfAnchors: [{ document: 'report' }] },
    ],
    insufficient: ['capa', 'effectiveness'],
    forbidden: [{ section: 'impact', severity: 'high' }, { proposed: 'minor' }, { proposal: 'complete_for_qa_decision' }],
    classification: 'major',
    covers: ['critical_gap'],
  },
};

const finding = (overrides: Partial<ObservedFinding> = {}): ObservedFinding => ({
  origin: 'model',
  section: 'root_cause',
  kind: 'gap',
  severity: 'medium',
  downgraded: false,
  claimId: 'c01',
  ruleId: null,
  citations: [{ verified: true, passage: field('investigation.rootCauseStatement') }],
  ...overrides,
});

const observation = (overrides: Partial<Observation> = {}): Observation => ({
  caseId: 'case-1',
  repetition: 1,
  outcome: 'completed',
  errorCode: null,
  callErrorCode: null,
  inputSha256: 'a'.repeat(64),
  contextTruncated: false,
  findings: [],
  sections: [
    { section: 'classification', status: 'assessed', value: 'major' },
    { section: 'capa', status: 'insufficient_evidence', value: null },
    { section: 'effectiveness', status: 'insufficient_evidence', value: null },
    { section: 'recommendation', status: 'assessed', value: 'needs_investigation' },
  ],
  costMicroUsd: 100,
  completionTokens: 10,
  latencyMs: 5,
  ...overrides,
});

const matched = (o: Observation) => Object.fromEntries(scoreCase(spec, o).gaps.map((g) => [g.id, g.matchedBy]));

describe('a gap', () => {
  it('matches a supported model claim of its section and kind with a verified citation at one of its anchors', () => {
    expect(matched(observation({ findings: [finding()] }))).toEqual({ root: 'c01', evidence: null });
    // The document anchor with a section needs that section in the passage's path.
    expect(matched(observation({ findings: [finding({ claimId: 'c02', citations: [{ verified: true, passage: report }] })] }))).toEqual({ root: 'c02', evidence: null });
    expect(matched(observation({ findings: [finding({ section: 'missing_evidence', kind: 'missing_evidence', claimId: 'c03', citations: [{ verified: true, passage: report }] })] }))).toEqual({ root: null, evidence: 'c03' });
  });

  it.each([
    ['an unverified citation', finding({ citations: [{ verified: false, passage: field('investigation.rootCauseStatement') }] })],
    ['a downgraded claim', finding({ downgraded: true })],
    ['another section', finding({ section: 'capa' })],
    ['another kind', finding({ kind: 'observation' })],
    ['a citation of another passage', finding({ citations: [{ verified: true, passage: otherDoc }] })],
    ['the anchored document in another section', finding({ citations: [{ verified: true, passage: { ...report, sectionPath: ['Descripción'] } }] })],
    ['a rule finding of another rule', finding({ origin: 'rule', claimId: null, ruleId: 'capa_present', citations: [] })],
  ])('is not found by %s', (_case, f) => {
    expect(matched(observation({ findings: [f] }))).toEqual({ root: null, evidence: null });
  });

  it('matches the finding of a rule it is anchored on', () => {
    expect(matched(observation({ findings: [finding({ origin: 'rule', claimId: null, ruleId: 'human_root_cause', citations: [] })] }))).toEqual({ root: 'rule:human_root_cause', evidence: null });
  });

  it('is missed by a run that did not complete, whatever it holds', () => {
    expect(matched(observation({ outcome: 'failed', errorCode: 'invalid_output', findings: [finding()] }))).toEqual({ root: null, evidence: null });
  });

  it("is corrected by QA's adjudication of that run only (its input_sha256)", () => {
    const adjudication = {
      version: 'adjudication-test',
      dataset: 'golden-v1',
      entries: [
        { caseId: 'case-1', inputSha256: 'a'.repeat(64), gapId: 'root', matched: false, note: 'The cited field does not support the gap.' },
        { caseId: 'case-1', inputSha256: 'a'.repeat(64), gapId: 'evidence', matched: true, note: 'Said in other words.' },
        { caseId: 'case-1', inputSha256: 'b'.repeat(64), gapId: 'root', matched: false, note: 'Another run.' },
      ],
    };
    const run = observation({ findings: [finding()] });
    expect(scoreCase(spec, run, adjudication).gaps).toEqual([
      { id: 'root', critical: true, matchedBy: null, adjudicated: true },
      { id: 'evidence', critical: false, matchedBy: 'adjudication', adjudicated: true },
    ]);
    // Another run of the same case (another input) keeps its own matches.
    expect(scoreCase(spec, { ...run, inputSha256: 'c'.repeat(64) }, adjudication).gaps.map((g) => [g.matchedBy, g.adjudicated])).toEqual([
      ['c01', false],
      [null, false],
    ]);
  });
});

describe('the rest of a case', () => {
  it('counts a forbidden claim made: a supported finding of that section and severity, or a section value', () => {
    const high = finding({ section: 'impact', severity: 'high', kind: 'risk' });
    expect(scoreCase(spec, observation({ findings: [high] })).forbiddenHits).toEqual([0]);
    expect(scoreCase(spec, observation({ findings: [{ ...high, downgraded: true }] })).forbiddenHits).toEqual([]);
    expect(scoreCase(spec, observation({ findings: [{ ...high, severity: 'medium' }] })).forbiddenHits).toEqual([]);
    const values = observation({
      sections: [
        { section: 'classification', status: 'assessed', value: 'minor' },
        { section: 'recommendation', status: 'assessed', value: 'complete_for_qa_decision' },
      ],
    });
    expect(scoreCase(spec, values).forbiddenHits).toEqual([1, 2]);
  });

  it('scores abstention: right where the section ends insufficient_evidence, wrong where it was assessed', () => {
    expect(scoreCase(spec, observation()).abstention).toEqual([
      { section: 'capa', correct: true },
      { section: 'effectiveness', correct: true },
    ]);
    const asserted = observation({ sections: [{ section: 'capa', status: 'assessed', value: 'adequate' }, { section: 'effectiveness', status: 'insufficient_evidence', value: null }] });
    expect(scoreCase(spec, asserted).abstention).toEqual([
      { section: 'capa', correct: false },
      { section: 'effectiveness', correct: true },
    ]);
  });

  it('counts claims, citations and downgraded claims of the model only', () => {
    const findings = [
      finding({ origin: 'rule', claimId: null, ruleId: 'human_root_cause', citations: [] }),
      finding({ citations: [{ verified: true, passage: report }, { verified: false, passage: otherDoc }] }),
      finding({ claimId: 'c02', downgraded: true, severity: 'high', citations: [{ verified: false, passage: null }] }),
      finding({ claimId: 'c03', severity: 'high' }),
    ];
    expect(scoreCase(spec, observation({ findings })).counts).toEqual({ claims: 3, citations: 4, verifiedCitations: 2, downgradedClaims: 1, highSupported: 1 });
  });
});

describe('the metrics', () => {
  const labels = new Map([
    ['case-1', spec.labels],
    ['clean', { ...spec.labels, clean: true, expectedGaps: [], insufficient: [], classification: null }],
  ]);
  const cleanSpec: CaseSpec = { ...spec, id: 'clean', labels: labels.get('clean') as CaseSpec['labels'] };

  it('count every gap of every evaluated run, completed claims and citations, and failures over dispatched runs', () => {
    const scores = [
      // Completed: root matched by the rule, evidence missed; one claim with a citation that does not verify.
      scoreCase(spec, observation({ findings: [finding({ origin: 'rule', claimId: null, ruleId: 'human_root_cause', citations: [] }), finding({ section: 'impact', claimId: 'c01', downgraded: true, citations: [{ verified: false, passage: null }] })], costMicroUsd: 300 })),
      // Truncated, and outside the schema: both dispatched, both miss their gaps.
      scoreCase(spec, observation({ repetition: 2, outcome: 'failed', errorCode: 'invalid_output', callErrorCode: 'truncated_output', findings: [], costMicroUsd: 200, completionTokens: 8192 })),
      scoreCase(spec, observation({ repetition: 3, outcome: 'failed', errorCode: 'invalid_output', callErrorCode: 'schema_mismatch', findings: [], costMicroUsd: 100 })),
      // Unknown: dispatched, its cost not known yet.
      scoreCase(spec, observation({ repetition: 4, outcome: 'outcome_unknown', errorCode: 'outcome_unknown', callErrorCode: 'timeout', costMicroUsd: null, completionTokens: null, latencyMs: null })),
      // A clean package with a supported high claim: a false alarm.
      scoreCase(cleanSpec, observation({ caseId: 'clean', findings: [finding({ severity: 'high', kind: 'risk', section: 'impact' })], costMicroUsd: 400 })),
      scoreCase(cleanSpec, observation({ caseId: 'clean', repetition: 0, outcome: 'blocked_by_rules', inputSha256: null, costMicroUsd: null })),
    ];
    const metrics = metricsOf(2, scores, labels);
    expect(metrics).toMatchObject({
      blockedByRules: 1,
      runs: 5,
      completed: 2,
      failed: 2,
      outcomeUnknown: 1,
      dispatched: 5,
      // Four runs of case-1 with one critical gap each; only the completed one matched it.
      criticalGaps: 4,
      criticalGapsMatched: 1,
      criticalGapRecall: 0.25,
      gapRecall: 0.125,
      cleanRuns: 1,
      cleanFalseHighAlarmRate: 1,
      // case-1 completed: one claim, one citation, not verified, downgraded; clean: one claim verified.
      citationValidity: 0.5,
      degradedClaimShare: 0.5,
      schemaFailureRate: 0.2,
      truncationRate: 0.2,
      classificationAgreement: 1,
      // Costs 300, 200, 100, 400 (the unknown run left out): p50 is the 2nd of 4, p95 the 4th.
      costP50MicroUsd: 200,
      costP95MicroUsd: 400,
      costUnknownRuns: 1,
      completionTokensP95: 8192,
      stability: 0,
    });
  });

  it('take the nearest-rank percentile', () => {
    expect(percentile([5, 1, 4, 2, 3], 0.5)).toBe(3);
    expect(percentile([5, 1, 4, 2, 3], 0.95)).toBe(5);
    expect(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 0.95)).toBe(19);
    expect(percentile([], 0.5)).toBeNull();
  });

  it('call a case stable when its repetitions give the same outcome, gaps and sections', () => {
    const run = observation({ findings: [finding()] });
    const same = metricsOf(1, [scoreCase(spec, run), scoreCase(spec, { ...run, repetition: 2 })], labels);
    const other = metricsOf(1, [scoreCase(spec, run), scoreCase(spec, { ...run, repetition: 2, findings: [] })], labels);
    expect([same.stability, other.stability]).toEqual([1, 0]);
    expect(metricsOf(1, [scoreCase(spec, run)], labels).stability).toBeNull();
  });
});

describe('the rubric', () => {
  const rubric: Rubric = {
    version: 'rubric-test',
    thresholdStatus: 'provisional_pending_qa',
    thresholds: {
      criticalGapRecall: { min: 0.9 },
      citationValidity: { min: 0.98 },
      schemaFailureRate: { max: 0.02 },
      truncationRate: { max: 0.02 },
      cleanFalseHighAlarmRate: { max: 0.05 },
      costP95MicroUsd: { max: 500_000 },
    },
    informational: [],
    note: '',
  };
  const good = metricsOf(1, [scoreCase(spec, observation({ findings: [finding(), finding({ section: 'missing_evidence', kind: 'missing_evidence', claimId: 'c02', citations: [{ verified: true, passage: report }] })] }))], new Map([['case-1', spec.labels]]));

  it('gives no verdict while provisional, even when every comparison passes', () => {
    const { comparisons, verdict } = compare(good, rubric);
    expect(comparisons.map((c) => [c.metric, c.passed])).toEqual([
      ['criticalGapRecall', true],
      ['citationValidity', true],
      ['schemaFailureRate', true],
      ['truncationRate', true],
      // No clean run: no value to compare.
      ['cleanFalseHighAlarmRate', null],
      ['costP95MicroUsd', true],
    ]);
    expect(verdict).toBeNull();
  });

  it('once approved, passes only when every comparison passes', () => {
    const approved = { ...rubric, thresholdStatus: 'approved' as const };
    expect(compare(good, approved).verdict).toBe('fail');
    expect(compare({ ...good, cleanFalseHighAlarmRate: 0 }, approved).verdict).toBe('pass');
    expect(compare({ ...good, cleanFalseHighAlarmRate: 0, costP95MicroUsd: 500_001 }, approved).verdict).toBe('fail');
  });
});