import { RULE_META, type RuleResult } from '@mezq/contracts/cases';
import type { EvaluationOutputV1 } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { runProblem } from './integrity.ts';
import { resultRows, resultSha256, type StoredResult } from './result.ts';
import { EvaluationIntegrityError, linkedDocumentsOf, storedResultOf } from './stored.ts';
import { applyVerification } from './verify.ts';

// What people read of an evaluation against its hashes (EVL-D12): the rows the run itself writes, and
// each way of changing one.

const DOCUMENT = 'Durante el turno de mañana se detectan 12 cajas con el lote ilegible en la línea 2.';
const PASSAGES = [
  { id: 'p1', handle: 'P001', content: 'Etiqueta de caja con el lote mal impreso', sent: 'Etiqueta de caja con el lote mal impreso' },
  { id: 'p2', handle: 'P002', content: DOCUMENT, sent: DOCUMENT },
];
const claim = (id: string, statement: string, ...citations: { ref: string; quote: string }[]) => ({ id, kind: 'gap' as const, severity: 'high' as const, statement, citations, ruleRef: null });
const OUTPUT: EvaluationOutputV1 = {
  language: 'es',
  sections: {
    classification: { status: 'assessed', proposed: 'minor', claims: [claim('c01', 'El defecto se vio antes de liberar.', { ref: 'P002', quote: 'se detectan 12 cajas con el lote ilegible' }, { ref: 'P404', quote: 'una cita que no está en ningún pasaje' })] },
    impact: { status: 'assessed', claims: [claim('c01', 'El impacto en otros lotes no está descartado.', { ref: 'P002', quote: 'el cabezal se cambió en todos los equipos' })] },
    missingEvidence: { claims: [] },
    contradictions: { claims: [] },
    rootCause: { status: 'insufficient_evidence', strength: null, claims: [] },
    capa: { status: 'insufficient_evidence', adequacy: null, claims: [] },
    effectiveness: { status: 'insufficient_evidence', claims: [] },
    recommendation: { status: 'insufficient_evidence', proposal: null, claims: [] },
  },
  questions: ['¿Se revisaron los lotes fabricados con el mismo cabezal?'],
};
const RULE: RuleResult = { ruleId: 'capa_effectiveness', outcome: 'failed', ...RULE_META.capa_effectiveness, target: 'capa.effectiveness', messageKey: 'cases.rules.capa_effectiveness.failed', params: {} };

type Stored = StoredResult & { run: Parameters<typeof runProblem>[0] };

/** A completed run as completeRun stores it, from the verification it makes. */
function stored(output: EvaluationOutputV1 = OUTPUT, passages: typeof PASSAGES = PASSAGES): Stored {
  const verification = applyVerification({ output, written: output }, passages, [RULE], 'es');
  const result = resultRows(verification, new Map(passages.map((p) => [p.handle, p.id])));
  return { ...result, run: { output, output_sha256: sha256Hex(canonicalJson(output)), sections: verification.sections, result_sha256: resultSha256(result) } };
}
const problem = (s: Stored) => runProblem(s.run, s.findings, s.citations);
type Row = Record<string, unknown>;
/** A change of one row, or of the run, of the very rows it is given: made on another `stored()`, their new ids alone would tell. */
const row = (table: 'findings' | 'citations', index: number, change: Row) => (s: Stored): Stored => ({ ...s, [table]: (s[table] as readonly Row[]).map((r, i) => (i === index ? { ...r, ...change } : r)) });
const run = (change: Row) => (s: Stored): Stored => ({ ...s, run: { ...s.run, ...change } });

