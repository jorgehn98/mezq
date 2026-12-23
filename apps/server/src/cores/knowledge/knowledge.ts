import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB as KnowledgeDB } from '../../kernel/db/types/knowledge.ts';
import { sha256Hex } from '../../kernel/hash.ts';
import { chunk, chunkId, embeddingText, PIPELINE_VERSION } from './chunk.ts';
import type { Extraction } from './extract/index.ts';

/**
 * The knowledge core's channels on its tables (KNW-D1, KNW-D5). Each runs in the caller's
 * transaction, so a source's text changes together with its owner's state: an organization's
 * sources inside its withTenant scope, in the organization tables; the corpus in the platform's scope
 * (no organization; withPlatform for an operator), in tables of its own that every scope reads. Row
 * level security keeps every other organization's rows out of reach, whatever the arguments say.
 */

/** A source of text: `document_version` (documents) or the corpus' own kind, and its id. */
export interface SourceRef {
  kind: string;
  id: string;
}

/** Where a source's rows live: one organization's tables, or the platform's corpus (KNW-D1). */
export type Scope = { organizationId: string } | 'corpus';

/** The dimensions of every stored vector (decision 0014). */
export const DIMENSIONS = 1024;
/** Reciprocal rank fusion's constant (KNW-D5). */
export const RRF_K = 60;
/** Most hits one search returns, and candidates each ranking contributes to the fusion. */
export const MAX_SEARCH_LIMIT = 50;
const CANDIDATES = 100;
/** Most words of a query that full text looks for, the first ones: more than 1 000 characters of prose hold without stop words. */
const MAX_QUERY_WORDS = 100;
const INSERT_BATCH = 500;

type Db = Kysely<KnowledgeDB>;
const view = <DB>(trx: Transaction<DB>): Db => (trx as unknown as Db).withoutPlugins().withSchema('knowledge');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KIND = /^[a-z][a-z_]{0,62}$/;
const PROFILE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function assertSource(source: SourceRef): void {
  if (!KIND.test(source.kind) || !UUID.test(source.id)) throw new TypeError('a source is a lowercase kind and a UUID');
}

// The corpus tables have the organization tables' columns but organization_id; the builders below
// name them through the organization tables' types (the names are passed through as written).
const TABLES = {
  organization: { texts: 'texts', chunks: 'chunks', embeddings: 'embeddings' },
  corpus: { texts: 'corpus_texts', chunks: 'corpus_chunks', embeddings: 'corpus_embeddings' },
} as const;
type Tables = { texts: 'texts'; chunks: 'chunks'; embeddings: 'embeddings' };

function tablesOf(scope: Scope): Tables {
  if (scope === 'corpus') return TABLES.corpus as unknown as Tables;
  if (!UUID.test(scope.organizationId)) throw new TypeError('an organization id');
  return TABLES.organization;
}

/**
 * The lexemes of `p.token` in a language as tsquery text, all of them required (a compound gives
 * several); null for a stop word. Quoted for a cast to tsquery, which reads no operator inside quotes.
 */
const lexemesOf = (config: 'spanish' | 'english') =>
  sql`(select string_agg('''' || replace(replace(lexeme, '\\', '\\\\'), '''', '''''') || '''', ' & ' order by lexeme) from unnest(tsvector_to_array(to_tsvector(${sql.lit(config)}::regconfig, p.token))) as l (lexeme))`;

