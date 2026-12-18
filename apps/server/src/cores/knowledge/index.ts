// The knowledge core's channels (docs/decisions/knowledge.md). Other cores and the composition layer
// import from here only.
export { chunk, chunkId, embeddingText, MAX_TOKENS, PIPELINE_VERSION, TARGET_TOKENS, type Chunk } from './chunk.ts';
export { ANCHOR_PROFILES, ExtractionError, MAX_CHARS, MAX_PAGES, type AnchorProfile, type Block, type Extraction, type Page, type SourceFormat } from './extract/index.ts';
export { EXTRACTION_LIMITS, extractText } from './extraction.ts';
export {
  DIMENSIONS,
  ingest,
  MAX_SEARCH_LIMIT,
  pendingEmbeddings,
  remove,
  RRF_K,
  search,
  storeEmbeddings,
  textOf,
  type Ingested,
  type PendingChunk,
  type SearchHit,
  type SearchRequest,
  type SourceRef,
} from './knowledge.ts';