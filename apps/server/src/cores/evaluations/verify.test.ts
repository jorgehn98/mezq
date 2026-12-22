import { ruleResult, type RuleResult } from '@mezq/contracts/cases';
import { evaluationOutputV1, type EvaluationOutputV1 } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import { createPseudonymizer, identityPseudonymizer, type Protector } from '../ai/index.ts';
import { applyVerification, normalize, recommendationConflict, verifyCitation, type CitablePassage } from './verify.ts';

/** Passages as the context sends them: `sent` is the content through `forward`. */
const citable = (contents: string[], p: Protector = identityPseudonymizer): CitablePassage[] =>
  contents.map((content, i) => ({ handle: `P${String(i + 1).padStart(3, '0')}`, content, sent: p.forward(content) }));

const CONTENTS = [
  'La excursión de temperatura duró 3 horas en la cámara 2.\nNo se evaluó el impacto en otros lotes.',
  'El operario “olvidó” registrar la limpieza — según el informe de Acme Pharma.',
  'The CAPA plan lists a single corrective action for the label printer.',
  'Café   con  «leche» templada servida a las 9.',
  'Estado: Investigación pendiente — ... sin fecha prevista.',
];
const PASSAGES = citable(CONTENTS);

describe('verifyCitation', () => {
  it.each([
    ['an exact quote', 'P001', 'No se evaluó el impacto en otros lotes.', { start: 57, end: 96 }],
    ['other spaces and line breaks', 'P001', 'cámara   2.  No se evaluó el\nimpacto', { start: 47, end: 80 }],
    ['ASCII quotes and dashes for typographic ones', 'P002', 'El operario "olvidó" registrar la limpieza - según', { start: 0, end: 50 }],
    ['other case', 'P003', 'THE CAPA PLAN LISTS A SINGLE corrective action', { start: 0, end: 46 }],
    ['composed letters, runs of spaces and guillemets in the passage', 'P004', 'Café con "leche" templada', { start: 0, end: 29 }],
  ])('verifies %s, with offsets in the raw content', (_name, ref, quote, match) => {
    expect(verifyCitation(PASSAGES, ref, quote, identityPseudonymizer)).toEqual({ verified: true, match, reason: null });
  });

  it('points into the stored content as it is: the slice is the raw text', () => {
    const { match } = verifyCitation(PASSAGES, 'P004', 'Café con "leche" templada', identityPseudonymizer);
    expect(CONTENTS[3]!.slice(match!.start, match!.end)).toBe('Café   con  «leche» templada');
  });

  it.each([
    ['a handle that is not in the snapshot', 'P009', 'No se evaluó el impacto en otros lotes.', 'unknown_ref'],
    ['a quote of three words', 'P003', 'corrective action printer', 'too_short'],
    ['four words under 20 characters', 'P001', 'en la cámara 2.', 'too_short'],
    ['two words padded with a dash and dots', 'P005', 'Investigación pendiente — ...', 'too_short'],
    ['a quote that only exists in another passage', 'P001', 'The CAPA plan lists a single corrective action', 'not_found'],
    ['a paraphrase', 'P001', 'No se evaluó el impacto sobre los demás lotes.', 'not_found'],
  ])('refuses %s', (_name, ref, quote, reason) => {
    expect(verifyCitation(PASSAGES, ref, quote, identityPseudonymizer)).toEqual({ verified: false, match: null, reason });
  });

  it.each([
    ['its first word cut', 'The cleaning was inadequate for the equipment in line 2.', 'adequate for the equipment in line 2'],
    ['its last word cut', 'No impact on the other batches was demonstrated.', 'No impact on the other batch'],
    ['a figure cut at its first digit', 'Se midieron 125 mg de impureza en el lote 7.', '25 mg de impureza en el lote 7'],
    ['a figure cut at its decimals', 'Se midieron 1,25 mg de impureza en el lote 7.', '25 mg de impureza en el lote 7'],
    ['a figure cut before its decimals', 'La temperatura máxima registrada fue 8.5 °C.', 'La temperatura máxima registrada fue 8'],
  ])('refuses a quote with %s', (_name, content, quote) => {
    expect(verifyCitation(citable([content]), 'P001', quote, identityPseudonymizer)).toEqual({ verified: false, match: null, reason: 'not_found' });
  });

  it('takes a later whole occurrence when an earlier one is inside a word, and points at it', () => {
    const content = 'Es inaceptable para el lote 7. Resulta aceptable para el lote 7.';
    const { verified, match } = verifyCitation(citable([content]), 'P001', 'aceptable para el lote 7', identityPseudonymizer);
    expect(verified).toBe(true);
    expect(match).toEqual({ start: 39, end: 63 });
  });

  it.each([
    ['punctuation and an underscore', 'Nota (QA_revisado por el turno de noche): correcto.', 'revisado por el turno de noche'],
    ['a sentence that ends in a figure', 'Se retuvieron las cajas del lote 7. Nada más.', 'Se retuvieron las cajas del lote 7'],
    ['the start and the end of the passage', 'la limpieza no se registró', 'la limpieza no se registró'],
  ])('takes for a boundary %s', (_name, content, quote) => {
    expect(verifyCitation(citable([content]), 'P001', quote, identityPseudonymizer).verified).toBe(true);
  });

  it('takes a minus sign for a hyphen, as the terms do', () => {
    expect(verifyCitation(citable(['La cámara bajó a −5 °C durante la noche.']), 'P001', 'bajó a -5 °C durante la noche', identityPseudonymizer).verified).toBe(true);
  });

  it('compares where the model read, and locates the restored quote in clear', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const passages = citable(CONTENTS, p);
    // The gateway restored the term the model wrote as «[[TERM-001]]».
    expect(verifyCitation(passages, 'P002', 'según el informe de Acme Pharma.', p)).toEqual({ verified: true, match: { start: 45, end: 77 }, reason: null });
    // A marker that survives the restorer was not among the texts sent: as text, it is not in the passage.
    expect(verifyCitation(passages, 'P002', 'según el informe de [[TERM-001]].', p)).toMatchObject({ verified: false, reason: 'not_found' });
  });

  it('counts a marker as one word: a four-word term is one', () => {
    const p = createPseudonymizer(['Laboratorio Central de Calidad']);
    const passages = citable(['Informe del Laboratorio Central de Calidad sobre el lote.'], p);
    expect(verifyCitation(citable(['Informe del Laboratorio Central de Calidad sobre el lote.']), 'P001', 'del Laboratorio Central de Calidad', identityPseudonymizer).verified).toBe(true);
    expect(verifyCitation(passages, 'P001', 'del Laboratorio Central de Calidad', p)).toMatchObject({ verified: false, reason: 'too_short' });
  });

  it('never takes a literal marker of the passage for the term it would name', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    // The document itself contains the text «[[TERM-001]]»; the model claims it stands for the term.
    const passages = citable(['El proveedor [[TERM-001]] retuvo el lote 117 en cuarentena.'], p);
    expect(verifyCitation(passages, 'P001', 'El proveedor Acme Pharma retuvo el lote 117', p)).toMatchObject({ verified: false, reason: 'not_found' });
    // Quoting the literal text as it is still holds, in clear too.
    expect(verifyCitation(passages, 'P001', 'El proveedor [[TERM-001]] retuvo el lote 117', p)).toEqual({ verified: true, match: { start: 0, end: 44 }, reason: null });
  });

  it.each([
    ['in lowercase', '[[term-001]]'],
    ['with a non-breaking hyphen (U+2011)', '[[TERM‑001]]'],
    ['with an em dash and mixed case', '[[Term—001]]'],
  ])('never takes a literal marker %s for the term, and downgrades the claim', (_name, literal) => {
    const p = createPseudonymizer(['Acme Pharma']);
    // Compared ignoring case and dashes, each of these would equal the term's marker if left as it is.
    const passages = citable([`El proveedor ${literal} retuvo el lote 117 en cuarentena.`], p);
    expect(verifyCitation(passages, 'P001', 'El proveedor Acme Pharma retuvo el lote 117', p)).toMatchObject({ verified: false, reason: 'not_found' });
    const claim = { id: 'c01', kind: 'gap' as const, severity: 'high' as const, statement: 'El proveedor retuvo el lote.', citations: [{ ref: 'P001', quote: 'El proveedor Acme Pharma retuvo el lote 117' }], ruleRef: null };
    const v = applyVerification(output({ impact: { status: 'assessed', claims: [claim] } }), passages, [], p, 'es');
    expect(v.findings[0]).toMatchObject({ support: 'insufficient_evidence', downgraded: true });
    expect(v.sections.find((s) => s.section === 'impact')!.status).toBe('insufficient_evidence');
  });

  it('checks a term cut between chunks against what was sent, and gives no clear offsets across the cut', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const contents = ['Informe del proveedor Acme', 'Pharma sobre el lote 117 retenido en cuarentena.'];
    const sent = p.forwardSequence(contents);
    const passages = contents.map((content, i) => ({ handle: `P00${i + 1}`, content, sent: sent[i]! }));
    expect(verifyCitation(passages, 'P002', 'Acme Pharma sobre el lote 117 retenido', p)).toEqual({ verified: true, match: null, reason: null });
    expect(verifyCitation(passages, 'P002', 'sobre el lote 117 retenido en cuarentena', p)).toEqual({ verified: true, match: { start: 7, end: 47 }, reason: null });
    // «Pharma» alone was not sent: the model never read it.
    expect(verifyCitation(passages, 'P002', 'Pharma sobre el lote 117 retenido', p)).toMatchObject({ verified: false, reason: 'not_found' });
  });

  it('normalizes NFC, white space, quotes and dashes, and keeps case', () => {
    expect(normalize('  Café «A» ‘b’ – c—d‑e \n')).toBe('Café "A" \'b\' - c-d-e');
  });
});

