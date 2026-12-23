import { RULE_META, type RuleResult } from '@mezq/contracts/cases';
import type { EvaluationOutputV1 } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { outputProblem, type StoredEvaluation } from './integrity.ts';
import { applyVerification } from './verify.ts';

// What people read of an evaluation against the output its hash covers (EVL-D12): the rows the run
// itself would write, and each way of changing one.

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

/** The rows a run writes for OUTPUT (jobs.ts), from the verification it makes. */
function stored(): StoredEvaluation {
  const verification = applyVerification({ output: OUTPUT, written: OUTPUT }, PASSAGES, [RULE], 'es');
  return {
    run: { output: OUTPUT, output_sha256: sha256Hex(canonicalJson(OUTPUT)), sections: verification.sections },
    failedRules: [RULE],
    pseudonymized: false,
    findings: verification.findings.map((f) => ({
      id: `f${f.ordinal}`,
      ordinal: f.ordinal,
      origin: f.origin,
      section: f.section,
      kind: f.kind,
      severity: f.severity,
      statement: f.statement,
      message_key: f.messageKey,
      params: f.params as never,
      support: f.support,
      downgraded: f.downgraded,
      rule_id: f.ruleRef?.ruleId ?? null,
      rule_target: f.ruleRef?.target ?? null,
      ai_generated: f.aiGenerated,
      claim_id: f.claimId,
    })),
    citations: verification.findings.flatMap((f) =>
      f.citations.map((c, i) => ({ finding_id: `f${f.ordinal}`, ordinal: i + 1, passage_handle: c.ref, passage_id: PASSAGES.find((p) => p.handle === c.ref)?.id ?? null, quote: c.quote, verified: c.verified, match_start: c.match?.start ?? null, match_end: c.match?.end ?? null })),
    ),
    passages: PASSAGES,
  };
}
type Row = Record<string, unknown>;
const changed = (table: 'findings' | 'citations', index: number, change: Row): StoredEvaluation => {
  const s = stored();
  return { ...s, [table]: (s[table] as readonly Row[]).map((r, i) => (i === index ? { ...r, ...change } : r)) };
};

describe('a completed run against its output', () => {
  it('stands as the run wrote it, with a rule, a verified claim and a downgraded one', () => {
    const s = stored();
    expect(s.findings.map((f) => [f.origin, f.downgraded])).toEqual([['rule', false], ['model', false], ['model', true]]);
    expect(s.citations.map((c) => c.verified)).toEqual([true, false, false]);
    expect(outputProblem(s)).toBeNull();
  });

  it.each<[string, () => StoredEvaluation]>([
    ['another statement', () => changed('findings', 1, { statement: 'El defecto se vio después de liberar.' })],
    ['a lower severity', () => changed('findings', 1, { severity: 'low' })],
    ['another type', () => changed('findings', 1, { kind: 'observation' })],
    ['another section', () => changed('findings', 1, { section: 'capa' })],
    ['a claim passed for a rule', () => changed('findings', 1, { origin: 'rule', ai_generated: false })],
    ['a rule’s severity', () => changed('findings', 0, { severity: 'low' })],
    ['a rule’s target', () => changed('findings', 0, { rule_target: 'capa.actions' })],
    ['a downgraded claim passed for a supported one', () => changed('findings', 2, { downgraded: false, support: 'supported' })],
    ['a supported claim downgraded', () => changed('findings', 1, { downgraded: true, support: 'insufficient_evidence' })],
    ['a finding left out', () => ({ ...stored(), findings: stored().findings.slice(0, 2) })],
    ['the rule’s finding without its failed rule', () => ({ ...stored(), failedRules: [] })],
    ['another quote', () => changed('citations', 0, { quote: 'se detectan 12 cajas con el lote correcto' })],
    ['a quote moved to another passage', () => changed('citations', 0, { passage_id: 'p1' })],
    ['a quote of no passage passed for verified', () => changed('citations', 1, { verified: true })],
    ['a quote that is not there passed for verified', () => changed('citations', 2, { verified: true })],
    ['a match on another stretch', () => changed('citations', 0, { match_start: 0, match_end: 41 })],
    ['a passage with another text', () => ({ ...stored(), passages: PASSAGES.map((p) => ({ ...p, content: p.content.replace('12 cajas', '2 cajas') })) })],
    ['a citation left out', () => ({ ...stored(), citations: stored().citations.slice(1) })],
    ['a section that no longer abstains', () => ({ ...stored(), run: { ...stored().run, sections: (stored().run.sections as unknown as Row[]).map((s) => (s.section === 'impact' ? { ...s, status: 'assessed' } : s)) as never } })],
    ['another proposal', () => ({ ...stored(), run: { ...stored().run, sections: (stored().run.sections as unknown as Row[]).map((s) => (s.section === 'classification' ? { ...s, value: 'critical' } : s)) as never } })],
    ['an output changed with its findings', () => ({ ...stored(), run: { ...stored().run, output: { ...OUTPUT, questions: [] } } })],
  ])('does not with %s', (_, build) => {
    expect(outputProblem(build())).not.toBeNull();
  });

  it('takes a verified quote with no place in clear only when terms were replaced', () => {
    const unplaced = changed('citations', 0, { match_start: null, match_end: null });
    expect(outputProblem(unplaced)).not.toBeNull();
    expect(outputProblem({ ...unplaced, pseudonymized: true })).toBeNull();
  });
});
