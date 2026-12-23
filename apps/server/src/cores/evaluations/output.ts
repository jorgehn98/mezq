import type { Locale } from '@mezq/contracts';
import { EVALUATION_OUTPUT_JSON_SCHEMA, EVALUATION_OUTPUT_SCHEMA_VERSION, evaluationOutputV1, type EvaluationOutputV1 } from '@mezq/contracts/evaluations';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';

// The model's output, mezq.evaluation.v1 (EVL-D4). Both forms of the contract's schema live in
// @mezq/contracts/evaluations, the only package that carries zod. They are not equivalent: zod also
// refuses what JSON Schema cannot say (the total of claims, text that cannot be stored), and what is
// sent is a third form, the JSON Schema without the keywords the provider refuses. Zod has the last word.

/**
 * What is sent of the contract's schema: `transport.1` leaves out REFUSED_KEYWORDS. The answer it asks
 * for is mezq.evaluation.v1 all the same, and `parse` checks it whole.
 */
export const OUTPUT_SCHEMA_VERSION = `${EVALUATION_OUTPUT_SCHEMA_VERSION}-transport.1`;

/**
 * The keywords of the contract's schema that the provider's documentation refuses with a 400 (AI-D2,
 * read on 2026-12-23): Bedrock, string lengths; the model's own rules, any array constraint but a
 * `minItems` of 0 or 1. The prompt states these limits, and evaluationOutputV1 enforces them.
 */
const REFUSED_KEYWORDS: readonly string[] = ['minLength', 'maxLength', 'maxItems'];

/** `schema` without the refused keywords at any depth. The keys of `properties` are names, not keywords. */
function transportSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const below = (value: unknown): unknown => (Array.isArray(value) ? value.map((v) => transportSchema(v as Record<string, unknown>)) : transportSchema(value as Record<string, unknown>));
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([keyword]) => !REFUSED_KEYWORDS.includes(keyword))
      .map(([keyword, value]) => {
        if (keyword === 'properties') return [keyword, Object.fromEntries(Object.entries(value as object).map(([name, property]) => [name, below(property)]))];
        return [keyword, keyword === 'items' || keyword === 'anyOf' ? below(value) : value];
      }),
  );
}

/** `output` of ai.complete(): the strict JSON Schema sent as `response_format` (AI-D5). */
export const OUTPUT_FORMAT: { name: string; schema: Record<string, unknown> } = { name: 'mezq_evaluation_v1', schema: transportSchema(EVALUATION_OUTPUT_JSON_SCHEMA) };

/** SHA-256 of the RFC 8785 form of the JSON Schema as sent; a run records it with OUTPUT_SCHEMA_VERSION. */
export const OUTPUT_SCHEMA_SHA256 = sha256Hex(canonicalJson(OUTPUT_FORMAT.schema));

/** An answer valid for the schema that is still not the one asked for (EVL-D4). */
export class EvaluationOutputError extends Error {
  readonly code: 'language_mismatch';
  constructor(code: 'language_mismatch') {
    super(code);
    this.name = 'EvaluationOutputError';
    this.code = code;
  }
}

/** What the schema cannot check: the answer is in the case's language. */
export function checkOutput(output: EvaluationOutputV1, language: Locale): void {
  if (output.language !== language) throw new EvaluationOutputError('language_mismatch');
}

/**
 * `parse` of ai.complete() (AI-D5) for a case in `language`: the answer typed, or a throw, which the
 * gateway turns into `invalid_output` (the call is `failed`, `schema_mismatch`). An answer in another
 * language fails the same way (EVL-D4).
 */
export function parseEvaluationOutput(value: unknown, language: Locale): EvaluationOutputV1 {
  const output = evaluationOutputV1.parse(value);
  checkOutput(output, language);
  return output;
}