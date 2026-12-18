import { CORPUS_IN_PROGRESS, type CorpusVersionState, type CorpusVersionView, type RegulatoryState, type ReleaseStatus } from '@mezq/contracts/corpus';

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

type Reservation = Pick<CorpusVersionView, 'state' | 'receivingUntil'>;

/** An upload's reservation that expired: nobody will finish it, and another upload may take it (CRP-D3). */
export const receptionExpired = (v: Reservation, now: number) => v.state === 'receiving' && v.receivingUntil !== null && Date.parse(v.receivingUntil) <= now;

/** Whether the version is still moving through the pipeline, so the console keeps polling it. */
export const isMoving = (v: Reservation, now: number) => CORPUS_IN_PROGRESS.includes(v.state) && !receptionExpired(v, now);

/** Whether the console offers to upload the version's PDF: it waits for one, or the last upload died. */
export const canUpload = (v: Reservation, now: number) => v.state === 'awaiting_file' || receptionExpired(v, now);
