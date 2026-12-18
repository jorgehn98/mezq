// The documents core's channels (docs/decisions/documents.md). The composition layer imports from here only.
export {
  createDocuments,
  DOCUMENTS_BUCKET,
  EMBEDDING_PROFILE,
  EXTRACT_JOB,
  INDEX_JOB,
  MAX_IN_PROGRESS,
  QUARANTINE_BUCKET,
  RECEIVE_TIMEOUT_MS,
  SCAN_JOB,
  SOURCE_KIND,
  UPLOAD_EXPIRY_JOB,
  UPLOAD_TTL_MS,
  type Actor,
  type Documents,
  type DocumentsOptions,
} from './documents.ts';
