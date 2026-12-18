import type { FindingView, SectionView } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import type { ReportView } from '@mezq/contracts/exports';
import { orderFindings, rememberSpentCode, reportsAwaited, reviewTargets, utcInstant, wasSpent } from './review-data.ts';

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

describe('a spent TOTP code', () => {
  it('is known for two minutes after a signature spent it, by its hash, and then forgotten', async () => {
    const at = 1_000_000;
    await rememberSpentCode('123456', at);
    expect(await wasSpent('123456', at + 119_000)).toBe(true);
    expect(await wasSpent('654321', at + 1_000)).toBe(false);
    expect(await wasSpent('123456', at + 120_000)).toBe(false);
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
