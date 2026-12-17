import { defineAction } from '../audit/index.ts';

// The documents core's audited actions, on the stream of the organization that owns the document
// (DOC-D3). The bytes arriving are the user's act; the scan's outcome and a failure are the system's.
export const actions = {
  versionUploaded: defineAction('documents.version.uploaded', { reason: 'optional' }),
  versionScanned: defineAction('documents.version.scanned', { reason: 'optional' }),
  versionFailed: defineAction('documents.version.failed', { reason: 'optional' }),
  versionRetried: defineAction('documents.version.retried', { reason: 'optional' }),
};