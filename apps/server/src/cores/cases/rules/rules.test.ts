import { createHash } from 'node:crypto';
import { caseContentV1, ruleResult, type RuleId, type RuleResult } from '@mezq/contracts/cases';
import { describe, expect, it } from 'vitest';
import { RULESET, RULESET_PARAMETERS, RULESET_VERSION, runRules, type LinkedVersion, type RuleInput } from './rules.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const report: LinkedVersion = { role: 'deviation_report', documentId: id(101), versionId: id(1), state: 'indexed', latestVersionId: id(1) };

/** A complete case that passes every rule: each test changes what its rule looks at. */
const complete = () =>
  caseContentV1.parse({
    header: { externalReference: 'DEV-2026-014', title: 'Cold room excursion', language: 'en' },
    event: {
      occurredOn: '2026-08-14',
      detectedOn: '2026-08-14',
      recordedOn: '2026-08-15',
      detectionMethod: 'equipment_alarm',
      areaOrProcess: 'Warehouse',
      description: 'Temperature above 8 °C for 17 minutes.',
      immediateActions: [{ description: 'Batch placed in quarantine.', takenOn: '2026-08-14' }],
    },
    product: { nameOrCode: 'PRD-01', batches: [{ lot: 'L-0814', status: 'quarantine' }], affected: 'no' },
    classification: { proposed: 'major', justification: 'Storage condition outside the approved range.' },
    impact: { patient: { answer: 'no', notes: 'Within the stability allowance.' } },
    investigation: { method: 'five_whys', rootCauseCategory: 'equipment', rootCauseStatement: 'Door sensor drift.', closedOn: '2026-08-20' },
    capa: {
      actions: [{ type: 'corrective', description: 'Shorten the calibration interval.', ownerFunction: 'Engineering lead', dueOn: '2026-09-30', status: 'in_progress' }],
      effectiveness: { criterion: 'No alarm in 30 days.', method: 'Weekly checks.', plannedOn: '2026-10-30' },
    },
  });

type Content = ReturnType<typeof complete>;
const input = (change: (c: Content) => void = () => {}, documents: LinkedVersion[] = [report], submittedAt = '2026-08-21T08:00:00Z'): RuleInput => {
  const content = complete();
  change(content);
  return { content, documents, submittedAt: new Date(submittedAt) };
};

/** The failed results of one rule, as `target` (or `-` for the whole case). */
const failed = (inp: RuleInput, rule: RuleId) =>
  runRules(inp)
    .results.filter((r) => r.ruleId === rule && r.outcome === 'failed')
    .map((r) => r.target ?? '-');
const outcome = (inp: RuleInput, rule: RuleId) => [...new Set(runRules(inp).results.filter((r) => r.ruleId === rule).map((r) => r.outcome))];

describe('a complete case', () => {
  it('passes every rule, with one result each', () => {
    const run = runRules(input());
    expect(run.passed).toBe(true);
    expect(run.results.map((r) => `${r.ruleId}:${r.outcome}`)).toEqual([
      'required_fields:passed',
      'deviation_report:passed',
      'documents_ready:passed',
      'date_order:passed',
      'date_range:passed',
      'capa_action_complete:passed',
      'capa_effectiveness:passed',
      'capa_present:passed',
      'human_root_cause:not_applicable',
      'classification_justified:passed',
      'minor_with_impact:not_applicable',
      'market_action:not_applicable',
      'investigation_present:passed',
      'investigation_duration:passed',
      'latest_versions:passed',
    ]);
    for (const r of run.results) expect(ruleResult.parse(r)).toEqual(r);
  });
});

