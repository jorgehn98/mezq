import type { VersionState, VersionView } from '@mezq/contracts/documents';
import { Badge } from '~/components/ui/badge';
import { fill, useMessages, type Messages } from '~/i18n';

const VARIANT: Record<VersionState, 'info' | 'danger' | 'warning' | 'success' | 'neutral'> = {
  uploading: 'info',
  receiving: 'info',
  scanning: 'info',
  clean: 'info',
  extracting: 'info',
  indexing: 'info',
  indexed: 'success',
  requires_ocr: 'warning',
  extracted_with_gaps: 'warning',
  rejected: 'danger',
  failed: 'danger',
};

/**
 * Why a version was rejected or failed, and what to do, from its codes (never shown as such); the
 * antimalware signature is the evidence QA needs, so it stays. For a version without text, or with
 * pages without it, what that means. Undefined for the other states.
 */
export function versionReason(m: Messages, version: Pick<VersionView, 'state' | 'rejection' | 'failure' | 'retryable'>): string | undefined {
  const t = m.app.documents;
  if (version.rejection) {
    const { code, detail } = version.rejection;
    return fill((t.rejections as Record<string, string>)[code] ?? t.rejections.other, { detail: detail ?? '' });
  }
  if (version.failure) {
    const { stage, code } = version.failure;
    const byCode = (t.failures as Record<string, string>)[code];
    if (byCode) return byCode;
    if (stage === 'upload') return t.failures.upload;
    if (stage === 'extract') return version.retryable ? t.failures.extractRetry : t.failures.extractFinal;
    if (stage === 'index') return t.failures.indexRetry;
    return version.retryable ? t.failures.retry : t.failures.final;
  }
  if (version.state === 'requires_ocr' || version.state === 'extracted_with_gaps') return t.notes[version.state];
  return undefined;
}

/** The colour of a version's reason: an error for a refusal or a failure, a warning for a note on its text. */
export const reasonTone = (state: VersionState) => (state === 'rejected' || state === 'failed' ? 'text-danger' : 'text-warning');

/** A version's state as a chip, always with its label (DESIGN.md §9). */
export function VersionBadge({ state }: { state: VersionState }) {
  const m = useMessages().app.documents;
  return <Badge variant={VARIANT[state]}>{m.states[state]}</Badge>;
}