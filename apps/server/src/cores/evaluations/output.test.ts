import { EVALUATION_OUTPUT_JSON_SCHEMA } from '@mezq/contracts/evaluations';
import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { OUTPUT_FORMAT, OUTPUT_SCHEMA_SHA256, OUTPUT_SCHEMA_VERSION, parseEvaluationOutput } from './output.ts';

const empty = { status: 'insufficient_evidence', claims: [] };
const answer = {
  language: 'es',
  sections: {
    classification: { ...empty, proposed: null },
    impact: empty,
    missingEvidence: { claims: [] },
    contradictions: { claims: [] },
    rootCause: { ...empty, strength: null },
    capa: { ...empty, adequacy: null },
    effectiveness: empty,
    recommendation: { ...empty, proposal: 'needs_more_information' },
  },
  questions: [],
};

describe('the output schema', () => {
  it('is frozen as it is sent: a change to it needs a version of its own (as CAS-D2)', () => {
    expect(OUTPUT_SCHEMA_VERSION).toBe('mezq.evaluation.v1-transport.1');
    expect(OUTPUT_SCHEMA_SHA256, 'the schema sent changed: raise OUTPUT_SCHEMA_VERSION').toBe(sha256Hex(canonicalJson(OUTPUT_FORMAT.schema)));
    expect(OUTPUT_SCHEMA_SHA256, 'the schema sent changed: raise OUTPUT_SCHEMA_VERSION').toBe('5c8efcce22918c7b7ac02353a4d786b127ebdc455339580bdfe9019d05b34371');
    expect(OUTPUT_FORMAT.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  /** Every schema object at any depth: the values of `properties` are schemas, its keys are not keywords. */
  function nodes(schema: unknown): Record<string, unknown>[] {
    const node = schema as Record<string, unknown>;
    const below = [...Object.values((node.properties as Record<string, unknown> | undefined) ?? {}), ...((node.anyOf as unknown[] | undefined) ?? []), ...(node.items === undefined ? [] : [node.items])];
    return [node, ...below.flatMap(nodes)];
  }

  it('has at every depth only what the provider documents as supported (AI-D2, read on 2026-12-23)', () => {
    const sent = nodes(OUTPUT_FORMAT.schema);
    expect(sent.length).toBeGreaterThan(50);
    const supported = ['type', 'enum', 'anyOf', 'properties', 'required', 'additionalProperties', 'items', 'pattern', 'minItems'];
    expect([...new Set(sent.flatMap((n) => Object.keys(n)))].filter((k) => !supported.includes(k))).toEqual([]);
    // Array minItems takes 0 and 1 only; anyOf stands alone; at most 16 properties of a union type.
    expect(sent.every((n) => n.minItems === undefined || n.minItems === 0 || n.minItems === 1)).toBe(true);
    expect(sent.filter((n) => n.anyOf !== undefined).every((n) => Object.keys(n).length === 1)).toBe(true);
    expect(sent.filter((n) => n.anyOf !== undefined).length).toBeLessThanOrEqual(16);
  });

  it('is the contract without its limits: the same objects, enums, patterns and required properties', () => {
    const limits = ['minLength', 'maxLength', 'maxItems'];
    const rest = (n: Record<string, unknown>) => Object.fromEntries(Object.entries(n).filter(([k]) => !limits.includes(k) && !['properties', 'items', 'anyOf'].includes(k)));
    const contract = nodes(EVALUATION_OUTPUT_JSON_SCHEMA);
    expect(contract.some((n) => limits.some((k) => k in n))).toBe(true);
    expect(nodes(OUTPUT_FORMAT.schema).map(rest)).toEqual(contract.map(rest));
  });

  it.each([
    ['a statement', { statement: 's'.repeat(401) }],
    ['an empty statement', { statement: '' }],
    ['a quote', { citations: [{ ref: 'P001', quote: 'q'.repeat(241) }] }],
    ['a list of citations', { citations: Array.from({ length: 3 }, () => ({ ref: 'P001', quote: 'q'.repeat(30) })) }],
  ])('still refuses past its limit, which the provider no longer checks, %s', (_name, change) => {
    const claim = { id: 'c01', kind: 'gap', severity: 'high', statement: 'Falta la investigación.', citations: [{ ref: 'P001', quote: 'q'.repeat(30) }], ruleRef: null };
    const impact = (c: object) => ({ ...answer, sections: { ...answer.sections, impact: { status: 'assessed', claims: [c] } } });
    expect(() => parseEvaluationOutput(impact(claim), 'es')).not.toThrow();
    expect(() => parseEvaluationOutput(impact({ ...claim, ...change }), 'es')).toThrow();
  });

  it('parses a valid answer and throws on another', () => {
    expect(parseEvaluationOutput(answer, 'es')).toEqual(answer);
    expect(() => parseEvaluationOutput({ ...answer, sections: { ...answer.sections, recommendation: { ...empty, proposal: 'close' } } }, 'es')).toThrow();
  });

  it('refuses an answer in a language other than the case\'s, with its own code', () => {
    expect(() => parseEvaluationOutput(answer, 'en')).toThrow(expect.objectContaining({ name: 'EvaluationOutputError', code: 'language_mismatch' }) as Error);
  });
});