describe('blocking rules', () => {
  it.each([
    ['title', (c: Content) => (c.header.title = null), 'header.title'],
    ['description', (c: Content) => (c.event.description = null), 'event.description'],
    ['occurrence date', (c: Content) => (c.event.occurredOn = null), 'event.occurredOn'],
    ['detection date', (c: Content) => (c.event.detectedOn = null), 'event.detectedOn'],
    ['record date', (c: Content) => (c.event.recordedOn = null), 'event.recordedOn'],
    ['classification', (c: Content) => (c.classification.proposed = null), 'classification.proposed'],
    ['immediate actions', (c: Content) => (c.event.immediateActions = []), 'event.immediateActions'],
  ])('required_fields: a missing %s blocks and points at its field', (_, change, target) => {
    const inp = input(change);
    expect(failed(inp, 'required_fields')).toEqual([target]);
    expect(runRules(inp).passed).toBe(false);
  });

  it('required_fields: no immediate action is enough when the case says why none applies', () => {
    const justified = input((c) => Object.assign(c.event, { immediateActions: [], immediateActionsNotApplicable: 'Found at the batch record review; no material was exposed.' }));
    expect(failed(justified, 'required_fields')).toEqual([]);
    expect(runRules(justified).passed).toBe(true);
    expect(failed(input((c) => Object.assign(c.event, { immediateActions: [], immediateActionsNotApplicable: null })), 'required_fields')).toEqual(['event.immediateActions']);
  });

  it('required_fields: a half-filled immediate action or batch blocks, pointing at each blank field', () => {
    const inp = input((c) => {
      c.event.immediateActions.push({ description: 'Line stopped.', takenOn: null }, { description: null, takenOn: '2026-08-14' });
      c.product.batches.push({ lot: null, status: 'released' }, { lot: 'L-0815', status: null });
    });
    expect(failed(inp, 'required_fields')).toEqual([
      'event.immediateActions[1].takenOn',
      'event.immediateActions[2].description',
      'product.batches[1].lot',
      'product.batches[2].status',
    ]);
    expect(runRules(inp).passed).toBe(false);
  });

  it('capa_action_complete: an action needs its type, description and status too', () => {
    const inp = input((c) => c.capa.actions.push({ type: null, description: null, ownerFunction: 'QA', dueOn: '2026-09-30', status: null, completedOn: null }));
    expect(failed(inp, 'capa_action_complete')).toEqual(['capa.actions[1].type', 'capa.actions[1].description', 'capa.actions[1].status']);
    expect(runRules(inp).passed).toBe(false);
  });

  it.each([
    ['a completed action with its completion date and no due date', { status: 'completed', completedOn: '2026-08-20', dueOn: null }, []],
    ['a completed action with a due date but no completion date', { status: 'completed', completedOn: null, dueOn: '2026-08-20' }, ['capa.actions[0].completedOn']],
    ['an open action with a completion date but no due date', { status: 'in_progress', completedOn: '2026-08-20', dueOn: null }, ['capa.actions[0].dueOn']],
  ] as const)('capa_action_complete: %s', (_, change, targets) => {
    expect(failed(input((c) => Object.assign(c.capa.actions[0]!, change)), 'capa_action_complete')).toEqual(targets);
  });

  it.each([
    ['on the day of detection', '2026-08-14', []],
    ['before detection', '2026-08-13', ['capa.actions[0].completedOn']],
    ['after the submission', '2026-08-22', ['capa.actions[0].completedOn']],
  ])('date_order: a CAPA action completed %s', (_, completedOn, targets) => {
    expect(failed(input((c) => Object.assign(c.capa.actions[0]!, { status: 'completed', completedOn })), 'date_order')).toEqual(targets);
  });

  it('deviation_report: a case without its deviation report blocks', () => {
    const inp = input(undefined, [{ ...report, role: 'evidence' }]);
    expect(failed(inp, 'deviation_report')).toEqual(['-']);
    expect(runRules(inp).passed).toBe(false);
  });

  it.each([
    ['indexed', []],
    ['extracted_with_gaps', []],
    ['extracting', [`document:${id(1)}`]],
    ['requires_ocr', [`document:${id(1)}`]],
    ['rejected', [`document:${id(1)}`]],
    ['failed', [`document:${id(1)}`]],
  ] as const)('documents_ready: a linked version %s gives %j', (state, targets) => {
    const inp = input(undefined, [{ ...report, state }]);
    expect(failed(inp, 'documents_ready')).toEqual(targets);
    expect(runRules(inp).passed).toBe(targets.length === 0);
  });

  it('documents_ready: does not apply without documents', () => {
    expect(outcome(input(undefined, []), 'documents_ready')).toEqual(['not_applicable']);
  });

  it.each([
    ['in order, all on one day', { occurredOn: '2026-08-14', detectedOn: '2026-08-14', recordedOn: '2026-08-14' }, []],
    ['detection before occurrence', { occurredOn: '2026-08-14', detectedOn: '2026-08-13', recordedOn: '2026-08-15' }, ['event.detectedOn']],
    ['record before detection', { occurredOn: '2026-08-14', detectedOn: '2026-08-15', recordedOn: '2026-08-14' }, ['event.recordedOn']],
    ['record before occurrence, detection unknown', { occurredOn: '2026-08-14', detectedOn: null, recordedOn: '2026-08-13' }, ['event.recordedOn']],
    ['record after the submission', { occurredOn: '2026-08-14', detectedOn: '2026-08-14', recordedOn: '2026-08-23' }, ['event.recordedOn']],
    ['occurrence after the submission, the others unknown', { occurredOn: '2026-08-23', detectedOn: null, recordedOn: null }, ['event.occurredOn']],
  ])('date_order: %s', (_, dates, targets) => {
    // Only the event's dates: no immediate action or closure to compare with them.
    const eventOnly = (c: Content) => (Object.assign(c.event, dates, { immediateActions: [] }), (c.investigation.closedOn = null));
    expect(failed(input(eventOnly), 'date_order')).toEqual(targets);
  });

  it.each([
    ['closed on the day of detection', { closedOn: '2026-08-14' }, {}, []],
    ['closed before detection', { closedOn: '2026-08-13' }, {}, [['investigation.closedOn', 'event.detectedOn', '2026-08-14', 'investigation.closedOn', '2026-08-13']]],
    ['closed before occurrence, detection unknown', { closedOn: '2026-08-13' }, { detectedOn: null }, [['investigation.closedOn', 'event.occurredOn', '2026-08-14', 'investigation.closedOn', '2026-08-13']]],
    ['closed after the submission', { closedOn: '2026-08-22' }, {}, [['investigation.closedOn', 'investigation.closedOn', '2026-08-22', 'submittedOn', '2026-08-21']]],
  ])('date_order: an investigation %s', (_, investigation, event, expected) => {
    const run = runRules(input((c) => (Object.assign(c.investigation, investigation), Object.assign(c.event, event))));
    const found = run.results.filter((r) => r.ruleId === 'date_order' && r.outcome === 'failed').map((r) => [r.target, r.params.earlier, r.params.earlierDate, r.params.later, r.params.laterDate]);
    expect(found).toEqual(expected);
  });

  it.each([
    ['on the day of detection', '2026-08-14', {}, []],
    ['before detection, even after the occurrence', '2026-08-13', { occurredOn: '2026-08-12' }, [['event.immediateActions[0].takenOn', 'event.detectedOn']]],
    ['before occurrence, detection unknown', '2026-08-13', { detectedOn: null }, [['event.immediateActions[0].takenOn', 'event.occurredOn']]],
    ['after the submission', '2026-08-22', {}, [['event.immediateActions[0].takenOn', 'event.immediateActions[0].takenOn']]],
  ])('date_order: an immediate action taken %s', (_, takenOn, event, expected) => {
    const run = runRules(input((c) => (Object.assign(c.event, event), (c.event.immediateActions[0]!.takenOn = takenOn))));
    expect(run.results.filter((r) => r.ruleId === 'date_order' && r.outcome === 'failed').map((r) => [r.target, r.params.earlier])).toEqual(expected);
    expect(run.passed).toBe(expected.length === 0);
  });

  it.each<[string, (c: Content) => void, string]>([
    ['the occurrence', (c) => Object.assign(c.event, { occurredOn: '0026-08-14' }), 'event.occurredOn'],
    ['a due date', (c) => Object.assign(c.capa.actions[0]!, { dueOn: '0026-09-30' }), 'capa.actions[0].dueOn'],
    ['the effectiveness check', (c) => Object.assign(c.capa.effectiveness, { plannedOn: '0026-10-30' }), 'capa.effectiveness.plannedOn'],
    ['a due date in the year 9026', (c) => Object.assign(c.capa.actions[0]!, { dueOn: '9026-09-30' }), 'capa.actions[0].dueOn'],
  ])('date_range: a mistyped year in %s blocks the submission', (_, change, target) => {
    const run = runRules(input(change));
    expect(run.passed).toBe(false);
    expect(run.results.filter((r) => r.blocking && r.outcome === 'failed').map((r) => [r.ruleId, r.target])).toEqual([['date_range', target]]);
  });

  it.each([
    ['1999-12-31', ['event.occurredOn']],
    ['2000-01-01', []],
  ])('date_range: an occurrence on %s', (occurredOn, targets) => {
    expect(failed(input((c) => Object.assign(c.event, { occurredOn })), 'date_range')).toEqual(targets);
  });

  it.each([
    // Submitted on 2026-08-21: ten years ahead to the day.
    ['2026-08-21T08:00:00Z', '2036-08-21', []],
    ['2026-08-21T08:00:00Z', '2036-08-22', ['capa.actions[0].dueOn']],
    // Submitted on 29 February: that day ten years later does not exist.
    ['2028-02-29T08:00:00Z', '2038-02-28', []],
    ['2028-02-29T08:00:00Z', '2038-03-01', ['capa.actions[0].dueOn']],
  ])('date_range: submitted at %s, an action due on %s', (submittedAt, dueOn, targets) => {
    expect(failed(input((c) => Object.assign(c.capa.actions[0]!, { dueOn }), [report], submittedAt), 'date_range')).toEqual(targets);
  });

  it('a mandatory text with nothing to see is missing', () => {
    expect(failed(input((c) => Object.assign(c.event, { description: '\u200B\u2060' })), 'required_fields')).toEqual(['event.description']);
    expect(failed(input((c) => Object.assign(c.classification, { justification: '\u3164' })), 'classification_justified')).toEqual(['classification.justification']);
    expect(failed(input((c) => Object.assign(c.event, { immediateActions: [], immediateActionsNotApplicable: '\u00AD' })), 'required_fields')).toEqual(['event.immediateActions']);
  });

  it('date_order: names the dates it compares, never the text around them', () => {
    const run = runRules(input((c) => (c.event.detectedOn = '2026-08-13')));
    expect(run.results.find((r) => r.ruleId === 'date_order' && r.outcome === 'failed')?.params).toEqual({ earlier: 'event.occurredOn', earlierDate: '2026-08-14', later: 'event.detectedOn', laterDate: '2026-08-13' });
    const late = runRules(input((c) => (c.event.recordedOn = '2026-08-23')));
    expect(late.results.find((r) => r.ruleId === 'date_order' && r.outcome === 'failed')).toMatchObject({
      target: 'event.recordedOn',
      params: { earlier: 'event.recordedOn', earlierDate: '2026-08-23', later: 'submittedOn', laterDate: '2026-08-21' },
    });
  });

  it('date_order: a date is in the future only once it is after the submission day everywhere (UTC+14)', () => {
    // 23:30 UTC on 31 August is already 1 September east of Brussels, and as late as 13:30 on 1 September in UTC+14.
    const at = '2026-08-31T23:30:00Z';
    const recorded = (recordedOn: string) => input((c) => (c.event.recordedOn = recordedOn), [report], at);
    expect(failed(recorded('2026-09-01'), 'date_order')).toEqual([]);
    expect(failed(recorded('2026-09-02'), 'date_order')).toEqual(['event.recordedOn']);
  });

  it('date_order: does not apply without any date', () => {
    const noDates = (c: Content) => (Object.assign(c.event, { occurredOn: null, detectedOn: null, recordedOn: null, immediateActions: [] }), (c.investigation.closedOn = null));
    expect(outcome(input(noDates), 'date_order')).toEqual(['not_applicable']);
  });

  it('capa_action_complete: each action without its owner function or due date blocks', () => {
    const inp = input((c) => {
      c.capa.actions.push({ type: 'preventive', description: 'Review the other rooms.', ownerFunction: null, dueOn: null, status: 'planned', completedOn: null });
      c.capa.actions.push({ type: 'correction', description: 'Reset the sensor.', ownerFunction: 'Maintenance', dueOn: null, status: 'in_progress', completedOn: null });
    });
    expect(failed(inp, 'capa_action_complete')).toEqual(['capa.actions[1].ownerFunction', 'capa.actions[1].dueOn', 'capa.actions[2].dueOn']);
    expect(runRules(inp).passed).toBe(false);
    expect(outcome(input((c) => (c.capa.actions = [])), 'capa_action_complete')).toEqual(['not_applicable']);
  });
});

