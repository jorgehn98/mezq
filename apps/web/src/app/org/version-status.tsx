import type { VersionState, VersionView } from '@mezq/contracts/documents';
import { Badge } from '~/components/ui/badge';
import { fill, useMessages, type Messages } from '~/i18n';

const VARIANT: Record<VersionState, 'info' | 'danger' | 'warning' | 'success' | 'neutral'> = {
  uploading: 'info',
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

/** Why a version was rejected or failed, from its codes; undefined for the other states. */
export function versionReason(m: Messages, version: Pick<VersionView, 'rejection' | 'failure'>): string | undefined {
  const t = m.app.documents;
  if (version.rejection) {
    const { code, detail } = version.rejection;
    const known = t.rejections as Record<string, string>;
    return fill(known[code] ?? t.rejections.other, { code, detail: detail ?? '' });
  }
  if (version.failure) {
    const { stage, code } = version.failure;
    if (code === 'upload_expired') return t.failures.upload_expired;
    return fill(t.failures.other, { stage: (t.stages as Record<string, string>)[stage] ?? stage, code });
  }
  return undefined;
}

/** A version's state as a chip, always with its label (DESIGN.md §9). */
export function VersionBadge({ state }: { state: VersionState }) {
  const m = useMessages().app.documents;
  return <Badge variant={VARIANT[state]}>{m.states[state]}</Badge>;
}