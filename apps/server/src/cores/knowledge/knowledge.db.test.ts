import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { sql, type Transaction } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import type { DB as KnowledgeDB } from '../../kernel/db/types/knowledge.ts';
import { schemaDb } from '../../kernel/db.ts';
import { withPlatform, withTenant, withUser } from '../../kernel/tenant.ts';
import { urls } from '../../kernel/testing/db.ts';
import { openZip } from '../../kernel/files.ts';
import { DOCX_ZIP_LIMITS, extract as extractWith, type Extraction, type AnchorProfile, type SourceFormat } from './extract/index.ts';
import { storedChunks, storedText } from './testing/db.ts';
import { chunksOf, CorpusTextExists, DIMENSIONS, ingest, missingEmbeddings, pendingEmbeddings, remove, search, storeEmbeddings, textOf, type SourceRef } from './knowledge.ts';

/** As the isolated task runs it, here in the test's own process. */
const extract = (bytes: Uint8Array, format: SourceFormat, profile: AnchorProfile) => extractWith(bytes, format, profile, (b) => openZip(b, DOCX_ZIP_LIMITS));

// The knowledge tables on Postgres as mezq_app: storage of extractions and vectors, hybrid search and
// isolation between organizations and the platform's corpus (KNW-D1, KNW-D4, KNW-D5).

const app = new pg.Pool({ connectionString: urls.app, max: 4 });
const admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
afterAll(() => Promise.all([app.end(), admin.end()]));
const db = schemaDb<KnowledgeDB>(app, 'knowledge');
const PROFILE = 'embedding-titan-v2-1024';

type Trx = Transaction<KnowledgeDB>;
const inOrg = <T>(org: string, fn: (trx: Trx) => Promise<T>) => withTenant(db, org, null, fn);
const inPlatform = <T>(fn: (trx: Trx) => Promise<T>) => withPlatform(db, null, fn);
/** A unit vector along `axis`, with a little of `towards` mixed in. */
const unit = (axis: number, towards?: number) => Array.from({ length: DIMENSIONS }, (_, i) => (i === axis ? 1 : i === towards ? 0.5 : 0));
const source = (): SourceRef => ({ kind: 'document_version', id: randomUUID() });
const txt = (text: string) => extract(Buffer.from(text, 'utf8'), 'txt', 'document');
const fixture = (name: string) => readFileSync(new URL(`./testing/fixtures/${name}`, import.meta.url));

async function stored(src: SourceRef) {
  const { rows } = await admin.query<{ texts: string; chunks: string; embeddings: string }>(
    `select (select count(*) from knowledge.texts where source_id = $1) as texts,
            (select count(*) from knowledge.chunks where source_id = $1) as chunks,
            (select count(*) from knowledge.embeddings where source_id = $1) as embeddings`,
    [src.id],
  );
  const r = rows[0] as { texts: string; chunks: string; embeddings: string };
  return { texts: Number(r.texts), chunks: Number(r.chunks), embeddings: Number(r.embeddings) };
}

/** Ingests `extraction` for `org` and gives every chunk a vector along `axis + ordinal`. */
async function indexed(org: string, extraction: Extraction, axis = 0, title = 'PNT-QA-014.docx') {
  const src = source();
  await inOrg(org, (trx) => ingest(trx, { scope: { organizationId: org }, source: src, title, extraction }));
  const pending = await inOrg(org, (trx) => pendingEmbeddings(trx, { scope: { organizationId: org }, source: src, profile: PROFILE, limit: 100 }));
  await inOrg(org, (trx) => storeEmbeddings(trx, { scope: { organizationId: org }, profile: PROFILE, vectors: pending.map((p, i) => ({ chunkId: p.chunkId, values: unit(axis + i) })) }));
  return src;
}

