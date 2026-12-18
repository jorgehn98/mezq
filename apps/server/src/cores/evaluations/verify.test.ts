import { ruleResult, type RuleResult } from '@mezq/contracts/cases';
import { evaluationOutputV1, type EvaluationOutputV1 } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import { createPseudonymizer, identityPseudonymizer } from '../ai/index.ts';
import { applyVerification, normalize, verifyCitation, type CitablePassage } from './verify.ts';

const PASSAGES: CitablePassage[] = [
  { handle: 'P001', content: 'La excursión de temperatura duró 3 horas en la cámara 2.\nNo se evaluó el impacto en otros lotes.' },
  { handle: 'P002', content: 'El operario “olvidó” registrar la limpieza — según el informe de Acme Pharma.' },
  { handle: 'P003', content: 'The CAPA plan lists a single corrective action for the label printer.' },
];

describe('verifyCitation', () => {
  it.each([
    ['an exact quote', 'P001', 'No se evaluó el impacto en otros lotes.', { start: 57, end: 96 }],
    ['other spaces and line breaks', 'P001', 'cámara   2.  No se evaluó el\nimpacto', { start: 47, end: 80 }],
    ['ASCII quotes and dashes for typographic ones', 'P002', 'El operario "olvidó" registrar la limpieza - según', { start: 0, end: 50 }],
    ['other case', 'P003', 'THE CAPA PLAN LISTS A SINGLE corrective action', { start: 0, end: 46 }],
  ])('verifies %s', (_name, ref, quote, match) => {
    expect(verifyCitation(PASSAGES, ref, quote, identityPseudonymizer)).toEqual({ verified: true, match, reason: null });
  });

  it.each([
    ['a handle that is not in the snapshot', 'P009', 'No se evaluó el impacto en otros lotes.', 'unknown_ref'],
    ['a quote of three words', 'P003', 'corrective action printer', 'too_short'],
    ['four words under 20 characters', 'P001', 'en la cámara 2.', 'too_short'],
    ['a quote that only exists in another passage', 'P001', 'The CAPA plan lists a single corrective action', 'not_found'],
    ['a paraphrase', 'P001', 'No se evaluó el impacto sobre los demás lotes.', 'not_found'],
  ])('refuses %s', (_name, ref, quote, reason) => {
    expect(verifyCitation(PASSAGES, ref, quote, identityPseudonymizer)).toEqual({ verified: false, match: null, reason });
  });

  it('compares where the model read: a quote with a pseudonymized term holds in either form', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    // The model saw «[[TERM-001]]»; the gateway restored the term in its answer.
    expect(verifyCitation(PASSAGES, 'P002', 'según el informe de Acme Pharma.', p).verified).toBe(true);
    expect(verifyCitation(PASSAGES, 'P002', 'según el informe de [[TERM-001]].', p).verified).toBe(true);
    // The offsets are in the forwarded text the model read.
    expect(verifyCitation(PASSAGES, 'P002', 'según el informe de Acme Pharma.', p).match).toEqual({ start: 45, end: 78 });
  });

  it('counts words after pseudonymizing: a term becomes one marker', () => {
    const p = createPseudonymizer(['Laboratorio Central de Calidad']);
    const passages = [{ handle: 'P001', content: 'Informe del Laboratorio Central de Calidad sobre el lote.' }];
    expect(verifyCitation(passages, 'P001', 'del Laboratorio Central de Calidad', identityPseudonymizer).verified).toBe(true);
    expect(verifyCitation(passages, 'P001', 'del Laboratorio Central de Calidad', p)).toMatchObject({ verified: false, reason: 'too_short' });
  });

  it('normalizes NFC, white space, quotes and dashes, and keeps case', () => {
    expect(normalize('  Café «A» ‘b’ – c—d‑e \n')).toBe('Café "A" \'b\' - c-d-e');
  });
});

const failed = (r: Omit<RuleResult, 'blocking' | 'severity' | 'findingType' | 'messageKey' | 'outcome'> & { blocking?: boolean }): RuleResult =>
  ruleResult.parse({ outcome: 'failed', blocking: false, severity: 'high', findingType: 'gap', messageKey: `cases.rules.${r.ruleId}.failed`, ...r });

const output = (sections: Partial<EvaluationOutputV1['sections']>): EvaluationOutputV1 =>
  evaluationOutputV1.parse({
    language: 'es',
    sections: {
      classification: { status: 'insufficient_evidence', proposed: null, claims: [] },
      impact: { status: 'insufficient_evidence', claims: [] },
      missingEvidence: { claims: [] },
      contradictions: { claims: [] },
      rootCause: { status: 'insufficient_evidence', strength: null, claims: [] },
      capa: { status: 'insufficient_evidence', adequacy: null, claims: [] },
      effectiveness: { status: 'insufficient_evidence', claims: [] },
      recommendation: { status: 'insufficient_evidence', proposal: null, claims: [] },
      ...sections,
    },
    questions: [],
  });
