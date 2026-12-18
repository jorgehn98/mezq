import type { CorpusVersionState, RegulatoryState, ReleaseStatus } from '@mezq/contracts/corpus';

type Variant = 'info' | 'danger' | 'warning' | 'success' | 'neutral' | 'outline';

const VERSION: Record<CorpusVersionState, Variant> = {
  awaiting_file: 'neutral',
  receiving: 'info',
  scanning: 'info',
  extracting: 'info',
  indexing: 'info',
  indexed: 'success',
  requires_ocr: 'warning',
  rejected: 'danger',
  failed: 'danger',
};
const REGULATORY: Record<RegulatoryState, Variant> = { current: 'success', adopted_future: 'info', draft: 'neutral', superseded: 'outline' };
const RELEASE: Record<ReleaseStatus, Variant> = { active: 'success', draft: 'neutral', retired: 'outline' };

/** The chip of a corpus version's pipeline state (DESIGN.md §3): moving is info, a refusal or failure danger. */
export const versionBadge = (state: CorpusVersionState) => VERSION[state];
/** The chip of a regulatory state: in force, adopted for later, a draft, or replaced. */
export const regulatoryBadge = (state: RegulatoryState) => REGULATORY[state];
/** The chip of a release: the active one, a draft, or retired. */
export const releaseBadge = (status: ReleaseStatus) => RELEASE[status];
