import { describe, expect, it } from 'vitest';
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
  it('is frozen: a change to the JSON Schema is mezq.evaluation.v2, beside it (as CAS-D2)', () => {
    expect(OUTPUT_SCHEMA_VERSION).toBe('mezq.evaluation.v1');
    expect(OUTPUT_SCHEMA_SHA256, 'the output schema changed: write mezq.evaluation.v2 instead').toBe('72cbf98644a65d6df430b2fa5c171d7217a5c4492613fd8a0fe1eabd34f979da');
    expect(OUTPUT_FORMAT.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  it('parses a valid answer and throws on another', () => {
    expect(parseEvaluationOutput(answer, 'es')).toEqual(answer);
    expect(() => parseEvaluationOutput({ ...answer, sections: { ...answer.sections, recommendation: { ...empty, proposal: 'close' } } }, 'es')).toThrow();
  });

  it('refuses an answer in a language other than the case\'s, with its own code', () => {
    expect(() => parseEvaluationOutput(answer, 'en')).toThrow(expect.objectContaining({ name: 'EvaluationOutputError', code: 'language_mismatch' }) as Error);
  });
});