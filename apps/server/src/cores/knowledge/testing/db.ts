import type pg from 'pg';

// What the knowledge tables hold for a source, read without row level security (the migration
// owner's pool), for the tests of the cores and routes that feed them.

export interface StoredChunk {
  ordinal: number;
  organization_id: string | null;
  page_start: number | null;
  page_label_start: string | null;
  paragraph_start: number | null;
  section_path: string[];
}

/** The chunks stored for a source, in order. */
export async function storedChunks(owner: pg.Pool, sourceId: string): Promise<StoredChunk[]> {
  const { rows } = await owner.query<StoredChunk>(
    'select ordinal, organization_id, page_start, page_label_start, paragraph_start, section_path from knowledge.chunks where source_id = $1 order by ordinal',
    [sourceId],
  );
  return rows;
}

/** How many vectors are stored for a source, under any profile. */
export async function storedVectors(owner: pg.Pool, sourceId: string): Promise<number> {
  const { rows } = await owner.query<{ n: string }>('select count(*) as n from knowledge.embeddings where source_id = $1', [sourceId]);
  return Number(rows[0]?.n ?? 0);
}

/** The corpus' chunks of a source (KNW-D1), in order, with how many vectors each has. */
export async function storedCorpusChunks(owner: pg.Pool, sourceId: string): Promise<{ section_path: string[]; vectors: number }[]> {
  const { rows } = await owner.query<{ section_path: string[]; vectors: string }>(
    `select c.section_path, (select count(*) from knowledge.corpus_embeddings e where e.chunk_id = c.id) as vectors
     from knowledge.corpus_chunks c where c.source_id = $1 order by c.ordinal`,
    [sourceId],
  );
  return rows.map((r) => ({ section_path: r.section_path, vectors: Number(r.vectors) }));
}

/** The SHA-256 of a corpus source's stored text, or undefined. */
export async function storedCorpusTextSha256(owner: pg.Pool, sourceId: string): Promise<string | undefined> {
  const { rows } = await owner.query<{ content_sha256: string }>('select content_sha256 from knowledge.corpus_texts where source_id = $1', [sourceId]);
  return rows[0]?.content_sha256;
}

/**
 * Runs `statement` on a sealed corpus text as the tables' owner with its seal's triggers off for that
 * transaction only: what neither the application nor the owner can do through the triggers (KNW-D1),
 * as a restore or a hand edit of the database would, to show that what depends on it notices.
 */
async function aroundTheSeal(owner: pg.Pool, statement: string, values: unknown[]): Promise<void> {
  const client = await owner.connect();
  try {
    await client.query('begin');
    for (const table of ['corpus_texts', 'corpus_chunks', 'corpus_embeddings']) await client.query(`alter table knowledge.${table} disable trigger ${table}_sealed`);
    await client.query(statement, values);
    for (const table of ['corpus_texts', 'corpus_chunks', 'corpus_embeddings']) await client.query(`alter table knowledge.${table} enable trigger ${table}_sealed`);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

/** Deletes a corpus source's text around its seal (see aroundTheSeal). */
export const deleteCorpusText = (owner: pg.Pool, sourceId: string) => aroundTheSeal(owner, 'delete from knowledge.corpus_texts where source_id = $1', [sourceId]);

/** Marks a corpus source's text as extracted by another pipeline version, around its seal (a text of an older deployment). */
export const setCorpusTextPipeline = (owner: pg.Pool, sourceId: string, pipelineVersion: number) =>
  aroundTheSeal(owner, 'update knowledge.corpus_texts set pipeline_version = $2 where source_id = $1', [sourceId, pipelineVersion]);

/** The canonical text stored for an organization's source, read as the owner. */
export async function storedText(owner: pg.Pool, sourceId: string): Promise<string | undefined> {
  const { rows } = await owner.query<{ content: string }>('select content from knowledge.texts where source_id = $1', [sourceId]);
  return rows[0]?.content;
}
