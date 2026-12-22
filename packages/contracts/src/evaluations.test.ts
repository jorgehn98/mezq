import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { EVALUATION_OUTPUT_JSON_SCHEMA, evaluationOutputV1 } from './evaluations.ts';

type Json = Record<string, unknown>;
const claim = (n: number, extra: Json = {}): Json => ({
  id: `c${String(n).padStart(2, '0')}`,
  kind: 'gap',
  severity: 'high',
  statement: 'The investigation does not assess the other batches.',
  citations: [{ ref: 'P001', quote: 'No investigation has been provided yet.' }],
  ruleRef: null,
  ...extra,
});
const valid = (): Json => ({
  language: 'en',
  sections: {
    classification: { status: 'assessed', proposed: 'major', claims: [claim(1)] },
    impact: { status: 'insufficient_evidence', claims: [] },
    missingEvidence: { claims: [claim(2, { kind: 'missing_evidence', ruleRef: 'investigation_present' })] },
    contradictions: { claims: [] },
    rootCause: { status: 'assessed', strength: 'weak', claims: [] },
    capa: { status: 'insufficient_evidence', adequacy: null, claims: [] },
    effectiveness: { status: 'insufficient_evidence', claims: [] },
    recommendation: { status: 'assessed', proposal: 'needs_investigation', claims: [claim(3, { kind: 'observation', severity: 'low' })] },
  },
  questions: ['Which batches were stored in the same room?'],
});
/** A copy of the valid answer with one change. */
const variant = (change: (o: Json & { sections: Record<string, Json & { claims: Json[] }> }) => void): Json => {
  const o = structuredClone(valid()) as Json & { sections: Record<string, Json & { claims: Json[] }> };
  change(o);
  return o;
};
const sections = (o: { sections: Record<string, Json> }) => o.sections;

// Each example with the verdict the specification gives it (stage E4, «Salida estructurada y citas»).
const EXAMPLES: [string, Json, boolean][] = [
  ['the valid answer', valid(), true],
  ['every section empty and every value null', variant((o) => {
    for (const s of Object.values(o.sections)) s.claims = [];
    Object.assign(o.sections.classification as Json, { proposed: null });
    Object.assign(o.sections.recommendation as Json, { proposal: null });
    Object.assign(o.sections.rootCause as Json, { strength: null });
  }), true],
  ['two citations in a claim', variant((o) => { o.sections.impact!.claims = [claim(4, { citations: [{ ref: 'P001', quote: 'x'.repeat(20) }, { ref: 'P999', quote: 'y'.repeat(240) }] })]; }), true],
  ['twenty claims in one section', variant((o) => { for (const s of Object.values(o.sections)) s.claims = []; o.sections.impact!.claims = Array.from({ length: 20 }, (_, i) => claim(i + 1)); }), true],
  ['six questions of 200 characters', variant((o) => { o.questions = Array.from({ length: 6 }, () => 'q'.repeat(200)); }), true],
  ['a statement of 400 characters', variant((o) => { o.sections.impact!.claims = [claim(5, { statement: 's'.repeat(400) })]; }), true],
  ['a field more at the top', { ...valid(), summary: 'x' }, false],
  ['a field more in a section', variant((o) => { Object.assign(o.sections.impact as Json, { proposal: 'needs_investigation' }); }), false],
  ['a field more in a claim', variant((o) => { o.sections.impact!.claims = [claim(4, { title: 'x' })]; }), false],
  ['a field more in a citation', variant((o) => { o.sections.impact!.claims = [claim(4, { citations: [{ ref: 'P001', quote: 'q'.repeat(30), page: 1 }] })]; }), false],
  ['a section missing', variant((o) => { delete sections(o).capa; }), false],
  ['a value missing (nullable, not optional)', variant((o) => { delete (o.sections.classification as Json).proposed; }), false],
  ['a status where the section has none', variant((o) => { Object.assign(o.sections.missingEvidence as Json, { status: 'assessed' }); }), false],
  ['an unknown proposal', variant((o) => { Object.assign(o.sections.recommendation as Json, { proposal: 'close_deviation' }); }), false],
  ['an unknown status', variant((o) => { Object.assign(o.sections.impact as Json, { status: 'partial' }); }), false],
  ['an unknown kind', variant((o) => { o.sections.impact!.claims = [claim(4, { kind: 'finding' })]; }), false],
  ['an unknown rule', variant((o) => { o.sections.impact!.claims = [claim(4, { ruleRef: 'no_such_rule' })]; }), false],
  ['a ref of two digits', variant((o) => { o.sections.impact!.claims = [claim(4, { citations: [{ ref: 'P01', quote: 'q'.repeat(30) }] })]; }), false],
  ['a ref in lowercase', variant((o) => { o.sections.impact!.claims = [claim(4, { citations: [{ ref: 'p001', quote: 'q'.repeat(30) }] })]; }), false],
  ['a ref with a suffix', variant((o) => { o.sections.impact!.claims = [claim(4, { citations: [{ ref: 'P0011', quote: 'q'.repeat(30) }] })]; }), false],
  ['a claim without citations', variant((o) => { o.sections.impact!.claims = [claim(4, { citations: [] })]; }), false],
  ['three citations in a claim', variant((o) => { o.sections.impact!.claims = [claim(4, { citations: Array.from({ length: 3 }, () => ({ ref: 'P001', quote: 'q'.repeat(30) })) })]; }), false],
  ['a quote of 19 characters', variant((o) => { o.sections.impact!.claims = [claim(4, { citations: [{ ref: 'P001', quote: 'q'.repeat(19) }] })]; }), false],
  ['a quote of 241 characters', variant((o) => { o.sections.impact!.claims = [claim(4, { citations: [{ ref: 'P001', quote: 'q'.repeat(241) }] })]; }), false],
  ['an empty statement', variant((o) => { o.sections.impact!.claims = [claim(4, { statement: '' })]; }), false],
  ['a statement of 401 characters', variant((o) => { o.sections.impact!.claims = [claim(4, { statement: 's'.repeat(401) })]; }), false],
  ['a claim id out of pattern', variant((o) => { o.sections.impact!.claims = [claim(4, { id: 'claim-4' })]; }), false],
  ['twenty-one claims in one section', variant((o) => { o.sections.impact!.claims = Array.from({ length: 21 }, (_, i) => claim(i + 1)); }), false],
  ['seven questions', variant((o) => { o.questions = Array.from({ length: 7 }, () => 'q'); }), false],
  ['a question of 201 characters', variant((o) => { o.questions = ['q'.repeat(201)]; }), false],
  ['an empty question', variant((o) => { o.questions = ['']; }), false],
  ['another language', { ...valid(), language: 'fr' }, false],
];