describe('ingest', () => {
  it('stores a text and its chunks once: a repeated delivery changes nothing and keeps the vectors', async () => {
    const org = randomUUID();
    const extraction = await extract(fixture('libreoffice.docx'), 'docx', 'document');
    const src = await indexed(org, extraction);
    const ids = async () => (await admin.query<{ id: string }>('select id from knowledge.chunks where source_id = $1 order by ordinal', [src.id])).rows.map((r) => r.id);
    const before = await ids();
    expect(await stored(src)).toEqual({ texts: 1, chunks: 6, embeddings: 6 });

    const again = await inOrg(org, (trx) => ingest(trx, { scope: { organizationId: org }, source: src, title: 'PNT-QA-014.docx', extraction }));
    expect(again).toEqual({ status: 'complete', chunks: 6, stored: false });
    expect(await ids()).toEqual(before);
    expect(await stored(src)).toEqual({ texts: 1, chunks: 6, embeddings: 6 });
    expect(await inOrg(org, (trx) => pendingEmbeddings(trx, { scope: { organizationId: org }, source: src, profile: PROFILE, limit: 100 }))).toEqual([]);
  });

  it('replaces a source whose text changed, vectors included', async () => {
    const org = randomUUID();
    const src = await indexed(org, await txt('Primera versión del procedimiento.'));
    await inOrg(org, async (trx) => ingest(trx, { scope: { organizationId: org }, source: src, title: 'a.txt', extraction: await txt('Segunda versión.\n\nCon dos bloques.') }));
    expect(await stored(src)).toEqual({ texts: 1, chunks: 1, embeddings: 0 });
  });

  it('stores a document without text with no chunk, so it is never indexed as if it had text', async () => {
    const org = randomUUID();
    const src = source();
    const scanned = await extract(fixture('scanned.pdf'), 'pdf', 'document');
    expect(await inOrg(org, (trx) => ingest(trx, { scope: { organizationId: org }, source: src, title: 'scan.pdf', extraction: scanned }))).toEqual({ status: 'requires_ocr', chunks: 0, stored: true });
    expect(await inOrg(org, (trx) => textOf(trx, { organizationId: org }, src))).toMatchObject({ status: 'requires_ocr', pagesWithoutText: [1, 2, 3, 4], chunks: 0 });
    expect(await inOrg(org, (trx) => pendingEmbeddings(trx, { scope: { organizationId: org }, source: src, profile: PROFILE, limit: 10 }))).toEqual([]);
    // The table itself refuses text stored under a status that says there is none.
    await expect(
      inOrg(org, (trx) => ingest(trx, { scope: { organizationId: org }, source: source(), title: 'x.txt', extraction: { ...scanned, text: 'algo' } })),
    ).rejects.toThrow();
  });

  it('gives the chunks their anchors and «source › section» in what is embedded', async () => {
    const org = randomUUID();
    const src = source();
    const extraction = await extract(fixture('libreoffice.pdf'), 'pdf', 'document');
    await inOrg(org, (trx) => ingest(trx, { scope: { organizationId: org }, source: src, title: 'PNT-QA-014.pdf', extraction }));
    const { rows } = await admin.query<{ char_start: number; char_end: number; content: string }>(
      'select ordinal, section_path, page_start, page_label_start, char_start, char_end, content from knowledge.chunks where source_id = $1 and ordinal = 3',
      [src.id],
    );
    const row = rows[0] as { char_start: number; char_end: number; content: string };
    expect(row).toMatchObject({ ordinal: 3, section_path: ['3 Responsabilidades', '3.1 Garantía de calidad'], page_start: 3, page_label_start: '2' });
    expect(extraction.text.slice(row.char_start, row.char_end)).toBe(row.content);
    const pending = await inOrg(org, (trx) => pendingEmbeddings(trx, { scope: { organizationId: org }, source: src, profile: PROFILE, limit: 10 }));
    expect(pending[3]?.text.startsWith('PNT-QA-014.pdf › 3 Responsabilidades › 3.1 Garantía de calidad\n\n3 Responsabilidades')).toBe(true);
  });
});

