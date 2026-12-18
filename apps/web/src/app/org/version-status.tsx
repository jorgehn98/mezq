import type { VersionState } from '@mezq/contracts/documents';
import { Badge } from '~/components/ui/badge';
import { useMessages } from '~/i18n';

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

/** A version's state as a chip, always with its label (DESIGN.md §9). */
export function VersionBadge({ state }: { state: VersionState }) {
  const m = useMessages().app.documents;
  return <Badge variant={VARIANT[state]}>{m.states[state]}</Badge>;
}