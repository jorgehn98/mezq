// The corpus core's channels (docs/decisions/corpus.md). The composition layer imports from here only;
// evaluations (E4) search the active release with searchActiveRelease and record activeRelease's id and hash.
export {
  activeRelease,
  CORPUS_BUCKET,
  createCorpus,
  DATE_CHECK_JOB,
  DATE_CHECK_RETRY_MS,
  EMBEDDING_PROFILE,
  EXTRACT_JOB,
  INDEX_JOB,
  QUARANTINE_BUCKET,
  quarantineKey,
  RECEIVE_STALE_MS,
  RECEIVE_TIMEOUT_MS,
  SCAN_JOB,
  searchActiveRelease,
  SOURCE_KIND,
  UPLOAD_CLEANUP_JOB,
  type ActiveRelease,
  type Actor,
  type Corpus,
  type CorpusHit,
  type CorpusOptions,
} from './corpus.ts';
export { TOP_K, V1_REGRESSION, type RegressionQuery } from './regression.ts';
export { V1_SOURCES, type V1Source } from './v1-sources.ts';
