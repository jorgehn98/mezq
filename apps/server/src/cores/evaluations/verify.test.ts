import { ruleResult, type RuleResult } from '@mezq/contracts/cases';
import { evaluationOutputV1, type EvaluationOutputV1 } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import { createPseudonymizer, identityPseudonymizer, type Protector } from '../ai/index.ts';
import { applyVerification, normalize, recommendationConflict, verifyCitation, type CitablePassage } from './verify.ts';

/** Passages as the context sends them: `sent` is the content through `forward`. */
const citable = (contents: string[], p: Protector = identityPseudonymizer): CitablePassage[] =>
  contents.map((content, i) => ({ handle: `P${String(i + 1).padStart(3, '0')}`, content, sent: p.forward(content) }));

/** A quote as the gateway hands it over: checked as the model wrote it, shown with its terms back. */
const asModel = (p: ReturnType<typeof createPseudonymizer>, passages: CitablePassage[], ref: string, written: string) => verifyCitation(passages, ref, written, p.restorer(passages.map((x) => x.sent)).reverse(written));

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
    ['a first letter in the other case', 'P003', 'the CAPA plan lists a single corrective action', { start: 0, end: 46 }],
    ['a first letter in the other case mid sentence', 'P002', 'Registrar la limpieza — según el informe', { start: 21, end: 61 }],
    ['composed letters, runs of spaces and guillemets in the passage', 'P004', 'Café con "leche" templada', { start: 0, end: 29 }],
  ])('verifies %s, with offsets in the raw content', (_name, ref, quote, match) => {
    expect(verifyCitation(PASSAGES, ref, quote)).toEqual({ verified: true, match, reason: null });
  });

  it('points into the stored content as it is: the slice is the raw text', () => {
    const { match } = verifyCitation(PASSAGES, 'P004', 'Café con "leche" templada');
    expect(CONTENTS[3]!.slice(match!.start, match!.end)).toBe('Café   con  «leche» templada');
  });

  it.each([
    ['a handle that is not in the snapshot', 'P009', 'No se evaluó el impacto en otros lotes.', 'unknown_ref'],
    ['a quote of three words', 'P003', 'corrective action printer', 'too_short'],
    ['four words under 20 characters', 'P001', 'en la cámara 2.', 'too_short'],
    ['two words padded with a dash and dots', 'P005', 'Investigación pendiente — ...', 'too_short'],
    ['a quote that only exists in another passage', 'P001', 'The CAPA plan lists a single corrective action', 'not_found'],
    ['another case', 'P003', 'THE CAPA PLAN LISTS A SINGLE corrective action', 'not_found'],
    ['a missing accent', 'P001', 'No se evaluo el impacto en otros lotes.', 'not_found'],
    ['a paraphrase', 'P001', 'No se evaluó el impacto sobre los demás lotes.', 'not_found'],
  ])('refuses %s', (_name, ref, quote, reason) => {
    expect(verifyCitation(PASSAGES, ref, quote)).toEqual({ verified: false, match: null, reason });
  });

  it.each([
    ['its first word cut', 'The cleaning was inadequate for the equipment in line 2.', 'adequate for the equipment in line 2'],
    ['its last word cut', 'No impact on the other batches was demonstrated.', 'No impact on the other batch'],
    ['a figure cut at its first digit', 'Se midieron 125 mg de impureza en el lote 7.', '25 mg de impureza en el lote 7'],
    ['a figure cut at its decimals', 'Se midieron 1,25 mg de impureza en el lote 7.', '25 mg de impureza en el lote 7'],
    ['a figure cut before its decimals', 'La temperatura máxima registrada fue 8.5 °C.', 'La temperatura máxima registrada fue 8'],
  ])('refuses a quote with %s', (_name, content, quote) => {
    expect(verifyCitation(citable([content]), 'P001', quote)).toEqual({ verified: false, match: null, reason: 'not_found' });
  });

  it('takes a later whole occurrence when an earlier one is inside a word, and points at it', () => {
    const content = 'Es inaceptable para el lote 7. Resulta aceptable para el lote 7.';
    const { verified, match } = verifyCitation(citable([content]), 'P001', 'aceptable para el lote 7');
    expect(verified).toBe(true);
    expect(match).toEqual({ start: 39, end: 63 });
  });

  it.each([
    ['brackets', 'Nota (revisado por el turno de noche): correcto.', 'revisado por el turno de noche'],
    ['quotation marks', 'Anotó «revisado por el turno de noche», sin firma.', 'revisado por el turno de noche'],
    ['single quotation marks', "Anotó 'revisado por el turno de noche', sin firma.", 'revisado por el turno de noche'],
    ['the end of a sentence before a closing mark', 'Anotó «no se revisó el turno de noche.»', 'no se revisó el turno de noche'],
    ['a sentence that ends in a figure', 'Se retuvieron las cajas del lote 7. Nada más.', 'Se retuvieron las cajas del lote 7'],
    ['the start and the end of the passage', 'la limpieza no se registró', 'la limpieza no se registró'],
  ])('takes for a boundary %s', (_name, content, quote) => {
    expect(verifyCitation(citable([content]), 'P001', quote).verified).toBe(true);
  });

  it('takes a minus sign for a hyphen, as the terms do', () => {
    expect(verifyCitation(citable(['La cámara bajó a −5 °C durante la noche.']), 'P001', 'bajó a -5 °C durante la noche').verified).toBe(true);
  });

  it('compares where the model read, and locates the restored quote in clear', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const passages = citable(CONTENTS, p);
    expect(asModel(p, passages, 'P002', 'según el informe de [[TERM-001]].')).toEqual({ verified: true, match: { start: 45, end: 77 }, reason: null });
    // The model never read the name: writing it is a guess, not a quote.
    expect(asModel(p, passages, 'P002', 'según el informe de Acme Pharma.')).toMatchObject({ verified: false, reason: 'not_found' });
    // A marker that survives the restorer was not among the texts sent: as text, it is not in the passage.
    expect(asModel(p, passages, 'P002', 'según el informe de [[TERM-002]].')).toMatchObject({ verified: false, reason: 'not_found' });
  });

  it('counts a marker as one word: a four-word term is one', () => {
    const p = createPseudonymizer(['Laboratorio Central de Calidad']);
    const passages = citable(['Informe del Laboratorio Central de Calidad sobre el lote.'], p);
    expect(verifyCitation(citable(['Informe del Laboratorio Central de Calidad sobre el lote.']), 'P001', 'del Laboratorio Central de Calidad').verified).toBe(true);
    expect(asModel(p, passages, 'P001', 'Informe del [[TERM-001]]')).toMatchObject({ verified: false, reason: 'too_short' });
  });

  it('never takes a literal marker of the passage for the term it would name', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    // The document itself contains the text «[[TERM-001]]»; the model claims it stands for the term.
    const passages = citable(['El proveedor [[TERM-001]] retuvo el lote 117 en cuarentena.'], p);
    for (const quote of ['El proveedor Acme Pharma retuvo el lote 117', 'El proveedor [[TERM-001]] retuvo el lote 117']) expect(asModel(p, passages, 'P001', quote)).toMatchObject({ verified: false, reason: 'not_found' });
    // Quoting the literal text as it was sent, escaped, still holds, in clear too.
    expect(asModel(p, passages, 'P001', 'El proveedor [[TERM-ESC-001]] retuvo el lote 117')).toEqual({ verified: true, match: { start: 0, end: 44 }, reason: null });
  });

  it.each([
    ['in lowercase', '[[term-001]]'],
    ['with a non-breaking hyphen (U+2011)', '[[TERM‑001]]'],
    ['with an em dash and mixed case', '[[Term—001]]'],
  ])('never takes a literal marker %s for the term, and downgrades the claim', (_name, literal) => {
    const p = createPseudonymizer(['Acme Pharma']);
    const passages = citable([`El proveedor ${literal} retuvo el lote 117 en cuarentena.`], p);
    expect(asModel(p, passages, 'P001', 'El proveedor [[TERM-001]] retuvo el lote 117')).toMatchObject({ verified: false, reason: 'not_found' });
    const claim = { id: 'c01', kind: 'gap' as const, severity: 'high' as const, statement: 'El proveedor retuvo el lote.', citations: [{ ref: 'P001', quote: 'El proveedor [[TERM-001]] retuvo el lote 117' }], ruleRef: null };
    const written = output({ impact: { status: 'assessed', claims: [claim] } });
    const restored = output({ impact: { status: 'assessed', claims: [{ ...claim, citations: [{ ref: 'P001', quote: 'El proveedor Acme Pharma retuvo el lote 117' }] }] } });
    const v = applyVerification({ output: restored, written }, passages, [], 'es');
    // Stored as it is shown: with the term.
    expect(v.findings[0]!.citations[0]).toMatchObject({ quote: 'El proveedor Acme Pharma retuvo el lote 117', verified: false });
    expect(v.findings[0]).toMatchObject({ support: 'insufficient_evidence', downgraded: true });
    expect(v.sections.find((s) => s.section === 'impact')!.status).toBe('insufficient_evidence');
  });

  it('checks a term cut between chunks against what was sent, and gives no clear offsets across the cut', () => {
    const p = createPseudonymizer(['Acme Pharma']);
    const contents = ['Informe del proveedor Acme', 'Pharma sobre el lote 117 retenido en cuarentena.'];
    const sent = p.forwardSequence(contents);
    const passages = contents.map((content, i) => ({ handle: `P00${i + 1}`, content, sent: sent[i]! }));
    expect(asModel(p, passages, 'P002', '[[TERM-001]] sobre el lote 117 retenido')).toEqual({ verified: true, match: null, reason: null });
    expect(asModel(p, passages, 'P002', 'sobre el lote 117 retenido en cuarentena')).toEqual({ verified: true, match: { start: 7, end: 47 }, reason: null });
    // «Pharma» alone was not sent: the model never read it.
    expect(asModel(p, passages, 'P002', 'Pharma sobre el lote 117 retenido')).toMatchObject({ verified: false, reason: 'not_found' });
  });

  it('never takes for a quote a name the model added beside a marker, though restoring them makes a listed name', () => {
    const p = createPseudonymizer(['Ana García', 'García López']);
    const passages = citable(['García López firmó el registro de lote.'], p);
    expect(passages[0]!.sent).toBe('[[TERM-001]] firmó el registro de lote.');
    // Restored it reads «Ana García López…», which pseudonymized again would be the passage's own text.
    expect(asModel(p, passages, 'P001', 'Ana [[TERM-001]] firmó el registro de lote.')).toEqual({ verified: false, match: null, reason: 'not_found' });
    expect(asModel(p, passages, 'P001', '[[TERM-001]] firmó el registro de lote.')).toEqual({ verified: true, match: { start: 0, end: 39 }, reason: null });
  });

  it('verifies a literal quote across terms that overlap, whatever restoring it gives', () => {
    const p = createPseudonymizer(['García López', 'María García', 'Ana García']);
    const passages = citable(['La desviación la firmó Ana María García López sin fecha.'], p);
    expect(passages[0]!.sent).toBe('La desviación la firmó Ana [[TERM-001]] sin fecha.');
    // The span is restored as its longest term, which is not the passage's text: no place to show.
    expect(asModel(p, passages, 'P001', 'la firmó Ana [[TERM-001]] sin fecha.')).toEqual({ verified: true, match: null, reason: null });
  });

  it.each([
    ['its sign cut', 'El congelador estuvo a -20 °C durante la noche.', '20 °C durante la noche.'],
    ['its minus sign (U+2212) cut', 'La temperatura fue de −20 °C durante toda la noche.', '20 °C durante toda la noche'],
    ['its tolerance sign cut', 'El peso varió ±5 mg entre las dos pesadas.', '5 mg entre las dos pesadas'],
    ['its thousands cut', 'Se midieron 1 250 mg de impureza en el lote 7.', '250 mg de impureza en el lote 7'],
    ['its thousands cut by a non-breaking space', 'Se midieron 1\u00a0250\u00a0000 UFC de carga en la sala.', '000 UFC de carga en la sala'],
    ['its last thousands cut', 'La carga microbiana medida fue de 1 250 UFC.', 'La carga microbiana medida fue de 1'],
    ['the hour cut', 'Duró 10:30 horas en total según el registro.', '30 horas en total según el registro'],
    ['the minutes cut', 'La alarma saltó en la sala a las 10:30 horas.', 'La alarma saltó en la sala a las 10'],
    ['the start of its range cut', 'La cámara se mantiene entre 2-8 °C durante todo el año.', '8 °C durante todo el año'],
    ['its negative exponent cut', 'El nivel de esterilidad fue de 10⁻⁶ en el lote.', 'El nivel de esterilidad fue de 10'],
    ['its base cut', 'El nivel de esterilidad fue de 10⁻⁶ en todo el lote revisado.', '⁶ en todo el lote revisado'],
    ['its written exponent cut', 'El recuento viable del lote llegó a 10^2n al final.', 'El recuento viable del lote llegó a 10'],
    ['the exponent of its brackets cut', 'El recuento viable del lote llegó a (10²)³ al final.', 'El recuento viable del lote llegó a (10²)'],
    ['its number cut', 'Según [[TERM-001]] firmó el registro de lote.', '001]] firmó el registro de lote'],
    ['its name whole', 'Según [[TERM-001]] firmó el registro de lote.', ']] firmó el registro de lote'],
    ['its last bracket', 'El registro de lote lo firmó [[TERM-001]] ayer.', 'El registro de lote lo firmó [[TERM-001]'],
  ])('refuses a quote with a figure or marker that loses %s', (_name, content, quote) => {
    expect(verifyCitation(citable([content]), 'P001', quote)).toEqual({ verified: false, match: null, reason: 'not_found' });
  });

  it.each([
    ['a figure with its sign', 'El congelador estuvo a -20 °C durante la noche.', '-20 °C durante la noche.'],
    ['a figure with its thousands', 'Se midieron 1 250 mg de impureza en el lote 7.', '1 250 mg de impureza en el lote 7'],
    ['a figure after another that is no group of three', 'En la línea 2 se vieron 12 cajas sin lote legible.', '12 cajas sin lote legible'],
    ['a year before a figure', 'En agosto de 2026 125 cajas quedaron retenidas.', '125 cajas quedaron retenidas'],
  ])('verifies a quote that starts with %s', (_name, content, quote) => {
    expect(verifyCitation(citable([content]), 'P001', quote).verified).toBe(true);
  });

  it('is literal but for NFC, white space and the typographic forms of dashes, quotes and ligatures', () => {
    expect(normalize('  Cafe\u0301\u00a0«A» ‘b’ – c—d\u2011e \n')).toBe('Café "A" \'b\' - c-d-e');
    expect(normalize('Se veriﬁcó el eﬂuente a −5 °C')).toBe('Se verificó el efluente a -5 °C');
    // The Å of the SI and the letter are one character in NFC.
    expect(normalize('5 \u212b')).toBe('5 Å');
  });

  it('compares a long passage of short lines in linear time', () => {
    const content = 'Lote 7\n'.repeat(100_000);
    const started = performance.now();
    expect(verifyCitation(citable([content]), 'P001', 'una frase que no está aquí')).toMatchObject({ reason: 'not_found' });
    expect(performance.now() - started).toBeLessThan(4_000);
  });

  it('changes no other character of Unicode', () => {
    const changed: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      const c = String.fromCodePoint(code);
      if (/[\s\p{Cs}\p{M}‐‑‒–—―−“”„‟«»‘’‚‛‹›ʼﬀ-ﬆ]/u.test(c)) continue;
      if (normalize(`x${c}x`) !== `x${c.normalize('NFC')}x`) changed.push(code.toString(16));
    }
    expect(changed).toEqual([]);
  }, 30_000);

  /** Enough words around the figure or the cut for the quote to be judged by it, not by its length. */
  const frame = (x: string) => `El resultado anotado fue ${x} según el registro.`;
  it.each([
    ['5 MPa', '5 mPa'],
    ['5 MΩ', '5 mΩ'],
    ['NaOH 5 M', 'NaOH 5 m'],
    ['5 Å', '5 A'],
    ['5 MBq', '5 mBq'],
    ['№ 5', 'no 5'],
    ['12\n\n500 mg', '12 500 mg'],
    ['12\n500 mg', '12 500 mg'],
    ['10⁶ UFC', '106 UFC'],
    ['10⁻⁶ UFC', '10-6 UFC'],
    ['10₂ UFC', '102 UFC'],
    ['5½ mg', '51/2 mg'],
    ['3 m² de', '3 m2 de'],
    ['3 ㎡ de', '3 m2 de'],
    ['pH ≠ 7', 'pH = 7'],
    ['pH ≰ 7', 'pH ≤ 7'],
    ['tras 5′ de', 'tras 5″ de'],
    ["tras 5' de", 'tras 5′ de'],
    ['5 ㎍ de', '5 μg de'],
    ['１２ mg', '12 mg'],
    ['10 -5 °C', '10-5 °C'],
    ['12_3 mg', '12 3 mg'],
    ['Peña', 'Pena'],
    ['Lote ab7', 'Lote AB7'],
  ])('does not take %j for %j', (written, other) => {
    expect(verifyCitation(citable([frame(written)]), 'P001', frame(written)).verified).toBe(true);
    expect(verifyCitation(citable([frame(written)]), 'P001', frame(other))).toMatchObject({ verified: false, reason: 'not_found' });
    expect(verifyCitation(citable([frame(other)]), 'P001', frame(written))).toMatchObject({ verified: false, reason: 'not_found' });
  });

  it.each([
    // The end of the quote leaves out part of the quantity or of the word.
    ['5 × 10⁶ UFC', 'end', '5'],
    ['5 x 10^6 UFC', 'end', '5'],
    ['5·10⁶ UFC', 'end', '5'],
    ['5% de impureza', 'end', '5'],
    ['5 % de impureza', 'end', '5'],
    ['5 ‰ de sales', 'end', '5'],
    ['5 °C de más', 'end', '5'],
    ['5⁄8 de pulgada', 'end', '5'],
    ['5 / 8 muestras', 'end', '5'],
    ['5(10⁶) UFC', 'end', '5'],
    ['5 ± 2 mg', 'end', '5'],
    ['2 - 8 °C', 'end', '2'],
    ['2–8 °C', 'end', '2'],
    ['25 mg/mL', 'end', '25 mg'],
    ['25 mg / mL', 'end', '25 mg'],
    ['3 m² de suelo', 'end', '3 m'],
    ['8,5 mg', 'end', '8'],
    ['12.500 mg', 'end', '12'],
    ['S.A. sin sello', 'end', 'S'],
    // The start does.
    ['− 20 °C', 'start', '20 °C'],
    ['-20 °C', 'start', '20 °C'],
    ['≤ 0,5 % de agua', 'start', '0,5 % de agua'],
    ['<0,5 % de agua', 'start', '0,5 % de agua'],
    ['± 5 mg', 'start', '5 mg'],
    ['2 - 8 °C', 'start', '8 °C'],
    ['.5 mg', 'start', '5 mg'],
    ['0, 5 mg', 'start', '5 mg'],
    ['3 × 10⁶ UFC', 'start', '10⁶ UFC'],
    ['3 x 10 cajas', 'start', '10 cajas'],
    ['5 / 10 muestras', 'start', '10 muestras'],
    ['non-sterile', 'start', 'sterile'],
    ['no-conforme', 'start', 'conforme'],
    ['non-compliant', 'start', 'compliant'],
    ['QA_revisado', 'start', 'revisado'],
    ['l’azienda', 'start', 'azienda'],
    // A unit is not a word that starts a sentence.
    ['5 M de NaOH', 'start', 'm de NaOH'],
    ['5 MPa de presión', 'start', 'mPa de presión'],
  ])('refuses a quote of %j cut at its %s', (written, side, kept) => {
    const quote = side === 'end' ? `El resultado anotado fue ${kept}` : `${kept} según el registro.`;
    expect(verifyCitation(citable([`${frame(written)} Se repitió otra vez.`]), 'P001', side === 'end' ? quote : `${quote} Se repitió otra vez.`)).toEqual({ verified: false, match: null, reason: 'not_found' });
  });

  it('refuses the affirmative cut out of a negated verb', () => {
    expect(verifyCitation(citable(["The records show that the batch can't be released."]), 'P001', 'show that the batch can')).toMatchObject({ verified: false, reason: 'not_found' });
    expect(verifyCitation(citable(['The records show that the batch can’t be released.']), 'P001', 'show that the batch can')).toMatchObject({ verified: false, reason: 'not_found' });
  });

  it.each([
    ['another capital at its start', 'Según el turno, la cámara no se revisó en agosto.', 'La cámara no se revisó en agosto'],
    ['a line break in it', 'No se revisó la cámara\nde estabilidad en agosto.', 'No se revisó la cámara de estabilidad'],
    ['a block break in it', 'No se revisó la cámara\n\nde estabilidad en agosto.', 'No se revisó la cámara de estabilidad'],
    ['a line break before a figure', 'Se retuvieron las cajas del lote\n7 en cuarentena.', 'las cajas del lote 7 en cuarentena'],
    ['typographic quotes', 'El operario “olvidó” registrar la limpieza de hoy.', "El operario «olvidó» registrar la limpieza"],
    ['a full stop after it', 'Nadie registró la limpieza de la línea 2. Fin.', 'Nadie registró la limpieza de la línea 2'],
    ['a bracket before it', 'Limpieza (no se registró en el turno de noche) pendiente.', 'no se registró en el turno de noche'],
    ['a figure mid sentence', 'Las cajas del lote 7 quedaron retenidas en agosto.', 'cajas del lote 7 quedaron retenidas'],
    ['a figure and a comma after it', 'Se retuvo el producto del lote 7, sin etiqueta.', 'Se retuvo el producto del lote 7'],
    ['its unit left out', 'La cantidad de impureza hallada fue de 5 mg en total.', 'La cantidad de impureza hallada fue de 5'],
    ['a sign of its own', 'El congelador estuvo a −20 °C durante la noche.', '-20 °C durante la noche'],
    ['a dash of a clause beside it', 'La limpieza no se registró — según el informe — en agosto.', 'La limpieza no se registró'],
    ['a letter and its mark apart', 'La cámara no se revisó en todo agosto.', 'La ca\u0301mara no se reviso\u0301 en todo agosto'],
  ])('verifies a quote with %s', (_name, content, quote) => {
    expect(verifyCitation(citable([content]), 'P001', quote).verified).toBe(true);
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
const verify = (o: EvaluationOutputV1, rules: RuleResult[] = []) => applyVerification({ output: o, written: o }, PASSAGES, rules, 'es');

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