// The knowledge core's channels (docs/decisions/knowledge.md). Other cores and the composition layer
// import from here only.
export { chunk, chunkId, embeddingText, MAX_TOKENS, PIPELINE_VERSION, TARGET_TOKENS, type Chunk } from './chunk.ts';
// From text.ts, not extract/index.ts: the server's process never loads pdf.js, only the extraction's child does.
export { ANCHOR_PROFILES, ExtractionError, MAX_CHARS, MAX_PAGES, type AnchorProfile, type Block, type Extraction, type Page, type SourceFormat } from './extract/text.ts';
export { EXTRACTION_LIMITS, extractText } from './extraction.ts';
export {
  chunksOf,
  CorpusTextExists,
  DIMENSIONS,
  ingest,
  MAX_SEARCH_LIMIT,
  missingEmbeddings,
  pendingEmbeddings,
  remove,
  RRF_K,
  search,
  storeEmbeddings,
  textOf,
  textsOf,
  type Ingested,
  type PendingChunk,
  type Scope,
  type SearchHit,
  type SearchRequest,
  type SourceChunk,
  type SourceRef,
} from './knowledge.ts';