import { defineAction } from '../audit/index.ts';

// The corpus core's audited actions, all on the platform stream (CRP-D1): the operator's commands
// with role `operator`, the pipeline's outcomes and the date checks with role `system`. Correcting a
// version's dates and activating a release need a reason (Annex 11: who, what, when and why).
export const actions = {
  sourceCreated: defineAction('corpus.source.created', { reason: 'optional' }),
  versionCreated: defineAction('corpus.version.created', { reason: 'optional' }),
  versionUploaded: defineAction('corpus.version.uploaded', { reason: 'optional' }),
  versionScanned: defineAction('corpus.version.scanned', { reason: 'optional' }),
  versionExtracted: defineAction('corpus.version.extracted', { reason: 'optional' }),
  versionIndexed: defineAction('corpus.version.indexed', { reason: 'optional' }),
  versionFailed: defineAction('corpus.version.failed', { reason: 'optional' }),
  versionRetried: defineAction('corpus.version.retried', { reason: 'optional' }),
  versionDatesChanged: defineAction('corpus.version.dates_changed', { reason: 'required' }),
  releaseCreated: defineAction('corpus.release.created', { reason: 'optional' }),
  releaseRegressionRun: defineAction('corpus.release.regression_run', { reason: 'optional' }),
  releaseActivated: defineAction('corpus.release.activated', { reason: 'required' }),
  // The states the active release froze no longer hold today (a date passed or was corrected).
  releaseOutdated: defineAction('corpus.release.outdated', { reason: 'optional' }),
  // A date check that failed for good; another one is queued.
  dateCheckFailed: defineAction('corpus.release.date_check_failed', { reason: 'optional' }),
};