describe('search', () => {
  const body = [
    '1 Desviaciones',
    'Una desviación de temperatura en la cámara frigorífica se investiga el mismo día.',
    '2 Limpieza',
    'La validación de limpieza demuestra que los residuos quedan por debajo del límite.',
    '3 Deviations',
    'A deviation from approved instructions is recorded and investigated by quality assurance.',
  ].join('\n\n');

  it('finds by words in Spanish and in English, stemmed, with each hit’s anchors', async () => {
    const org = randomUUID();
    await indexed(org, await txt(body));
    const hits = await inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query: 'desviaciones de temperatura' }));
    expect(hits[0]?.sectionPath).toEqual(['1 Desviaciones']);
    expect(hits[0]?.paragraphStart).toBe(1);
    expect(hits[0]?.vectorRank).toBeNull();
    const english = await inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query: 'investigated deviations' }));
    expect(english[0]?.sectionPath).toEqual(['3 Deviations']);
  });

  it('matches on any word and ranks a rare one, such as an exact code, above words every procedure repeats', async () => {
    const org = randomUUID();
    const common = 'La desviación de temperatura en la cámara se registra, se investiga y se evalúa su impacto en el lote afectado.';
    const texts = [common, `${common} ${common}`, `Registro de desviación. ${common}`, 'Procedimiento PNT-PRO-003 de la encartonadora EQ-114.', `${common} Se avisa a calidad.`];
    const sources = [];
    for (const [i, t] of texts.entries()) sources.push(await indexed(org, await txt(t), 20 + i));
    const find = (query: string) => inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query }));
    // A case's prose: no text holds all of it, and one holds only the code.
    const prose = 'Desviación de temperatura en la cámara durante la noche: el lote afectado se investiga según';
    for (const code of ['PNT-PRO-003', 'EQ-114']) {
      const hits = await find(`${prose} ${code}`);
      expect(hits).toHaveLength(5);
      expect([hits[0]?.sourceId, hits[0]?.textRank]).toEqual([sources[3]?.id, 1]);
    }
    expect(await find(`${prose} EQ-114`)).toEqual(await find(`${prose} EQ-114`));
  });

  it('reads the query as plain text: no word of it is an operator, and stop words of either language find nothing', async () => {
    const org = randomUUID();
    const src = await indexed(org, await txt('El lote 2411 queda en el congelador a 80 grados. Se revisa la línea de llenado.'));
    const find = (query: string) => inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query })).then((hits) => hits.map((h) => h.sourceId));
    for (const query of ['Excursión del congelador - lote 2411', 'tubo de 5" en línea - llenado', "congelador & | ! ( ) <-> 'x' \\ :*", 'congelador or caldera', '- 80']) expect(await find(query), query).toEqual([src.id]);
    // «en», «la», «de» are Spanish stop words, «the» and «of» English ones: the other language alone would keep them.
    for (const query of ['en la de el', 'the of', '- " &']) expect(await find(query), query).toEqual([]);
  });

  it('searches by the vector alone when there are no words', async () => {
    const org = randomUUID();
    const src = await indexed(org, await txt('Procedimiento de limpieza.'), 3);
    const hits = await inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query: '', vector: { profile: PROFILE, values: unit(3) } }));
    expect(hits.map((h) => [h.sourceId, h.textRank, h.vectorRank])).toEqual([[src.id, null, 1]]);
    await expect(inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query: ' ' }))).rejects.toThrow('a query of');
  });

  it('fuses the full-text and the vector rankings with RRF, deterministically', async () => {
    const org = randomUUID();
    const src = await indexed(org, await txt(body), 10);
    // Chunks 0, 1, 2 lie along axes 10, 11, 12. The query's vector is nearest to chunk 1 (cleaning),
    // its words match chunk 0 (deviations): chunk 1 and chunk 0 each lead one list.
    const run = () => inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query: 'temperatura', vector: { profile: PROFILE, values: unit(11, 12) } }));
    const hits = await run();
    expect(hits.map((h) => [h.ordinal, h.textRank, h.vectorRank])).toEqual([
      [0, 1, 3],
      [1, null, 1],
      [2, null, 2],
    ]);
    // 1/61 + 1/63 for the chunk in both lists, 1/61 for the vector's first.
    expect(hits[0]?.score).toBeCloseTo(1 / 61 + 1 / 63, 10);
    expect(hits[1]?.score).toBeCloseTo(1 / 61, 10);
    expect(hits.every((h) => h.sourceId === src.id)).toBe(true);
    expect(await run()).toEqual(hits);
  });

  it('never returns another organization’s chunks, nor lets it read or add their vectors', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const src = await indexed(a, await txt(body));
    await indexed(b, await txt('Un documento de otra organización sobre calibración.'), 0);
    const query = { query: 'desviación limpieza deviation', vector: { profile: PROFILE, values: unit(0) } };
    const fromB = await inOrg(b, (trx) => search(trx, { scope: { organizationId: b }, ...query }));
    expect(fromB.every((h) => h.sourceId !== src.id)).toBe(true);
    // Even naming the other organization: row level security hides its rows.
    expect(await inOrg(b, (trx) => search(trx, { scope: { organizationId: a }, ...query }))).toEqual([]);
    expect(await inOrg(b, (trx) => pendingEmbeddings(trx, { scope: { organizationId: b }, source: src, profile: PROFILE, limit: 10 }))).toEqual([]);
    const chunkIds = (await admin.query<{ id: string }>('select id from knowledge.chunks where source_id = $1', [src.id])).rows.map((r) => r.id);
    expect(await inOrg(b, (trx) => storeEmbeddings(trx, { scope: { organizationId: b }, profile: 'other-profile', vectors: chunkIds.map((chunkId) => ({ chunkId, values: unit(5) })) }))).toBe(0);
    expect(await inOrg(b, (trx) => textOf(trx, { organizationId: b }, src))).toBeUndefined();
    expect(await inOrg(b, (trx) => remove(trx, { organizationId: b }, src))).toBe(false);
    expect(await stored(src)).toEqual({ texts: 1, chunks: 3, embeddings: 3 });
  });

  it('breaks ties between equally near vectors by chunk id before keeping the candidates', async () => {
    const org = randomUUID();
    const src = source();
    // 120 chunks (one per long paragraph), all with the same vector: past the 100 candidates.
    const paragraph = 'Registro de la temperatura de la cámara durante el turno. '.repeat(31).trim();
    await inOrg(org, async (trx) => ingest(trx, { scope: { organizationId: org }, source: src, title: 'a.txt', extraction: await txt(Array.from({ length: 120 }, () => paragraph).join('\n\n')) }));
    const pending = await inOrg(org, (trx) => pendingEmbeddings(trx, { scope: { organizationId: org }, source: src, profile: PROFILE, limit: 200 }));
    expect(pending).toHaveLength(120);
    await inOrg(org, (trx) => storeEmbeddings(trx, { scope: { organizationId: org }, profile: PROFILE, vectors: pending.map((p) => ({ chunkId: p.chunkId, values: unit(7) })) }));
    const hits = await inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query: 'zzzz', vector: { profile: PROFILE, values: unit(7) }, limit: 50 }));
    expect(hits.map((h) => h.chunkId)).toEqual(pending.map((p) => p.chunkId).sort().slice(0, 50));
  });

  it('filters by source', async () => {
    const org = randomUUID();
    const first = await indexed(org, await txt('Procedimiento de calibración de balanzas.'));
    await indexed(org, await txt('Calibración de termómetros.'), 5);
    const hits = await inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query: 'calibración', vector: { profile: PROFILE, values: unit(5) }, sourceIds: [first.id] }));
    expect(hits.map((h) => h.sourceId)).toEqual([first.id]);
  });
});