// zod's own reading of the JSON Schema: an interpreter independent of the hand-written zod form.
const jsonSchema = z.fromJSONSchema(EVALUATION_OUTPUT_JSON_SCHEMA as unknown as Parameters<typeof z.fromJSONSchema>[0]);

describe('mezq.evaluation.v1', () => {
  it.each(EXAMPLES)('%s: both forms agree with the specification', (_name, value, accepted) => {
    expect(jsonSchema.safeParse(value).success).toBe(accepted);
    expect(evaluationOutputV1.safeParse(value).success).toBe(accepted);
  });

  it('caps all claims together in zod only, the one thing JSON Schema cannot say', () => {
    const tooMany = variant((o) => {
      for (const s of Object.values(o.sections)) s.claims = [];
      o.sections.impact!.claims = Array.from({ length: 11 }, (_, i) => claim(i + 1));
      o.sections.capa!.claims = Array.from({ length: 10 }, (_, i) => claim(i + 12));
    });
    expect(jsonSchema.safeParse(tooMany).success).toBe(true);
    expect(evaluationOutputV1.safeParse(tooMany).success).toBe(false);
  });

  // Explicit verdicts, as JSON Schema's minLength and maxLength count: code points. zod's own reading
  // of the JSON Schema counts UTF-16 units, so these do not go through it.
  const astral = '𝔸'; // one code point, two UTF-16 units
  it.each([
    ['a quote of 20 astral characters (40 UTF-16 units)', { citations: [{ ref: 'P001', quote: astral.repeat(20) }] }, true],
    ['a quote of 19 astral characters (38 UTF-16 units)', { citations: [{ ref: 'P001', quote: astral.repeat(19) }] }, false],
    ['a quote of 240 astral characters (480 UTF-16 units)', { citations: [{ ref: 'P001', quote: astral.repeat(240) }] }, true],
    ['a quote of 241 astral characters', { citations: [{ ref: 'P001', quote: astral.repeat(241) }] }, false],
    ['a quote of 10 emoji and 10 letters', { citations: [{ ref: 'P001', quote: '😀'.repeat(10) + 'a'.repeat(10) }] }, true],
    ['a statement of 400 astral characters', { statement: astral.repeat(400) }, true],
    ['a statement of 401 astral characters', { statement: astral.repeat(401) }, false],
    ['a statement of one astral character', { statement: astral }, true],
  ])('counts code points: %s', (_name, change, accepted) => {
    const value = variant((o) => { o.sections.impact!.claims = [claim(4, change)]; });
    expect(evaluationOutputV1.safeParse(value).success).toBe(accepted);
  });

  it.each([
    ['200 astral characters', astral.repeat(200), true],
    ['201 astral characters', astral.repeat(201), false],
  ])('counts code points in a question: %s', (_name, question, accepted) => {
    expect(evaluationOutputV1.safeParse(variant((o) => { o.questions = [question]; })).success).toBe(accepted);
  });

  // JSON Schema has no word for these: a string Postgres cannot store as jsonb. The provider may pass one.
  it.each([
    ['a NUL in a statement', (o) => { o.sections.impact!.claims = [claim(4, { statement: 'Desviaci\u0000f3n sin investigar.' })]; }],
    ['a lone surrogate in a quote', (o) => { o.sections.impact!.claims = [claim(4, { citations: [{ ref: 'P001', quote: `no se evaluó el lote \ud83d` }] })]; }],
    ['a NUL in a question', (o) => { o.questions = ['¿Qué lote\u0000?']; }],
  ] as [string, Parameters<typeof variant>[0]][])('refuses %s', (_name, change) => {
    expect(evaluationOutputV1.safeParse(variant(change)).success).toBe(false);
  });

  it('is strict at every level: every object closes its properties and requires all of them', () => {
    const objects: Json[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === 'object') {
        const o = node as Json;
        if (o.type === 'object') objects.push(o);
        Object.values(o).forEach(walk);
      }
    };
    walk(EVALUATION_OUTPUT_JSON_SCHEMA);
    expect(objects.length).toBeGreaterThan(10);
    for (const o of objects) {
      expect(o.additionalProperties).toBe(false);
      expect([...(o.required as string[])].sort()).toEqual(Object.keys(o.properties as Json).sort());
    }
  });
});