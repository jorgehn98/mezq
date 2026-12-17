import { defineAction } from '../audit/index.ts';

// The documents core's audited actions, on the stream of the organization that owns the document
// (DOC-D3). The bytes arriving, a cut upload, a retry and a download are the user's acts; the scan's
// outcome, an expiry and an integrity failure are the system's.
export const actions = {
  versionUploaded: defineAction('documents.version.uploaded', { reason: 'optional' }),
  versionScanned: defineAction('documents.version.scanned', { reason: 'optional' }),
  versionFailed: defineAction('documents.version.failed', { reason: 'optional' }),
  versionRetried: defineAction('documents.version.retried', { reason: 'optional' }),
  // A reader downloading a clean version (who, which version, when), and a stored copy found changed.
  versionDownloaded: defineAction('documents.version.downloaded', { reason: 'optional' }),
  versionIntegrityFailed: defineAction('documents.version.integrity_failed', { reason: 'optional' }),
};