describe('the corpus', () => {
  /** Ingests `text` into the corpus as the platform, each chunk with a vector along `axis`. */
  async function inCorpus(text: string, axis: number): Promise<SourceRef> {
    const src: SourceRef = { kind: 'corpus_version', id: randomUUID() };
    await inPlatform(async (trx) => ingest(trx, { scope: 'corpus', source: src, title: 'Directive 2001/83/EC', extraction: await txt(text) }));
    const pending = await inPlatform((trx) => pendingEmbeddings(trx, { scope: 'corpus', source: src, profile: PROFILE, limit: 10 }));
    await inPlatform((trx) => storeEmbeddings(trx, { scope: 'corpus', profile: PROFILE, vectors: pending.map((p) => ({ chunkId: p.chunkId, values: unit(axis) })) }));
    return src;
  }

  it('lives in tables of its own, written only by the platform and read by every organization', async () => {
    const src = await inCorpus('Article 46\n\nThe holder of a manufacturing authorisation shall comply with good manufacturing practice.', 900);
    const { rows } = await admin.query<{ corpus: string; organizations: string }>(
      'select (select count(*) from knowledge.corpus_chunks where source_id = $1) as corpus, (select count(*) from knowledge.chunks where source_id = $1) as organizations',
      [src.id],
    );
    expect(rows[0]).toEqual({ corpus: '1', organizations: '0' });

    const org = randomUUID();
    const hits = await inOrg(org, (trx) => search(trx, { scope: 'corpus', query: 'manufacturing practice', vector: { profile: PROFILE, values: unit(900) }, sourceIds: [src.id] }));
    expect(hits.map((h) => [h.sourceId, h.textRank, h.vectorRank])).toEqual([[src.id, 1, 1]]);
    expect(await inOrg(org, (trx) => missingEmbeddings(trx, { scope: 'corpus', kind: 'corpus_version', sourceIds: [src.id], profile: PROFILE }))).toBe(0);
    // An organization's own search never reaches the corpus, nor the corpus' search an organization's rows.
    const own = await indexed(org, await txt('Manufacturing practice of this organization.'), 900);
    expect((await inOrg(org, (trx) => search(trx, { scope: { organizationId: org }, query: 'manufacturing practice' }))).map((h) => h.sourceId)).toEqual([own.id]);
    expect((await inOrg(org, (trx) => search(trx, { scope: 'corpus', query: 'manufacturing practice', sourceIds: [own.id] })))).toEqual([]);

    // An organization cannot write the corpus, add vectors to it, nor remove it.
    await expect(inOrg(org, async (trx) => ingest(trx, { scope: 'corpus', source: { kind: 'corpus_version', id: randomUUID() }, title: 'x', extraction: await txt('Article 1') }))).rejects.toThrow();
    const chunkId = (await admin.query<{ id: string }>('select id from knowledge.corpus_chunks where source_id = $1', [src.id])).rows[0]?.id as string;
    await expect(inOrg(org, (trx) => storeEmbeddings(trx, { scope: 'corpus', profile: 'other-profile', vectors: [{ chunkId, values: unit(1) }] }))).rejects.toThrow();
    await expect(inOrg(org, (trx) => remove(trx, 'corpus', src))).rejects.toThrow('never removed');
    expect(await inPlatform((trx) => textOf(trx, 'corpus', src))).toMatchObject({ status: 'complete', chunks: 1, pipelineVersion: 3 });
  });

  it('never replaces nor removes a text: a release froze it (CRP-D3)', async () => {
    const src = await inCorpus('Article 51\n\nThe qualified person certifies each batch.', 901);
    // The same delivery again changes nothing; another text for the same source is refused.
    expect(await inPlatform(async (trx) => ingest(trx, { scope: 'corpus', source: src, title: 'Directive', extraction: await txt('Article 51\n\nThe qualified person certifies each batch.') }))).toMatchObject({ stored: false });
    await expect(inPlatform(async (trx) => ingest(trx, { scope: 'corpus', source: src, title: 'Directive', extraction: await txt('Article 51\n\nAnother text.') }))).rejects.toBeInstanceOf(CorpusTextExists);
    await expect(inPlatform((trx) => remove(trx, 'corpus', src))).rejects.toThrow('never removed');
    // Not even with SQL of its own: the platform's scope has no delete on the corpus.
    await expect(inPlatform((trx) => sql`delete from knowledge.corpus_texts where source_id = ${src.id}`.execute(trx))).rejects.toThrow(/permission denied/);
    expect(await inPlatform((trx) => textOf(trx, 'corpus', src))).toMatchObject({ chunks: 1 });
  });

  it('seals a text with its chunks when it is ingested: nothing is added, changed or removed afterwards, not even by the table’s owner', async () => {
    const src = await inCorpus('4.3 Risk Assessment\n\nHazards are identified and risks evaluated.', 902);
    const [chunk] = (await admin.query<{ id: string }>('select id from knowledge.corpus_chunks where source_id = $1', [src.id])).rows;
    const chunkId = (chunk as { id: string }).id;
    expect((await admin.query<{ sealed: boolean }>('select sealed_at is not null as sealed from knowledge.corpus_texts where source_id = $1', [src.id])).rows[0]).toEqual({ sealed: true });
    const another = (id: string) =>
      `insert into knowledge.corpus_chunks (id, source_kind, source_id, ordinal, content, char_start, char_end, tokens) values ('${id}', 'corpus_version', '${src.id}', 99, 'Added later.', 0, 5, 2)`;
    // The platform's scope cannot add a chunk.
    await expect(inPlatform((trx) => sql.raw(another(randomUUID())).execute(trx))).rejects.toThrow(/sealed/);
    // Nor can the owner add, change or remove chunks, nor change or remove the text, nor change or remove vectors.
    for (const statement of [
      another(randomUUID()),
      `update knowledge.corpus_chunks set content = 'Changed.' where id = '${chunkId}'`,
      `delete from knowledge.corpus_chunks where id = '${chunkId}'`,
      `update knowledge.corpus_texts set title = 'Changed' where source_id = '${src.id}'`,
      `delete from knowledge.corpus_texts where source_id = '${src.id}'`,
      `update knowledge.corpus_embeddings set profile = 'other-profile' where chunk_id = '${chunkId}'`,
      `delete from knowledge.corpus_embeddings where chunk_id = '${chunkId}'`,
    ]) {
      await expect(admin.query(statement), statement).rejects.toThrow(/sealed/);
    }
    // Nor can a chunk of an unsealed text be moved into it.
    const loose = randomUUID();
    const looseChunk = randomUUID();
    await admin.query("insert into knowledge.corpus_texts (source_kind, source_id, pipeline_version, format, title, status, content, content_sha256) values ('corpus_version', $1, 2, 'txt', 'Loose', 'complete', 'x', repeat('0', 64))", [loose]);
    await admin.query("insert into knowledge.corpus_chunks (id, source_kind, source_id, ordinal, content, char_start, char_end, tokens) values ($1, 'corpus_version', $2, 50, 'Moved.', 0, 1, 1)", [looseChunk, loose]);
    await expect(admin.query('update knowledge.corpus_chunks set source_id = $2 where id = $1', [looseChunk, src.id])).rejects.toThrow(/sealed/);
    await admin.query('delete from knowledge.corpus_texts where source_id = $1', [loose]);
    // Vectors are still added: a new embedding profile indexes a sealed text.
    expect(await inPlatform((trx) => storeEmbeddings(trx, { scope: 'corpus', profile: 'another-profile', vectors: [{ chunkId, values: unit(5) }] }))).toBe(1);
    expect(await inPlatform((trx) => textOf(trx, 'corpus', src))).toMatchObject({ chunks: 1 });
  });

  it('is searched only within named sources', async () => {
    await expect(inOrg(randomUUID(), (trx) => search(trx, { scope: 'corpus', query: 'qualified person' }))).rejects.toThrow('names its sources');
  });

  it('counts the chunks still without a vector', async () => {
    const src: SourceRef = { kind: 'corpus_version', id: randomUUID() };
    await inPlatform(async (trx) => ingest(trx, { scope: 'corpus', source: src, title: 'Guideline', extraction: await txt('4.3 Risk Assessment\n\nHazards are identified.\n\n4.4 Risk Control\n\n' + 'Risk is reduced. '.repeat(200)) }));
    const missing = () => inPlatform((trx) => missingEmbeddings(trx, { scope: 'corpus', kind: 'corpus_version', sourceIds: [src.id], profile: PROFILE }));
    const pending = await inPlatform((trx) => pendingEmbeddings(trx, { scope: 'corpus', source: src, profile: PROFILE, limit: 10 }));
    expect(pending.length).toBeGreaterThan(1);
    expect(await missing()).toBe(pending.length);
    await inPlatform((trx) => storeEmbeddings(trx, { scope: 'corpus', profile: PROFILE, vectors: pending.slice(1).map((p) => ({ chunkId: p.chunkId, values: unit(3) })) }));
    expect(await missing()).toBe(1);
  });
});

