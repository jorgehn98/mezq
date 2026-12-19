import type { FindingView, SectionView } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import type { ReportView } from '@mezq/contracts/exports';
import type { ReviewSummary, ReviewView, SubmissionView } from '@mezq/contracts/reviews';
import { orderFindings, readsDisagree, reportsAwaited, reviewTargets, segregationReason, utcInstant } from './review-data.ts';

const finding = (id: string, ordinal: number, severity: FindingView['severity'], downgraded = false): FindingView => ({
  id,
  ordinal,
  origin: 'model',
  section: 'impact',
  kind: 'gap',
  severity,
  statement: `statement ${id}`,
  messageKey: null,
  params: null,
  support: downgraded ? 'insufficient_evidence' : 'supported',
  downgraded,
  ruleRef: null,
  aiGenerated: true,
  citations: [],
});
const section = (s: SectionView['section'], value: string | null): SectionView => ({ section: s, status: value === null ? 'insufficient_evidence' : 'assessed', value });

describe('the targets of a QA review', () => {
  it('are the proposals that kept a value, in the record order, then every finding, downgraded ones included', () => {
    const targets = reviewTargets({
      findings: [finding('a', 1, 'low'), finding('b', 2, 'high', true)],
      sections: [section('recommendation', 'needs_more_information'), section('impact', null), section('root_cause', null), section('classification', 'minor')],
    });
    expect(targets.map((t) => t.key)).toEqual(['proposal:classification', 'proposal:recommendation', 'finding:a', 'finding:b']);
  });

  it('list pending findings first and, within each group, the most severe first, then the run order; downgraded ones apart', () => {
    const targets = reviewTargets({
      findings: [finding('low', 1, 'low'), finding('high-decided', 2, 'high'), finding('medium', 3, 'medium'), finding('high', 4, 'high'), finding('down', 5, 'high', true), finding('low-2', 6, 'low')],
      sections: [],
    });
    const { shown, downgraded } = orderFindings(targets, new Set(['finding:high-decided', 'finding:low']));
    expect(shown.map((t) => t.finding.id)).toEqual(['high', 'medium', 'low-2', 'high-decided', 'low']);
    expect(downgraded.map((t) => t.finding.id)).toEqual(['down']);
  });
});

describe('the manifestation of a signature', () => {
  it('writes its instant in explicit UTC, to the second', () => {
    expect(utcInstant('2026-12-18T14:03:07.456Z')).toBe('2026-12-18 14:03:07 UTC');
  });
});

describe('the report panel', () => {
  const report = (signatureId: string, locale: 'es' | 'en', state: ReportView['state']) => ({ signatureId, locale, state }) as ReportView;
  it('waits while a report is pending, and until the approval shown has both of its reports', () => {
    expect(reportsAwaited([], 'approval')).toBe(true);
    expect(reportsAwaited([report('approval', 'es', 'ready')], 'approval')).toBe(true);
    expect(reportsAwaited([report('approval', 'es', 'ready'), report('approval', 'en', 'failed')], 'approval')).toBe(false);
    expect(reportsAwaited([report('old', 'es', 'ready'), report('old', 'en', 'pending')], undefined)).toBe(true);
    expect(reportsAwaited([report('old', 'es', 'ready'), report('old', 'en', 'ready')], undefined)).toBe(false);
  });
});

describe('the reads of the tab', () => {
  const sub = (approval: string | null) => ({ approvalSignature: approval ? { id: approval } : null }) as unknown as SubmissionView;
  const cycle = (id: string, state: ReviewSummary['state'], historic: boolean, approval: string | null) => ({ id, evaluationId: `ev-${id}`, state, historic, submissions: [sub(approval)] }) as unknown as ReviewSummary;
  const report = (signatureId: string, historical: boolean) => ({ signatureId, historical }) as ReportView;
  /** `/review` showing the review `id`, with `evaluationId` the case's current evaluation (by default that review's). */
  const shown = (id: string, state: ReviewView['state'], evaluationId: string | null = `ev-${id}`) => ({ evaluationId, review: { id, evaluationId: `ev-${id}`, state, submissions: [sub(null)] } as unknown as ReviewView });
  const cycles = [cycle('old', 'approved', true, 'a-old'), cycle('now', 'approved', false, 'a-now')];
  it('agree when the shown review is a cycle as it is and each report says what its cycle is', () => {
    expect(readsDisagree(shown('now', 'approved'), cycles, [report('a-old', true), report('a-now', false)])).toBe(false);
    expect(readsDisagree({ review: null, evaluationId: null }, [], [])).toBe(false);
    // After a reopening every read says so: no current evaluation, the cycle and its reports historical.
    expect(readsDisagree(shown('old', 'approved', null), cycles, [report('a-old', true)])).toBe(false);
  });
  it('disagree when one read is ahead of another', () => {
    // The review was approved after the cycles were read.
    expect(readsDisagree(shown('now', 'approved'), [cycles[0] as ReviewSummary, cycle('now', 'submitted', false, null)], [])).toBe(true);
    expect(readsDisagree(shown('new', 'open'), cycles, [])).toBe(true);
    // The case was reopened after the reports were read, or before.
    expect(readsDisagree(shown('now', 'approved'), cycles, [report('a-now', true)])).toBe(true);
    expect(readsDisagree(shown('now', 'approved'), cycles, [report('a-old', false)])).toBe(true);
    // A reopening that `/review` has not seen yet: it still shows the approval as the current
    // evaluation's, while `/reviews` and `/reports` already say it is historical.
    expect(readsDisagree(shown('now', 'approved'), [cycle('now', 'approved', true, 'a-now')], [report('a-now', true)])).toBe(true);
    // And the other way round: `/review` saw the reopening, the cycles not yet.
    expect(readsDisagree(shown('now', 'approved', null), cycles, [report('a-now', false)])).toBe(true);
    // A report of an approval no cycle shows yet.
    expect(readsDisagree(shown('now', 'approved'), cycles, [report('a-next', false)])).toBe(true);
  });
});

describe('segregation (REV-D5)', () => {
  const member = (userId: string) => ({ userId, displayName: null });
  const review = {
    decisionHistory: [{ decidedBy: member('decider') }],
    manualFindings: [{ createdBy: member('writer'), retracted: { by: member('retracter'), at: '' } }],
    submissions: [{ submittedBy: member('signer') }],
  } as unknown as Pick<ReviewView, 'decisionHistory' | 'manualFindings' | 'submissions'>;
  const facts = { creator: 'creator', headAuthor: 'author', review, requester: 'requester' };
  it('names the first condition the person meets, in the order of the rule', () => {
    expect(['creator', 'author', 'decider', 'writer', 'retracter', 'signer', 'requester', 'nobody'].map((u) => segregationReason(u, facts))).toEqual([
      'creator',
      'author',
      'decided',
      'wrote',
      'wrote',
      'signed',
      'requested',
      undefined,
    ]);
    expect(segregationReason('creator', { ...facts, creator: 'x', headAuthor: 'x' })).toBeUndefined();
  });
});
