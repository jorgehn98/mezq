import { fill, type Messages } from '~/i18n';
import { ApiError } from './api.ts';

/** What to tell the user about a failed request, from the error code the API answered. */
export function errorText(m: Messages, error: unknown): string {
  if (!(error instanceof ApiError)) return m.apiErrors.internal;
  if (error.code === 'too_many_attempts') return fill(m.apiErrors.too_many_attempts, { seconds: error.retryAfter ?? 1 });
  const known = m.apiErrors as Record<string, string>;
  return known[error.code] ?? m.apiErrors.internal;
}