describe('the plans of search as mezq_app, under row level security (KNW-D5)', () => {
  const explain = (org: string, query: ReturnType<typeof sql>) =>
    withTenant(db, org, null, async (trx) => {
      // Few rows: without this the planner would rather scan them all.
      await sql`set local enable_seqscan = off`.execute(trx);
      await sql`set local enable_sort = off`.execute(trx);
      const { rows } = await sql<Record<string, string>>`explain ${query}`.execute(trx);
      return rows.map((r) => Object.values(r)[0]).join('\n');
    });

  it('reaches an organization’s chunks for full text through its organization index: RLS keeps `@@` off any GIN index', async () => {
    const org = randomUUID();
    await indexed(org, await txt('Desviación de temperatura en la cámara.'));
    const plan = await explain(org, sql`select c.id from knowledge.chunks c where c.organization_id = ${org}::uuid and c.search @@ websearch_to_tsquery('spanish'::regconfig, 'temperatura')`);
    expect(plan).toContain('chunks_organization_idx');
    expect(plan).not.toMatch(/Seq Scan/);
  });

  it('matches the corpus’ full text through its GIN index inside an organization’s scope', async () => {
    const org = randomUUID();
    const plan = await explain(
      org,
      sql`select c.id from knowledge.corpus_chunks c where c.search @@ (websearch_to_tsquery('spanish'::regconfig, 'desviación') || websearch_to_tsquery('english'::regconfig, 'deviation'))`,
    );
    expect(plan).toContain('Index Cond');
    expect(plan).toContain('corpus_chunks_search_idx');
  });

  it('orders the corpus’ vectors through its HNSW index inside an organization’s scope', async () => {
    const org = randomUUID();
    const plan = await explain(
      org,
      sql`select chunk_id from knowledge.corpus_embeddings e where e.profile = ${PROFILE} order by e.embedding operator(extensions.<=>) ${`[${unit(3).join(',')}]`}::extensions.vector limit 10`,
    );
    expect(plan).toContain('corpus_embeddings_hnsw_idx');
  });
});

