import type { EvaluationErrorCode } from '@mezq/contracts/evaluations';
import type { Messages } from '~/i18n';
import { ApiError } from '../../api.ts';
import { errorText } from '../../errors.ts';

/** What to tell the user about a refused order: the evaluation's own words, else the API's. */
export function evaluationErrorText(m: Messages, error: unknown): string {
  const errors = m.app.evaluation.errors as Record<string, string>;
  return (error instanceof ApiError && errors[error.code]) || errorText(m, error);
}

/** A run's stored code in words, with what to do; a code this screen does not know is never shown raw. */
export const runErrorText = (m: Messages, code: EvaluationErrorCode | null) => (code && (m.app.evaluation.errors as Record<string, string>)[code]) || m.app.evaluation.errors.other;
