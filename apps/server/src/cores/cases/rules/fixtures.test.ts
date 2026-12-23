import { ruleResult } from '@mezq/contracts/cases';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../../kernel/hash.ts';
import { SYNTHETIC_CASES } from './fixtures.ts';
import { RULESET_VERSION, runRules } from './rules.ts';

const byId = new Map(SYNTHETIC_CASES.map((c) => [c.id, c.input]));
/** The failed results of a case as `rule target`, `-` standing for the whole case. */
const failures = (caseId: string) =>
  runRules(byId.get(caseId)!)
    .results.filter((r) => r.outcome === 'failed')
    .map((r) => `${r.ruleId} ${r.target ?? '-'}`);

describe('the synthetic cases', () => {
  it.each([
    ['es-minor-complete', true, []],
    [
      'en-early-draft',
      false,
      [
        'required_fields event.occurredOn',
        'required_fields event.recordedOn',
        'required_fields event.immediateActions',
        'deviation_report -',
        'capa_present capa.actions',
        'classification_justified classification.justification',
        'investigation_present investigation',
      ],
    ],
    ['es-dates-and-capa', false, ['date_order event.detectedOn', 'capa_action_complete capa.actions[1].ownerFunction', 'capa_action_complete capa.actions[1].dueOn']],
    ['en-human-error', true, ['capa_effectiveness capa.effectiveness', 'human_root_cause investigation.method', 'human_root_cause investigation.systemicCausesExcluded']],
    [
      'es-minor-distributed',
      true,
      ['minor_with_impact impact.patient', 'minor_with_impact product.batches[0]', 'market_action product.batches[0]', 'investigation_duration investigation'],
    ],
    ['en-documents-pending', false, ['documents_ready document:5e7d0000-0000-4000-8000-000000000009', 'latest_versions document:5e7d0000-0000-4000-8000-000000000010']],
  ] as const)('%s: passes %s, failing %j', (caseId, passed, expected) => {
    expect(runRules(byId.get(caseId)!).passed).toBe(passed);
    expect(failures(caseId)).toEqual(expected);
  });

  it('come in both languages of the content', () => {
    expect(new Set(SYNTHETIC_CASES.map((c) => c.input.content.header.language))).toEqual(new Set(['es', 'en']));
  });
});

describe('the cases adapted from the legacy golden dataset', () => {
  it('critical-gap is blocked, as the legacy expected', () => {
    expect(runRules(byId.get('legacy-critical-gap')!).passed).toBe(false);
    expect(failures('legacy-critical-gap')).toEqual([
      'required_fields event.occurredOn',
      'required_fields event.detectedOn',
      'required_fields event.recordedOn',
      'required_fields event.immediateActions',
      'deviation_report -',
      'capa_present capa.actions',
      'classification_justified classification.justification',
      'investigation_present investigation',
    ]);
  });

  it('valid-package, completed, passes with nothing to report', () => {
    expect(runRules(byId.get('legacy-valid-package')!).passed).toBe(true);
    expect(failures('legacy-valid-package')).toEqual([]);
  });
});

describe('every result', () => {
  // The content's own text: lines and paragraphs, not the codes, dates and enum values a result may name.
  const texts = (value: unknown): string[] =>
    typeof value === 'string'
      ? /\s/.test(value) || /^[A-Z]{2,}[A-Z0-9-]*\d/.test(value)
        ? [value]
        : []
      : Array.isArray(value)
        ? value.flatMap(texts)
        : value !== null && typeof value === 'object'
          ? Object.values(value).flatMap(texts)
          : [];

  it.each(SYNTHETIC_CASES.map((c) => [c.id, c.input] as const))('of %s follows the contract and holds none of the case text', (_, input) => {
    const { results } = runRules(input);
    for (const r of results) expect(ruleResult.parse(r)).toEqual(r);
    const serialized = JSON.stringify(results);
    const content = texts(input.content);
    expect(content.length).toBeGreaterThan(0);
    for (const text of content) expect(serialized).not.toContain(text);
  });
});
/**
 * The SHA-256 of what each ruleset version gives on every synthetic case (CAS-D6). Changing what any
 * rule decides changes it: add the next version to RULESET_VERSION and its hash here. Never edit an
 * entry: a stored rule run names its version, and the version must keep meaning these results.
 */
const RESULTS_BY_VERSION: Record<string, string> = {
  '1.0.0': '3edbcc538a74f13ff4e4b10b45d110b80b4391e759a14f80d65b44d2558a6431',
  '1.1.0': '8fd27f860462bf1dc5c96ec4786651b81341c52b7a4832abeef71ff117307709',
};

describe('the ruleset version', () => {
  it('changes whenever a result on the synthetic cases changes', () => {
    const results = SYNTHETIC_CASES.map((c) => {
      const run = runRules(c.input);
      return { id: c.id, passed: run.passed, results: run.results };
    });
    expect(RESULTS_BY_VERSION[RULESET_VERSION], `ruleset ${RULESET_VERSION} gave other results: bump RULESET_VERSION`).toBe(sha256Hex(canonicalJson(results)));
  });
});