describe('findings that do not block', () => {
  const effectiveness = { criterion: null, method: null, plannedOn: null, notNeededJustification: null };
  it.each([
    ['complete', {}, 'passed'],
    ['only justified as not needed', { ...effectiveness, notNeededJustification: 'One-off correction.' }, 'passed'],
    ['without a date', { plannedOn: null }, 'failed'],
    ['without anything', effectiveness, 'failed'],
  ])('capa_effectiveness: an effectiveness check %s', (_, change, expected) => {
    const inp = input((c) => Object.assign(c.capa.effectiveness, change));
    expect(outcome(inp, 'capa_effectiveness')).toEqual([expected]);
    expect(runRules(inp).passed).toBe(true);
  });

  it('capa_effectiveness: corrections alone, or no actions, need no effectiveness check', () => {
    const corrections = input((c) => {
      c.capa.actions = [{ type: 'correction', description: 'Reset.', ownerFunction: 'Maintenance', dueOn: '2026-08-15', status: 'completed', completedOn: '2026-08-15' }];
      Object.assign(c.capa.effectiveness, effectiveness);
    });
    expect(outcome(corrections, 'capa_effectiveness')).toEqual(['not_applicable']);
    expect(outcome(input((c) => (c.capa.actions = [])), 'capa_effectiveness')).toEqual(['not_applicable']);
  });

  const excluded = 'Procedure, training and workload reviewed: no systemic cause.';
  it.each([
    ['analysed with a method, stated and with systemic causes excluded', 'five_whys', 'Operator skipped step 4.', excluded, []],
    ['without saying why systemic causes were excluded (EU GMP 1.4(xiv))', 'five_whys', 'Operator skipped step 4.', null, ['investigation.systemicCausesExcluded']],
    ['without a method', 'none', 'Operator skipped step 4.', excluded, ['investigation.method']],
    ['with an unknown method', null, 'Operator skipped step 4.', excluded, ['investigation.method']],
    ['without a statement', 'ishikawa', null, excluded, ['investigation.rootCauseStatement']],
    ['with nothing but its category', 'none', null, null, ['investigation.method', 'investigation.rootCauseStatement', 'investigation.systemicCausesExcluded']],
  ] as const)('human_root_cause: a human root cause %s', (_, method, rootCauseStatement, systemicCausesExcluded, targets) => {
    const inp = input((c) => Object.assign(c.investigation, { rootCauseCategory: 'human', method, rootCauseStatement, systemicCausesExcluded }));
    expect(failed(inp, 'human_root_cause')).toEqual(targets);
    expect(runRules(inp).passed).toBe(true);
  });

  it.each([
    ['patient impact', (c: Content) => (c.impact.patient.answer = 'yes'), ['impact.patient']],
    ['quality impact', (c: Content) => (c.impact.quality.answer = 'yes'), ['impact.quality']],
    ['impact on the marketing authorisation', (c: Content) => (c.impact.marketingAuthorization.answer = 'yes'), ['impact.marketingAuthorization']],
    ['impact on validation only', (c: Content) => (c.impact.validation.answer = 'yes'), []],
    ['a distributed batch of an affected product', (c: Content) => Object.assign(c.product, { affected: 'yes', batches: [{ lot: 'A', status: 'quarantine' }, { lot: 'B', status: 'distributed' }] }), ['product.batches[1]']],
    ['a distributed batch of a product not affected', (c: Content) => (c.product.batches = [{ lot: 'B', status: 'distributed' }]), []],
    ['an unknown patient impact', (c: Content) => (c.impact.patient.answer = 'unknown'), []],
  ])('minor_with_impact: a minor deviation with %s', (_, change, targets) => {
    const inp = input((c) => {
      c.classification.proposed = 'minor';
      change(c);
    });
    expect(failed(inp, 'minor_with_impact')).toEqual(targets);
    expect(runRules(inp).passed).toBe(true);
  });

  it('minor_with_impact: does not apply to a major deviation with patient impact', () => {
    expect(outcome(input((c) => (c.impact.patient.answer = 'yes')), 'minor_with_impact')).toEqual(['not_applicable']);
  });

  it.each([
    ['major without CAPA actions or plan', 'major', [], [report], 'failed'],
    ['critical without CAPA actions or plan', 'critical', [], [report], 'failed'],
    ['major with a linked CAPA plan', 'major', [], [report, { ...report, role: 'capa_plan', versionId: id(7), latestVersionId: id(7) }], 'passed'],
    ['major with CAPA actions', 'major', undefined, [report], 'passed'],
    ['minor without CAPA', 'minor', [], [report], 'not_applicable'],
  ] as const)('capa_present: %s', (_, proposed, actions, documents, expected) => {
    const inp = input((c) => {
      c.classification.proposed = proposed;
      if (actions) c.capa.actions = [];
    }, [...documents]);
    expect(outcome(inp, 'capa_present')).toEqual([expected]);
    expect(runRules(inp).passed).toBe(true);
    if (expected === 'failed') expect(runRules(inp).results.find((r) => r.ruleId === 'capa_present')).toMatchObject({ target: 'capa.actions', params: { classification: proposed }, severity: 'high', findingType: 'gap' });
  });

  it('capa_present: corrections alone do not prevent recurrence', () => {
    const correction = { type: 'correction', description: 'Reset the sensor.', ownerFunction: 'Maintenance', dueOn: null, status: 'completed', completedOn: '2026-08-15' } as const;
    expect(failed(input((c) => (c.capa.actions = [{ ...correction }])), 'capa_present')).toEqual(['capa.actions']);
    expect(outcome(input((c) => (c.capa.actions = [{ ...correction }, { ...correction, type: 'preventive' }])), 'capa_present')).toEqual(['passed']);
    expect(outcome(input((c) => Object.assign(c.capa, { actions: [{ ...correction }], notApplicable: 'Isolated event.' })), 'capa_present')).toEqual(['passed']);
  });

  it('capa_present: a justified «no procede» answers for the CAPA', () => {
    const inp = input((c) => Object.assign(c.capa, { actions: [], notApplicable: 'Isolated event, fully corrected; no recurrence mechanism.' }));
    expect(outcome(inp, 'capa_present')).toEqual(['passed']);
  });

  it('market_action: a recorded assessment and decision answers for every batch', () => {
    const inp = input((c) =>
      Object.assign(c.product, {
        affected: 'yes',
        batches: [
          { lot: 'A', status: 'released' },
          { lot: 'B', status: 'distributed' },
        ],
        marketActionAssessment: 'Assessed with the QP: no recall, the excursion is within the stability data.',
      }),
    );
    expect(runRules(inp).results.filter((r) => r.ruleId === 'market_action').map((r) => r.outcome)).toEqual(['passed']);
  });

  it.each([
    ['justified', 'major', 'Out of range.', 'passed', []],
    ['without justification', 'minor', null, 'failed', ['classification.justification']],
    ['not proposed yet', null, null, 'not_applicable', []],
  ] as const)('classification_justified: a classification %s', (_, proposed, justification, expected, targets) => {
    const inp = input((c) => Object.assign(c.classification, { proposed, justification }));
    expect(outcome(inp, 'classification_justified')).toEqual([expected]);
    expect(failed(inp, 'classification_justified')).toEqual(targets);
  });

  it.each([
    ['affected, with released and distributed batches', 'yes', ['released', 'quarantine', 'distributed'], ['product.batches[0]', 'product.batches[2]']],
    ['of unknown effect, with a released batch', 'unknown', ['released'], ['product.batches[0]']],
    ['affected, with batches still in quarantine', 'yes', ['quarantine'], []],
    ['not affected, with a distributed batch', 'no', ['distributed'], null],
    ['not assessed yet, with a distributed batch', null, ['distributed'], ['product.batches[0]']],
    ['not assessed yet, with batches in quarantine', null, ['quarantine'], []],
  ] as const)('market_action: a product %s (EU GMP chapter 8)', (_, affected, statuses, targets) => {
    const inp = input((c) => Object.assign(c.product, { affected, batches: statuses.map((status, i) => ({ lot: `L-${i}`, status })) }));
    if (targets === null) expect(outcome(inp, 'market_action')).toEqual(['not_applicable']);
    else expect(failed(inp, 'market_action')).toEqual(targets);
    expect(runRules(inp).passed).toBe(true);
    if (targets?.length) expect(runRules(inp).results.find((r) => r.ruleId === 'market_action' && r.outcome === 'failed')).toMatchObject({ params: { status: statuses[0] }, severity: 'high', findingType: 'gap' });
  });

  const noInvestigation = (c: Content) => Object.assign(c.investigation, { method: null, rootCauseCategory: null, rootCauseStatement: null, closedOn: null });
  const investigationReport: LinkedVersion = { role: 'investigation_report', documentId: id(102), versionId: id(2), state: 'indexed', latestVersionId: id(2) };
  it.each([
    ['major without investigation', 'major', [report], 'failed'],
    ['critical without investigation', 'critical', [report], 'failed'],
    ['major with its investigation report', 'major', [report, investigationReport], 'passed'],
    ['minor without investigation', 'minor', [report], 'not_applicable'],
  ] as const)('investigation_present: %s', (_, proposed, documents, expected) => {
    const inp = input((c) => {
      noInvestigation(c);
      c.classification.proposed = proposed;
    }, [...documents]);
    expect(outcome(inp, 'investigation_present')).toEqual([expected]);
    expect(runRules(inp).passed).toBe(true);
  });

  it.each([
    ['closed on day 30', '2026-09-13', '2026-09-20T08:00:00Z', 'passed'],
    ['closed on day 31', '2026-09-14', '2026-09-20T08:00:00Z', 'failed'],
    ['open, submitted on day 30', null, '2026-09-13T08:00:00Z', 'passed'],
    ['open, submitted on day 31', null, '2026-09-14T08:00:00Z', 'failed'],
  ] as const)('investigation_duration: detected on 14 August, %s', (_, closedOn, submittedAt, expected) => {
    const inp = input((c) => (c.investigation.closedOn = closedOn), [report], submittedAt);
    expect(outcome(inp, 'investigation_duration')).toEqual([expected]);
    expect(runRules(inp).passed).toBe(true);
  });

  it.each([
    ['closed before detection', { closedOn: '2026-08-13' }, '2026-09-20T08:00:00Z'],
    ['closed after the submission', { closedOn: '2026-09-30' }, '2026-09-20T08:00:00Z'],
    ['detected after the submission', { closedOn: null }, '2026-08-10T08:00:00Z'],
  ])('investigation_duration: does not apply to incoherent dates, %s', (_, investigation, submittedAt) => {
    const inp = input((c) => Object.assign(c.investigation, investigation), [report], submittedAt);
    expect(outcome(inp, 'investigation_duration')).toEqual(['not_applicable']);
  });

  it.each([
    ['summer, the last second of day 30 in Brussels (CEST)', '2026-08-14', '2026-09-13T21:59:59Z', 'passed'],
    ['summer, the first second of day 31 in Brussels', '2026-08-14', '2026-09-13T22:00:00Z', 'failed'],
    ['winter, the last second of day 30 in Brussels (CET)', '2026-11-01', '2026-12-01T22:59:59Z', 'passed'],
    ['winter, the first second of day 31 in Brussels', '2026-11-01', '2026-12-01T23:00:00Z', 'failed'],
  ] as const)('investigation_duration: an open investigation counts to the submission day in Brussels, %s', (_, detectedOn, submittedAt, expected) => {
    const inp = input((c) => {
      Object.assign(c.event, { occurredOn: detectedOn, detectedOn, recordedOn: detectedOn, immediateActions: [] });
      c.investigation.closedOn = null;
    }, [report], submittedAt);
    expect(outcome(inp, 'investigation_duration')).toEqual([expected]);
  });

  it('date_order keeps its UTC+14 day where the duration takes Brussels', () => {
    // At 21:00 UTC on 13 September Brussels is still on the 13th, UTC+14 already on the 14th: a record dated the 14th is not in the future.
    const inp = input((c) => {
      Object.assign(c.event, { occurredOn: '2026-09-14', detectedOn: '2026-09-14', recordedOn: '2026-09-14', immediateActions: [] });
      c.investigation.closedOn = null;
    }, [report], '2026-09-13T21:00:00Z');
    expect(failed(inp, 'date_order')).toEqual([]);
  });

  it('investigation_duration: reports its days and the ruleset limit', () => {
    const run = runRules(input((c) => (c.investigation.closedOn = '2026-09-14'), [report], '2026-09-20T08:00:00Z'));
    expect(run.results.find((r) => r.ruleId === 'investigation_duration')?.params).toEqual({ from: '2026-08-14', to: '2026-09-14', days: 31, maxDays: 30 });
    expect(RULESET_PARAMETERS.investigationMaxDays).toBe(30);
  });

  it('latest_versions: a linked version, SOP or other, with a newer one of its document is a finding', () => {
    const sop: LinkedVersion = { role: 'sop', documentId: id(103), versionId: id(3), state: 'indexed', latestVersionId: id(4) };
    const newest: LinkedVersion = { role: 'evidence', documentId: id(104), versionId: id(5), state: 'indexed', latestVersionId: id(5) };
    const inp = input(undefined, [{ ...report, latestVersionId: id(9) }, sop, newest]);
    expect(failed(inp, 'latest_versions')).toEqual([`document:${id(1)}`, `document:${id(3)}`]);
    expect(runRules(inp).results.filter((r) => r.ruleId === 'latest_versions' && r.outcome === 'failed').map((r) => r.params)).toEqual([
      { role: 'deviation_report', latestVersionId: id(9) },
      { role: 'sop', latestVersionId: id(4) },
    ]);
    expect(runRules(inp).passed).toBe(true);
  });
});

