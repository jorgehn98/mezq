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