function vectorLiteral(values: readonly number[]): string {
  if (values.length !== DIMENSIONS || !values.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new TypeError(`a vector has ${DIMENSIONS} finite numbers`);
  return `[${values.join(',')}]`;
}

export interface Ingested {
  status: Extraction['status'];
  chunks: number;
  /** False when the same pipeline version had already stored this very text: nothing changed, vectors kept. */
  stored: boolean;
}

/** A corpus source already holds another text: the corpus never replaces one (KNW-D1, CRP-D3). */
export class CorpusTextExists extends Error {
  readonly code = 'corpus_text_exists';

  constructor() {
    super('corpus_text_exists');
    this.name = 'CorpusTextExists';
  }
}

/**
 * Stores a source's extraction and its chunks (KNW-D4) in `scope`. Storing the same text again with
 * the same pipeline version changes nothing (chunk ids are deterministic), so a repeated delivery
 * keeps the vectors already paid for. In an organization a different text or version replaces the
 * source whole; in the corpus, whose texts releases freeze, it throws CorpusTextExists: another
 * extraction is another source (a new revision of the version). A text without words
 * (`requires_ocr`) is stored without chunks.
 */
export async function ingest<DB>(trx: Transaction<DB>, input: { scope: Scope; source: SourceRef; title: string; extraction: Extraction }): Promise<Ingested> {
  const { scope, source, title, extraction } = input;
  assertSource(source);
  const t = tablesOf(scope);
  const organization = scope === 'corpus' ? {} : { organization_id: scope.organizationId };
  const db = view(trx);
  const contentSha256 = sha256Hex(extraction.text);
  // Two deliveries of one source store one after the other (rows are never updated, so no row lock).
  await sql`select pg_advisory_xact_lock(hashtextextended(${`knowledge.ingest:${source.kind}:${source.id}`}, 0))`.execute(trx);
  const existing = await db
    .selectFrom(t.texts)
    .select(['pipeline_version', 'content_sha256', 'status'])
    .where('source_kind', '=', source.kind)
    .where('source_id', '=', source.id)
    .executeTakeFirst();
  if (existing && existing.pipeline_version === PIPELINE_VERSION && existing.content_sha256 === contentSha256) {
    const { n } = await db
      .selectFrom(t.chunks)
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('source_kind', '=', source.kind)
      .where('source_id', '=', source.id)
      .executeTakeFirstOrThrow();
    return { status: existing.status as Extraction['status'], chunks: Number(n), stored: false };
  }
  if (existing && scope === 'corpus') throw new CorpusTextExists();
  if (existing) await remove(trx, scope, source);

  await db
    .insertInto(t.texts)
    .values({
      source_kind: source.kind,
      source_id: source.id,
      ...(organization as { organization_id: string }),
      pipeline_version: PIPELINE_VERSION,
      format: extraction.format,
      title,
      status: extraction.status,
      content: extraction.text,
      content_sha256: contentSha256,
      pages: extraction.pages === null ? null : JSON.stringify(extraction.pages),
      pages_without_text: extraction.pagesWithoutText,
    })
    .execute();
  // A text without words has nothing to index, whatever its blocks say.
  const chunks = extraction.status === 'requires_ocr' ? [] : chunk(extraction);
  const rows = chunks.map((c) => ({
    id: chunkId(source.kind, source.id, PIPELINE_VERSION, c.ordinal),
    source_kind: source.kind,
    source_id: source.id,
    ...(organization as { organization_id: string }),
    ordinal: c.ordinal,
    content: extraction.text.slice(c.start, c.end),
    section_path: c.sectionPath,
    char_start: c.start,
    char_end: c.end,
    page_start: c.pageStart,
    page_end: c.pageEnd,
    page_label_start: c.pageLabelStart?.slice(0, 64) ?? null,
    page_label_end: c.pageLabelEnd?.slice(0, 64) ?? null,
    paragraph_start: c.paragraphStart,
    paragraph_end: c.paragraphEnd,
    tokens: c.tokens,
  }));
  for (let i = 0; i < rows.length; i += INSERT_BATCH) await db.insertInto(t.chunks).values(rows.slice(i, i + INSERT_BATCH)).execute();
  // A corpus text is sealed with its chunks, in this transaction: nothing changes them afterwards.
  if (scope === 'corpus') {
    await sql`update knowledge.corpus_texts set sealed_at = now() where source_kind = ${source.kind} and source_id = ${source.id}`.execute(trx);
  }
  return { status: extraction.status, chunks: rows.length, stored: true };
}

/** A chunk waiting for its vector: its id and the text to embed («source › section», then the chunk). */
export interface PendingChunk {
  chunkId: string;
  text: string;
}

/** The source's chunks still without a vector under `profile`, in order, at most `limit`. */
export async function pendingEmbeddings<DB>(trx: Transaction<DB>, input: { scope: Scope; source: SourceRef; profile: string; limit: number }): Promise<PendingChunk[]> {
  assertSource(input.source);
  if (!PROFILE.test(input.profile)) throw new TypeError('an embedding profile id');
  const t = tablesOf(input.scope);
  const db = view(trx);
  const rows = await db
    .selectFrom(`${t.chunks} as c` as 'chunks as c')
    .innerJoin(`${t.texts} as t` as 'texts as t', (j) => j.onRef('t.source_kind', '=', 'c.source_kind').onRef('t.source_id', '=', 'c.source_id'))
    .select(['c.id', 'c.content', 'c.section_path', 't.title'])
    .where('c.source_kind', '=', input.source.kind)
    .where('c.source_id', '=', input.source.id)
    .where((eb) => eb.not(eb.exists(eb.selectFrom(`${t.embeddings} as e` as 'embeddings as e').select('e.chunk_id').whereRef('e.chunk_id', '=', 'c.id').where('e.profile', '=', input.profile))))
    .orderBy('c.ordinal')
    .limit(input.limit)
    .execute();
  return rows.map((r) => ({ chunkId: r.id, text: embeddingText(r.title, r.section_path, r.content) }));
}

/**
 * How many chunks of `sourceIds` (one kind) still lack a vector under `profile`: zero means search
 * reaches every chunk of those sources by meaning as well as by words.
 */
export async function missingEmbeddings<DB>(trx: Transaction<DB>, input: { scope: Scope; kind: string; sourceIds: readonly string[]; profile: string }): Promise<number> {
  if (!KIND.test(input.kind) || input.sourceIds.some((id) => !UUID.test(id))) throw new TypeError('a source is a lowercase kind and a UUID');
  if (!PROFILE.test(input.profile)) throw new TypeError('an embedding profile id');
  if (input.sourceIds.length === 0) return 0;
  const t = tablesOf(input.scope);
  const { n } = await view(trx)
    .selectFrom(`${t.chunks} as c` as 'chunks as c')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('c.source_kind', '=', input.kind)
    .where('c.source_id', 'in', [...input.sourceIds])
    .where((eb) => eb.not(eb.exists(eb.selectFrom(`${t.embeddings} as e` as 'embeddings as e').select('e.chunk_id').whereRef('e.chunk_id', '=', 'c.id').where('e.profile', '=', input.profile))))
    .executeTakeFirstOrThrow();
  return Number(n);
}

/**
 * Stores vectors computed by `ai` for chunks of `scope` (KNW-D1: knowledge never calls it). Each
 * vector takes its chunk's source (and organization) from the chunk itself, so a chunk the scope
 * cannot see stores nothing; a vector already stored is kept. Returns how many were stored now.
 */
export async function storeEmbeddings<DB>(trx: Transaction<DB>, input: { scope: Scope; profile: string; vectors: readonly { chunkId: string; values: readonly number[] }[] }): Promise<number> {
  if (!PROFILE.test(input.profile)) throw new TypeError('an embedding profile id');
  const corpus = input.scope === 'corpus';
  tablesOf(input.scope);
  if (input.vectors.length === 0) return 0;
  const ids = input.vectors.map((v) => {
    if (!UUID.test(v.chunkId)) throw new TypeError('a chunk id is a UUID');
    return v.chunkId;
  });
  const literals = input.vectors.map((v) => vectorLiteral(v.values));
  const result = corpus
    ? await sql`
    insert into knowledge.corpus_embeddings (chunk_id, profile, source_kind, source_id, embedding)
    select c.id, ${input.profile}, c.source_kind, c.source_id, v.embedding::extensions.vector
    from unnest(${ids}::uuid[], ${literals}::text[]) as v (chunk_id, embedding)
    join knowledge.corpus_chunks c on c.id = v.chunk_id
    on conflict (chunk_id, profile) do nothing`.execute(trx)
    : await sql`
    insert into knowledge.embeddings (chunk_id, profile, source_kind, source_id, organization_id, embedding)
    select c.id, ${input.profile}, c.source_kind, c.source_id, c.organization_id, v.embedding::extensions.vector
    from unnest(${ids}::uuid[], ${literals}::text[]) as v (chunk_id, embedding)
    join knowledge.chunks c on c.id = v.chunk_id
    where c.organization_id = ${(input.scope as { organizationId: string }).organizationId}::uuid
    on conflict (chunk_id, profile) do nothing`.execute(trx);
  return Number(result.numAffectedRows ?? 0);
}

/** A chunk found by search, with its anchors and how it ranked in each list. */
export interface SearchHit {
  chunkId: string;
  sourceKind: string;
  sourceId: string;
  ordinal: number;
  content: string;
  sectionPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
  pageLabelStart: string | null;
  pageLabelEnd: string | null;
  paragraphStart: number | null;
  paragraphEnd: number | null;
  charStart: number;
  charEnd: number;
  /** Reciprocal rank fusion: the sum of 1 / (60 + rank) over the lists that found it. */
  score: number;
  textRank: number | null;
  vectorRank: number | null;
}

export interface SearchRequest {
  /** One organization's sources (exact vector search), or the platform's corpus (HNSW). */
  scope: Scope;
  /**
   * The words full text looks for, any of them (KNW-D5): plain text, never a search syntax. Blank only
   * with a vector: then nothing matches by words.
   */
  query: string;
  /** The query's vector under `profile`, from ai.embed with purpose `query`; without it, full text only. */
  vector?: { profile: string; values: readonly number[] };
  /** Only these sources (a corpus release's items, a case's documents). */
  sourceIds?: readonly string[];
  limit?: number;
}

/**
 * Hybrid search (KNW-D5): full text over Spanish and English together and vector distance (cosine),
 * each ranked on its own and fused with reciprocal rank fusion (k = 60) in one query. Full text takes
 * the chunks with any word of the query that is no stop word in either language; each word a chunk
 * has adds its rarity among the chunks searched (BM25's inverse document frequency), so an exact
 * code outweighs words every procedure repeats. Ties go by how often the words appear (ts_rank; not
 * ts_rank_cd, whose search for the shortest spans takes seconds when any word matches), then by chunk id, so the order is deterministic (an organization's candidates are cut after that tie-break too).
 * An organization's scope searches only its own rows (and row level security would hide any other);
 * its vectors are compared exactly, all of them, and full text reaches its chunks through the
 * organization index and matches them there: under its row level security `@@`, which is not
 * leakproof, cannot drive a GIN index. The corpus' tables, which every scope reads with nothing to
 * check first, match full text through their GIN index; their vectors go through the HNSW index, with
 * an iterative scan so filters do not starve the candidates, unless the planner finds an exact scan
 * cheaper (a selective release filter; measured in KNW-D5).
 */
export async function search<DB>(trx: Transaction<DB>, request: SearchRequest): Promise<SearchHit[]> {
  const limit = request.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) throw new TypeError(`a limit from 1 to ${MAX_SEARCH_LIMIT}`);
  const query = request.query.trim();
  if (query.length > 1000 || (query === '' && !request.vector)) throw new TypeError('a query of 1 to 1000 characters, or none with a vector');
  const corpus = request.scope === 'corpus';
  const t = tablesOf(request.scope);
  // The corpus is searched only within the versions a release names (searchActiveRelease, the regression).
  if (corpus && request.sourceIds === undefined) throw new TypeError('a corpus search names its sources');
  const sourceIds = request.sourceIds === undefined ? null : [...request.sourceIds];
  if (sourceIds?.some((id) => !UUID.test(id))) throw new TypeError('source ids are UUIDs');

  const chunks = sql.table(`knowledge.${t.chunks}`);
  const embeddings = sql.table(`knowledge.${t.embeddings}`);
  const scopeOf = (alias: 'c' | 'e') =>
    corpus ? sql`true` : sql`${sql.ref(`${alias}.organization_id`)} = ${(request.scope as { organizationId: string }).organizationId}::uuid`;
  const sourcesOf = (alias: 'c' | 'e') => (sourceIds === null ? sql`` : sql`and ${sql.ref(`${alias}.source_id`)} = any(${sourceIds}::uuid[])`);

  let vectorRanked = sql`select null::uuid as id, null::bigint as rank where false`;
  if (request.vector) {
    if (!PROFILE.test(request.vector.profile)) throw new TypeError('an embedding profile id');
    const literal = vectorLiteral(request.vector.values);
    if (corpus) {
      // Enough candidates from the graph, in exact distance order even when filters drop some.
      await sql`set local hnsw.ef_search = 200`.execute(trx);
      await sql`set local hnsw.iterative_scan = strict_order`.execute(trx);
    }
    vectorRanked = sql`
      select chunk_id as id, row_number() over (order by distance, chunk_id) as rank from (
        select e.chunk_id, e.embedding operator(extensions.<=>) ${literal}::extensions.vector as distance
        from ${embeddings} e
        where e.profile = ${request.vector.profile} and ${scopeOf('e')} ${sourcesOf('e')}
        order by e.embedding operator(extensions.<=>) ${literal}::extensions.vector${corpus ? sql`` : sql`, e.chunk_id`}
        limit ${CANDIDATES}
      ) nearest`;
  }

  const { rows } = await sql<{
    id: string;
    source_kind: string;
    source_id: string;
    ordinal: number;
    content: string;
    section_path: string[];
    page_start: number | null;
    page_end: number | null;
    page_label_start: string | null;
    page_label_end: string | null;
    paragraph_start: number | null;
    paragraph_end: number | null;
    char_start: number;
    char_end: number;
    score: string;
    text_rank: string | null;
    vector_rank: string | null;
  }>`
    with words as materialized (
      select row_number() over (order by min(at)) as word, tsq::tsquery as tsq
      from (
        select p.at, ${lexemesOf('spanish')} || ' | ' || ${lexemesOf('english')} as tsq
        from ts_parse('default', ${query}) with ordinality as p (kind, token, at)
      ) parsed
      where tsq is not null
      group by tsq
      order by min(at)
      limit ${MAX_QUERY_WORDS}
    ),
    q as materialized (select string_agg(tsq::text, ' | ')::tsquery as tsq from words),
    found as materialized (
      select c.id, has.words, ts_rank(c.search, q.tsq) as density
      from ${chunks} c
      cross join q
      -- Read once per chunk, without positions: most of these vectors are stored out of line.
      cross join lateral (select strip(c.search) as lexemes offset 0) s
      cross join lateral (select array_agg(w.word) as words from words w where s.lexemes @@ w.tsq) has
      where c.search @@ q.tsq and ${scopeOf('c')} ${sourcesOf('c')}
    ),
    searched as (select count(*) as n from ${chunks} c where ${scopeOf('c')} ${sourcesOf('c')}),
    -- Rounded, so that adding them up gives the same in any order.
    rarity as (
      select word, round(ln(1 + ((select n from searched) - count(*) + 0.5) / (count(*) + 0.5)), 6) as idf
      from found cross join unnest(found.words) as word
      group by word
    ),
    text_ranked as (
      select id, row_number() over (order by relevance desc, density desc, id) as rank from (
        select f.id, f.density, sum(r.idf) as relevance
        from found f cross join unnest(f.words) as has (word) join rarity r on r.word = has.word
        group by f.id, f.density
        order by relevance desc, f.density desc, f.id
        limit ${CANDIDATES}
      ) matches
    ),
    vector_ranked as (${vectorRanked}),
    fused as (
      select id, sum(1.0 / (${RRF_K} + rank)) as score, min(text_rank) as text_rank, min(vector_rank) as vector_rank
      from (
        select id, rank, rank as text_rank, null::bigint as vector_rank from text_ranked
        union all
        select id, rank, null::bigint, rank from vector_ranked
      ) ranks
      group by id
    )
    select c.id, c.source_kind, c.source_id, c.ordinal, c.content, c.section_path, c.page_start, c.page_end,
      c.page_label_start, c.page_label_end, c.paragraph_start, c.paragraph_end, c.char_start, c.char_end,
      f.score, f.text_rank, f.vector_rank
    from fused f join ${chunks} c on c.id = f.id
    order by f.score desc, c.id
    limit ${limit}`.execute(trx);
  return rows.map((r) => ({
    chunkId: r.id,
    sourceKind: r.source_kind,
    sourceId: r.source_id,
    ordinal: r.ordinal,
    content: r.content,
    sectionPath: r.section_path,
    pageStart: r.page_start,
    pageEnd: r.page_end,
    pageLabelStart: r.page_label_start,
    pageLabelEnd: r.page_label_end,
    paragraphStart: r.paragraph_start,
    paragraphEnd: r.paragraph_end,
    charStart: r.char_start,
    charEnd: r.char_end,
    score: Number(r.score),
    textRank: r.text_rank === null ? null : Number(r.text_rank),
    vectorRank: r.vector_rank === null ? null : Number(r.vector_rank),
  }));
}

