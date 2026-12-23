import { defineAction } from '../audit/index.ts';

// The documents core's audited actions, on the stream of the organization that owns the document
// (DOC-D3). Starting an upload, the bytes arriving, a cut upload, a retry and a download are the user's acts; the scan's,
// the extraction's and the indexing's outcomes, an expiry and an integrity failure are the system's.
export const actions = {
  versionCreated: defineAction('documents.version.created', { reason: 'optional' }),
  versionUploaded: defineAction('documents.version.uploaded', { reason: 'optional' }),
  versionScanned: defineAction('documents.version.scanned', { reason: 'optional' }),
  versionFailed: defineAction('documents.version.failed', { reason: 'optional' }),
  versionRetried: defineAction('documents.version.retried', { reason: 'optional' }),
  // The knowledge pipeline's outcomes (DOC-D9): text extracted (or none), vectors stored.
  versionExtracted: defineAction('documents.version.extracted', { reason: 'optional' }),
  versionIndexed: defineAction('documents.version.indexed', { reason: 'optional' }),
  // A reader downloading a clean version (who, which version, when), and a stored copy found changed.
  versionDownloaded: defineAction('documents.version.downloaded', { reason: 'optional' }),
  versionIntegrityFailed: defineAction('documents.version.integrity_failed', { reason: 'optional' }),
  // A clean version whose stored copy is gone.
  versionObjectMissing: defineAction('documents.version.object_missing', { reason: 'optional' }),
  // A member marking a document as an SOP or as any other document (DOC-D10).
  documentKindChanged: defineAction('documents.document.kind_changed', { reason: 'optional' }),
};