const failed = (r: Omit<RuleResult, 'blocking' | 'severity' | 'findingType' | 'messageKey' | 'outcome'> & { blocking?: boolean }): RuleResult =>
  ruleResult.parse({ outcome: 'failed', blocking: false, severity: 'high', findingType: 'gap', messageKey: `cases.rules.${r.ruleId}.failed`, ...r });

const output = (sections: Partial<EvaluationOutputV1['sections']>, language: 'es' | 'en' = 'es'): EvaluationOutputV1 =>
  evaluationOutputV1.parse({
    language,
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
const verify = (o: EvaluationOutputV1, rules: RuleResult[] = []) => applyVerification(o, PASSAGES, rules, identityPseudonymizer, 'es');

describe('applyVerification', () => {
  it('keeps a claim supported when one of its two citations holds', () => {
    const v = verify(output({ impact: { status: 'assessed', claims: [claim('c01', [BAD, GOOD])] } }));
    expect(v.findings).toHaveLength(1);
    expect(v.findings[0]).toMatchObject({ origin: 'model', section: 'impact', support: 'supported', downgraded: false, aiGenerated: true });
    expect(v.findings[0]!.citations.map((c) => c.verified)).toEqual([false, true]);
    expect(v.findings[0]!.citations[1]!.match).toEqual({ start: 57, end: 96 });
    expect(v.sections.find((s) => s.section === 'impact')).toEqual({ section: 'impact', status: 'assessed', value: null });
    expect(v.counts).toEqual({ claims: 1, citations: 2, verifiedCitations: 1, downgradedClaims: 0, ruleFindings: 0 });
  });

  it('downgrades a claim without a verified citation and keeps its statement', () => {
    const v = verify(output({ impact: { status: 'assessed', claims: [claim('c01', [BAD]), claim('c02', [GOOD])] } }));
    expect(v.findings[0]).toMatchObject({ statement: 'Afirmación c01', support: 'insufficient_evidence', downgraded: true, claimId: 'c01' });
    expect(v.findings[1]).toMatchObject({ support: 'supported', downgraded: false });
    expect(v.counts.downgradedClaims).toBe(1);
  });

  it('turns a section left without support into insufficient evidence and nulls its value', () => {
    const v = verify(
      output({
        classification: { status: 'assessed', proposed: 'minor', claims: [claim('c01', [BAD])] },
        rootCause: { status: 'assessed', strength: 'supported', claims: [] },
        capa: { status: 'assessed', adequacy: 'adequate', claims: [claim('c02', [GOOD])] },
        recommendation: { status: 'assessed', proposal: 'complete_for_qa_decision', claims: [claim('c03', [{ ref: 'P404', quote: GOOD.quote }])] },
      }),
    );
    const section = (name: string) => v.sections.find((s) => s.section === name);
    expect(section('classification')).toEqual({ section: 'classification', status: 'insufficient_evidence', value: null });
    expect(section('root_cause')).toEqual({ section: 'root_cause', status: 'insufficient_evidence', value: null });
    expect(section('capa')).toEqual({ section: 'capa', status: 'assessed', value: 'adequate' });
    expect(section('recommendation')).toEqual({ section: 'recommendation', status: 'insufficient_evidence', value: null });
    expect(v.findings).toHaveLength(3);
  });

  it('degrades a whole section whose only quote is two words padded with punctuation', () => {
    const v = verify(output({ rootCause: { status: 'assessed', strength: 'weak', claims: [claim('c01', [{ ref: 'P005', quote: 'Investigación pendiente — ...' }])] } }));
    expect(v.findings[0]).toMatchObject({ support: 'insufficient_evidence', downgraded: true });
    expect(v.findings[0]!.citations[0]).toMatchObject({ verified: false, match: null });
    expect(v.sections.find((s) => s.section === 'root_cause')).toEqual({ section: 'root_cause', status: 'insufficient_evidence', value: null });
  });

  it('gives no value to a section the model itself left without evidence, even with a supported claim', () => {
    const v = verify(output({ classification: { status: 'insufficient_evidence', proposed: 'major', claims: [claim('c01', [GOOD])] } }));
    expect(v.sections[0]).toEqual({ section: 'classification', status: 'insufficient_evidence', value: null });
    expect(v.findings[0]!.support).toBe('supported');
  });

  it('numbers claims again in output order, so repeated ids do not matter', () => {
    const v = verify(output({ impact: { status: 'assessed', claims: [claim('c07', [GOOD]), claim('c07', [GOOD])] }, capa: { status: 'assessed', adequacy: null, claims: [claim('c01', [GOOD])] } }));
    expect(v.findings.map((f) => [f.section, f.claimId])).toEqual([
      ['impact', 'c01'],
      ['impact', 'c02'],
      ['capa', 'c03'],
    ]);
  });

  it.each([
    ['a failed rule of high severity', 'complete_for_qa_decision', [failed({ ruleId: 'market_action', target: 'product.batches[0].status', params: { status: 'released' } })], [], true],
    ['its own supported claim of high severity', 'complete_for_qa_decision', [], [claim('c02', [GOOD])], true],
    ['only a high claim without a verified quote', 'complete_for_qa_decision', [], [claim('c02', [BAD])], false],
    ['nothing of high severity', 'complete_for_qa_decision', [failed({ ruleId: 'investigation_duration', severity: 'low', target: null, params: { from: '2026-08-14', to: '2026-09-30', days: 47, maxDays: 30 } } as never)], [], false],
    ['a failed rule, but a proposal that asks for more', 'needs_more_information', [failed({ ruleId: 'market_action', target: 'product.batches[0].status', params: { status: 'released' } })], [], false],
  ] as const)('says whether the recommendation conflicts with %s, and keeps its value', (_name, proposal, rules, impact, conflict) => {
    const low = { ...claim('c01', [GOOD]), severity: 'low' as const };
    const v = verify(output({ recommendation: { status: 'assessed', proposal, claims: [low] }, impact: { status: 'assessed', claims: [...impact] } }), [...rules]);
    expect(v.sections.find((s) => s.section === 'recommendation')!.value).toBe(proposal);
    expect(recommendationConflict(v.sections, v.findings)).toBe(conflict);
  });

  it('refuses an answer in another language than the case', () => {
    expect(() => verify(output({}, 'en'))).toThrow(expect.objectContaining({ code: 'language_mismatch' }) as Error);
  });

  it('copies each failed rule as a finding of origin rule, first and without the model', () => {
    const rules = [
      ruleResult.parse({ ruleId: 'deviation_report', outcome: 'passed', blocking: true, severity: 'high', findingType: 'missing_evidence', target: null, messageKey: 'cases.rules.deviation_report.passed', params: {} }),
      failed({ ruleId: 'market_action', target: 'product.batches[0].status', params: { status: 'released' } }),
      failed({ ruleId: 'investigation_duration', severity: 'low', target: null, params: { from: '2026-08-14', to: '2026-09-30', days: 47, maxDays: 30 } } as never),
    ];
    const v = verify(output({ missingEvidence: { claims: [{ ...claim('c01', [GOOD]), ruleRef: 'market_action' }] } }), rules);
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