/** A stored chunk with its anchors, as search returns it without its ranks. */
export type SourceChunk = Omit<SearchHit, 'score' | 'textRank' | 'vectorRank'>;

/**
 * Every chunk of one of an organization's sources, in order (`ordinal`), with its content and
 * anchors: what an evaluation copies of a linked document that fits whole (EVL-D2). Only an
 * organization's scope: the corpus is read through a release (KNW-D1). Empty when the source has no
 * chunks there; row level security hides another organization's whatever the arguments say.
 */
export async function chunksOf<DB>(trx: Transaction<DB>, scope: { organizationId: string }, source: SourceRef): Promise<SourceChunk[]> {
  assertSource(source);
  if (typeof scope !== 'object') throw new TypeError('the corpus is read through a release');
  const t = tablesOf(scope);
  const rows = await view(trx)
    .selectFrom(t.chunks)
    .select(['id', 'source_kind', 'source_id', 'ordinal', 'content', 'section_path', 'page_start', 'page_end', 'page_label_start', 'page_label_end', 'paragraph_start', 'paragraph_end', 'char_start', 'char_end'])
    .where('organization_id', '=', scope.organizationId)
    .where('source_kind', '=', source.kind)
    .where('source_id', '=', source.id)
    .orderBy('ordinal')
    .execute();
  return rows.map((r) => ({
    chunkId: r.id,
    sourceKind: r.source_kind,
    sourceId: r.source_id,
    ordinal: r.ordinal,
    content: r.content,
    sectionPath: r.section_path,
    pageStart: r.page_start,
    pageEnd: r.page_end,
    pageLabelStart: r.page_label_start,
    pageLabelEnd: r.page_label_end,
    paragraphStart: r.paragraph_start,
    paragraphEnd: r.paragraph_end,
    charStart: r.char_start,
    charEnd: r.char_end,
  }));
}