const GOOD = { ref: 'P001', quote: 'No se evaluó el impacto en otros lotes.' };
const BAD = { ref: 'P001', quote: 'Se evaluó el impacto en todos los lotes.' };
const claim = (id: string, citations: { ref: string; quote: string }[]) => ({ id, kind: 'gap' as const, severity: 'high' as const, statement: `Afirmación ${id}`, citations, ruleRef: null });

describe('applyVerification', () => {
  it('keeps a claim supported when one of its two citations holds', () => {
    const v = applyVerification(output({ impact: { status: 'assessed', claims: [claim('c01', [BAD, GOOD])] } }), PASSAGES, [], identityPseudonymizer);
    expect(v.findings).toHaveLength(1);
    expect(v.findings[0]).toMatchObject({ origin: 'model', section: 'impact', support: 'supported', downgraded: false, aiGenerated: true });
    expect(v.findings[0]!.citations.map((c) => c.verified)).toEqual([false, true]);
    expect(v.sections.find((s) => s.section === 'impact')).toEqual({ section: 'impact', status: 'assessed', value: null });
    expect(v.counts).toEqual({ claims: 1, citations: 2, verifiedCitations: 1, downgradedClaims: 0, ruleFindings: 0 });
  });

  it('downgrades a claim without a verified citation and keeps its statement', () => {
    const v = applyVerification(output({ impact: { status: 'assessed', claims: [claim('c01', [BAD]), claim('c02', [GOOD])] } }), PASSAGES, [], identityPseudonymizer);
    expect(v.findings[0]).toMatchObject({ statement: 'Afirmación c01', support: 'insufficient_evidence', downgraded: true, claimId: 'c01' });
    expect(v.findings[1]).toMatchObject({ support: 'supported', downgraded: false });
    expect(v.counts.downgradedClaims).toBe(1);
  });

  it('turns a section left without support into insufficient evidence and nulls its value', () => {
    const v = applyVerification(
      output({
        classification: { status: 'assessed', proposed: 'minor', claims: [claim('c01', [BAD])] },
        rootCause: { status: 'assessed', strength: 'supported', claims: [] },
        capa: { status: 'assessed', adequacy: 'adequate', claims: [claim('c02', [GOOD])] },
        recommendation: { status: 'assessed', proposal: 'complete_for_qa_decision', claims: [claim('c03', [{ ref: 'P404', quote: GOOD.quote }])] },
      }),
      PASSAGES,
      [],
      identityPseudonymizer,
    );
    const section = (name: string) => v.sections.find((s) => s.section === name);
    expect(section('classification')).toEqual({ section: 'classification', status: 'insufficient_evidence', value: null });
    expect(section('root_cause')).toEqual({ section: 'root_cause', status: 'insufficient_evidence', value: null });
    expect(section('capa')).toEqual({ section: 'capa', status: 'assessed', value: 'adequate' });
    expect(section('recommendation')).toEqual({ section: 'recommendation', status: 'insufficient_evidence', value: null });
    expect(v.findings).toHaveLength(3);
  });

  it('gives no value to a section the model itself left without evidence, even with a supported claim', () => {
    const v = applyVerification(output({ classification: { status: 'insufficient_evidence', proposed: 'major', claims: [claim('c01', [GOOD])] } }), PASSAGES, [], identityPseudonymizer);
    expect(v.sections[0]).toEqual({ section: 'classification', status: 'insufficient_evidence', value: null });
    expect(v.findings[0]!.support).toBe('supported');
  });

  it('copies each failed rule as a finding of origin rule, first and without the model', () => {
    const rules = [
      ruleResult.parse({ ruleId: 'deviation_report', outcome: 'passed', blocking: true, severity: 'high', findingType: 'missing_evidence', target: null, messageKey: 'cases.rules.deviation_report.passed', params: {} }),
      failed({ ruleId: 'market_action', target: 'product.batches[0].status', params: { status: 'released' } }),
      failed({ ruleId: 'investigation_duration', severity: 'low', target: null, params: { from: '2026-08-14', to: '2026-09-30', days: 47, maxDays: 30 } } as never),
    ];
    const v = applyVerification(output({ missingEvidence: { claims: [{ ...claim('c01', [GOOD]), ruleRef: 'market_action' }] } }), PASSAGES, rules, identityPseudonymizer);
    expect(v.findings.map((f) => [f.ordinal, f.origin, f.section])).toEqual([
      [1, 'rule', 'impact'],
      [2, 'rule', 'root_cause'],
      [3, 'model', 'missing_evidence'],
    ]);
    expect(v.findings[0]).toMatchObject({
      kind: 'gap',
      severity: 'high',
      statement: null,
      messageKey: 'cases.rules.market_action.failed',
      params: { status: 'released' },
      ruleRef: { ruleId: 'market_action', target: 'product.batches[0].status' },
      aiGenerated: false,
      support: 'supported',
    });
    expect(v.findings[2]!.ruleRef).toEqual({ ruleId: 'market_action', target: null });
    expect(v.counts.ruleFindings).toBe(2);
  });
});