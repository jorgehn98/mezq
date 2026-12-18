import { EVALUATION_OUTPUT_JSON_SCHEMA, EVALUATION_OUTPUT_SCHEMA_VERSION, evaluationOutputV1, type EvaluationOutputV1 } from '@mezq/contracts/evaluations';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';

// The model's output, mezq.evaluation.v1 (EVL-D4). Both forms of the schema live in
// @mezq/contracts/evaluations, the only package that carries zod; a contracts test checks that they
// accept and refuse the same answers. Here they meet ai.complete().

export const OUTPUT_SCHEMA_VERSION = EVALUATION_OUTPUT_SCHEMA_VERSION;

/** `output` of ai.complete(): the strict JSON Schema sent as `response_format` (AI-D5). */
export const OUTPUT_FORMAT: { name: string; schema: Record<string, unknown> } = { name: 'mezq_evaluation_v1', schema: EVALUATION_OUTPUT_JSON_SCHEMA };

/** SHA-256 of the RFC 8785 form of the JSON Schema; a run records it with OUTPUT_SCHEMA_VERSION. */
export const OUTPUT_SCHEMA_SHA256 = sha256Hex(canonicalJson(EVALUATION_OUTPUT_JSON_SCHEMA));

/** `parse` of ai.complete() (AI-D5): the answer typed, or a throw that the gateway turns into invalid_output. */
export function parseEvaluationOutput(value: unknown): EvaluationOutputV1 {
  return evaluationOutputV1.parse(value);
}