/**
 * Removes an organization's source text with its chunks and vectors (the foreign keys cascade), in
 * the caller's transaction: its owner calls it in the one that deletes the source (stage E2 design).
 * Returns whether there was anything to remove. The corpus is never removed (KNW-D1): mezq_app has no
 * delete on it, and this refuses before asking.
 */
export async function remove<DB>(trx: Transaction<DB>, scope: Scope, source: SourceRef): Promise<boolean> {
  assertSource(source);
  if (scope === 'corpus') throw new TypeError('the corpus is never removed');
  const deleted = await view(trx).deleteFrom(tablesOf(scope).texts).where('source_kind', '=', source.kind).where('source_id', '=', source.id).executeTakeFirst();
  return Number(deleted.numDeletedRows) > 0;
}

/** Which text is stored for each of several sources of one kind, by source id; one with nothing stored is left out. */
export async function textsOf<DB>(trx: Transaction<DB>, scope: Scope, kind: string, sourceIds: readonly string[]): Promise<Map<string, { contentSha256: string; pipelineVersion: number; pagesWithoutText: number[] }>> {
  if (sourceIds.length === 0) return new Map();
  const rows = await view(trx)
    .selectFrom(tablesOf(scope).texts)
    .select(['source_id', 'content_sha256', 'pipeline_version', 'pages_without_text'])
    .where('source_kind', '=', kind)
    .where('source_id', 'in', [...sourceIds])
    .execute();
  return new Map(rows.map((r) => [r.source_id, { contentSha256: r.content_sha256, pipelineVersion: r.pipeline_version, pagesWithoutText: r.pages_without_text }]));
}

/** What is stored for a source: its status, the PDF pages without text and how many chunks; undefined if nothing. */
export async function textOf<DB>(trx: Transaction<DB>, scope: Scope, source: SourceRef): Promise<{ status: Extraction['status']; contentSha256: string; pipelineVersion: number; pagesWithoutText: number[]; chunks: number } | undefined> {
  assertSource(source);
  const t = tablesOf(scope);
  const db = view(trx);
  const text = await db.selectFrom(t.texts).select(['status', 'content_sha256', 'pipeline_version', 'pages_without_text']).where('source_kind', '=', source.kind).where('source_id', '=', source.id).executeTakeFirst();
  if (!text) return undefined;
  const { n } = await db
    .selectFrom(t.chunks)
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('source_kind', '=', source.kind)
    .where('source_id', '=', source.id)
    .executeTakeFirstOrThrow();
  return { status: text.status as Extraction['status'], contentSha256: text.content_sha256, pipelineVersion: text.pipeline_version, pagesWithoutText: text.pages_without_text, chunks: Number(n) };
}