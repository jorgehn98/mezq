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