describe('latest_versions with a version still being read', () => {
  // A document with v1 indexed and v2 extracting: its newest version with text is v1.
  const v1: LinkedVersion = { role: 'sop', documentId: id(103), versionId: id(3), state: 'indexed', latestVersionId: id(3) };
  const v2: LinkedVersion = { role: 'sop', documentId: id(103), versionId: id(4), state: 'extracting', latestVersionId: id(3) };

  it('passes v1, the newest with text', () => {
    expect(outcome(input(undefined, [report, v1]), 'latest_versions')).toEqual(['passed']);
  });

  it('leaves v2 to documents_ready: an unreadable version is not compared', () => {
    const inp = input(undefined, [report, v2]);
    expect(failed(inp, 'latest_versions')).toEqual([]);
    expect(failed(inp, 'documents_ready')).toEqual([`document:${id(4)}`]);
  });

  it('does not apply when no linked version is readable', () => {
    expect(outcome(input(undefined, [{ ...report, state: 'extracting', latestVersionId: null }]), 'latest_versions')).toEqual(['not_applicable']);
  });
});

describe('a run', () => {
  it('is the same, hash included, whatever the order of the documents', () => {
    const a: LinkedVersion = { role: 'evidence', documentId: id(104), versionId: id(5), state: 'clean', latestVersionId: id(5) };
    const b: LinkedVersion = { role: 'sop', documentId: id(103), versionId: id(3), state: 'indexed', latestVersionId: id(4) };
    expect(runRules(input(undefined, [report, a, b]))).toEqual(runRules(input(undefined, [b, report, a])));
  });

  it('records the ruleset and the hash of its input', () => {
    const run = runRules(input());
    expect(run.rulesetVersion).toBe(RULESET_VERSION);
    expect(run.rulesetSha256).toBe(RULESET.sha256);
    expect(run.inputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(runRules(input((c) => (c.header.title = 'Other title'))).inputSha256).not.toBe(run.inputSha256);
    expect(runRules(input(undefined, [report], '2026-08-21T08:00:01Z')).inputSha256).not.toBe(run.inputSha256);
  });

  it('hashes the RFC 8785 form of the ruleset: its version, parameters and rules', () => {
    expect(RULESET.sha256).toBe(createHash('sha256').update(RULESET.canonical, 'utf8').digest('hex'));
    expect(
      RULESET.canonical.startsWith(
        `{"contentSchemaVersion":1,"parameters":{"dateOrderUtcOffsetHours":14,"earliestDate":"2000-01-01","investigationDayTimeZone":"Europe/Brussels","investigationMaxDays":30,"latestYearsAhead":10},"rules":[{"blocking":true,"findingType":"gap","id":"required_fields","severity":"high"}`,
      ),
    ).toBe(true);
    expect(RULESET.canonical.endsWith(`"version":"${RULESET_VERSION}"}`)).toBe(true);
  });

  it('names the text of each result by its rule and outcome', () => {
    const results: RuleResult[] = runRules(input((c) => (c.header.title = null))).results;
    expect(results[0]).toMatchObject({ ruleId: 'required_fields', outcome: 'failed', messageKey: 'cases.rules.required_fields.failed', target: 'header.title', params: {} });
  });
});