import { RULE_META, type RuleResult } from '@mezq/contracts/cases';
import type { EvaluationOutputV1 } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { runProblem } from './integrity.ts';
import { resultRows, resultSha256, type StoredResult } from './result.ts';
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
const changed = (table: 'findings' | 'citations', index: number, change: Row): Stored => {
  const s = stored();
  return { ...s, [table]: (s[table] as readonly Row[]).map((r, i) => (i === index ? { ...r, ...change } : r)) };
};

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

  it.each<[string, () => Stored]>([
    ['another statement', () => changed('findings', 1, { statement: 'El defecto se vio después de liberar.' })],
    ['a lower severity', () => changed('findings', 1, { severity: 'low' })],
    ['a claim passed for a rule', () => changed('findings', 1, { origin: 'rule', ai_generated: false })],
    ['another id, which the decisions name', () => changed('findings', 1, { id: 'another' })],
    ['a downgraded claim passed for a supported one', () => changed('findings', 2, { downgraded: false, support: 'supported' })],
    ['a finding left out', () => ({ ...stored(), findings: stored().findings.slice(0, 2) })],
    ['another quote', () => changed('citations', 0, { quote: 'se detectan 12 cajas con el lote correcto' })],
    ['a quote moved to another passage', () => changed('citations', 0, { passage_id: 'p1' })],
    // The claim stands on its other quote, so nothing else would tell.
    ['a refused quote of a supported claim passed for verified', () => changed('citations', 1, { verified: true, passage_id: 'p2', match_start: 0, match_end: 40 })],
    ['a verified quote passed for refused', () => changed('citations', 0, { verified: false, match_start: null, match_end: null })],
    ['a match on another stretch', () => changed('citations', 0, { match_start: 0, match_end: 41 })],
    ['a citation left out', () => ({ ...stored(), citations: stored().citations.slice(1) })],
    ['a section that no longer abstains', () => ({ ...stored(), run: { ...stored().run, sections: (stored().run.sections as unknown as Row[]).map((s) => (s.section === 'impact' ? { ...s, status: 'assessed' } : s)) as never } })],
    ['another output', () => ({ ...stored(), run: { ...stored().run, output: { ...OUTPUT, questions: [] } } })],
    ['a result completed before it had a hash', () => ({ ...stored(), run: { ...stored().run, result_sha256: null } })],
  ])('does not with %s', (_, build) => {
    expect(problem(build())).not.toBeNull();
  });
});