describe('a completed run against its hashes', () => {
  it('stands as the run wrote it, whatever the order its rows are read in', () => {
    const s = stored();
    expect(s.findings.map((f) => [f.origin, f.downgraded])).toEqual([['rule', false], ['model', false], ['model', true]]);
    expect(s.citations.map((c) => c.verified)).toEqual([true, false, false]);
    expect(problem(s)).toBeNull();
    expect(problem({ ...s, findings: s.findings.toReversed(), citations: s.citations.toReversed() })).toBeNull();
  });

  it.each(["'", '\u2019', '\u02BC'])('stands with a quote verification matched to an apostrophe written as %j in the document', (apostrophe) => {
    const content = `The operator${apostrophe}s record of the cleaning step was not signed on the day.`;
    const quoted = { ...OUTPUT.sections, classification: { ...OUTPUT.sections.classification, claims: [claim('c01', 'Falta la firma.', { ref: 'P002', quote: "The operator's record of the cleaning step was not signed" })] } };
    const s = stored({ ...OUTPUT, sections: quoted }, PASSAGES.map((p) => (p.id === 'p2' ? { ...p, content, sent: content } : p)));
    expect(s.citations[0]?.verified).toBe(true);
    expect(problem(s)).toBeNull();
  });

  it.each<[string, (s: Stored) => Stored]>([
    ['another statement', row('findings', 1, { statement: 'El defecto se vio después de liberar.' })],
    ['a lower severity', row('findings', 1, { severity: 'low' })],
    ['a claim passed for a rule', row('findings', 1, { origin: 'rule', ai_generated: false })],
    ['another id, which the decisions name', row('findings', 1, { id: 'another' })],
    ['a downgraded claim passed for a supported one', row('findings', 2, { downgraded: false, support: 'supported' })],
    ['a finding left out', (s) => ({ ...s, findings: s.findings.slice(0, 2) })],
    ['another quote', row('citations', 0, { quote: 'se detectan 12 cajas con el lote correcto' })],
    ['a quote moved to another passage', row('citations', 0, { passage_id: 'p1' })],
    // The claim stands on its other quote, so nothing else would tell.
    ['a refused quote of a supported claim passed for verified', row('citations', 1, { verified: true, passage_id: 'p2', match_start: 0, match_end: 40 })],
    ['a verified quote passed for refused', row('citations', 0, { verified: false, match_start: null, match_end: null })],
    ['a match on another stretch', row('citations', 0, { match_start: 0, match_end: 41 })],
    ['a citation left out', (s) => ({ ...s, citations: s.citations.slice(1) })],
    ['a section that no longer abstains', (s) => run({ sections: (s.run.sections as unknown as Row[]).map((x) => (x.section === 'impact' ? { ...x, status: 'assessed' } : x)) })(s)],
    ['another output', run({ output: { ...OUTPUT, questions: [] } })],
    ['a result completed before it had a hash', run({ result_sha256: null })],
  ])('does not with %s', (_, change) => {
    const s = stored();
    expect(problem(s)).toBeNull();
    expect(problem(change(s))).not.toBeNull();
  });

  it.each<[string, unknown, unknown]>([
    ['a null section', [null], OUTPUT],
    ['a section of none', [{ section: 'everything', status: null, value: null }], OUTPUT],
    ['a section without its value', [{ section: 'capa', status: 'assessed' }], OUTPUT],
    ['no sections', null, OUTPUT],
    ['an empty output', [], {}],
    ['a question that is no text', [], { questions: [null] }],
  ])('cannot be read with %s', (_, sections, output) => {
    expect(() => storedResultOf('e1', { state: 'completed', sections, output } as never)).toThrow(EvaluationIntegrityError);
    expect(storedResultOf('e1', { state: 'failed', sections: null, output: null })).toEqual({ sections: [], questions: [] });
  });

  it.each(['documentId', 'versionId'])('cannot be read with a linked document whose %s is no id: it would reach a query as one', (field) => {
    const linked = { documentId: '0b2a4b1c-6a0e-4c36-9d3e-2f1f5f3f7a10', versionId: '0b2a4b1c-6a0e-4c36-9d3e-2f1f5f3f7a11' };
    expect(linkedDocumentsOf('e1', { sources: { documents: [linked] } })).toEqual([linked]);
    expect(() => linkedDocumentsOf('e1', { sources: { documents: [{ ...linked, [field]: 'x' }] } })).toThrow(EvaluationIntegrityError);
  });
});