describe('the platform’s scope', () => {
  it('writes the corpus outside any organization only without a user, or with one through withPlatform (an operator)', async () => {
    const extraction = await txt('Article 47\n\nThe principles of good manufacturing practice.');
    const write = (scope: <T>(fn: (trx: Trx) => Promise<T>) => Promise<T>) =>
      scope((trx) => ingest(trx, { scope: 'corpus', source: { kind: 'corpus_version', id: randomUUID() }, title: 'Directive', extraction })).then(
        () => 'written',
        () => 'refused',
      );
    const operator = randomUUID();
    expect(await write((fn) => db.transaction().execute(fn))).toBe('written');
    expect(await write((fn) => withPlatform(db, operator, fn))).toBe('written');
    // A user's own scope (before choosing an organization) is no platform scope.
    expect(await write((fn) => withUser(db, operator, fn))).toBe('refused');
    // It still reads the corpus, as every scope does.
    const written = (await admin.query<{ id: string }>("select source_id as id from knowledge.corpus_texts where title = 'Directive' limit 50")).rows.map((r) => r.id);
    expect((await withUser(db, operator, (trx) => search(trx, { scope: 'corpus', query: 'manufacturing practice', sourceIds: written }))).length).toBeGreaterThan(0);
  });
});

describe('chunksOf', () => {
  it('gives exactly the chunks ingest stored for a source, in order, with their anchors, and none of another organization', async () => {
    const org = randomUUID();
    const src = await indexed(org, await extract(fixture('libreoffice.pdf'), 'pdf', 'document'));
    const chunks = await inOrg(org, (trx) => chunksOf(trx, { organizationId: org }, src));
    const stored = await storedChunks(admin, src.id);
    expect(stored.length).toBeGreaterThan(1);
    expect(chunks.map((c) => ({ ordinal: c.ordinal, organization_id: org, page_start: c.pageStart, page_label_start: c.pageLabelStart, paragraph_start: c.paragraphStart, section_path: c.sectionPath }))).toEqual(stored);
    // Each chunk's content is its span of the stored canonical text.
    const text = (await storedText(admin, src.id)) as string;
    expect(chunks.every((c) => c.sourceId === src.id && c.content === text.slice(c.charStart, c.charEnd))).toBe(true);
    expect(await inOrg(randomUUID(), (trx) => chunksOf(trx, { organizationId: org }, src))).toEqual([]);
    expect(await inOrg(org, (trx) => chunksOf(trx, { organizationId: org }, source()))).toEqual([]);
  });
});

describe('remove', () => {
  it('removes a source’s text, chunks and vectors in the caller’s transaction, and nothing on rollback', async () => {
    const org = randomUUID();
    const src = await indexed(org, await txt('Uno.\n\nDos.'));
    const keep = await indexed(org, await txt('Otro documento.'));
    await expect(
      inOrg(org, async (trx) => {
        await remove(trx, { organizationId: org }, src);
        throw new Error('the deletion it belongs to failed');
      }),
    ).rejects.toThrow('the deletion it belongs to failed');
    expect(await stored(src)).toEqual({ texts: 1, chunks: 1, embeddings: 1 });
    expect(await inOrg(org, (trx) => remove(trx, { organizationId: org }, src))).toBe(true);
    expect(await stored(src)).toEqual({ texts: 0, chunks: 0, embeddings: 0 });
    expect(await stored(keep)).toEqual({ texts: 1, chunks: 1, embeddings: 1 });
  });
});