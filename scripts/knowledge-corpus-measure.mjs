// Measures knowledge's search with a corpus of the size the orchestrator set for T14 (KNW-D5): about
// 300 000 synthetic corpus chunks with their 1024-dimension vectors, next to one organization with
// 20 000 of its own, on the local stack. It prints, as mezq_app inside withTenant, the plans of the
// corpus' full text and vector search (which indexes they use) and the p50/p95/p99 of a combined
// search (the organization's, then the corpus', in one transaction, as an evaluation will run them)
// for a release of 25 sources and for one of every source.
//
//   pnpm knowledge:measure [--chunks 300000] [--org-chunks 20000] [--runs 200]
//
// Manual, never in CI: it writes about 1.5 GB to the local database for a few minutes and removes
// everything it wrote when it ends, also on failure or when interrupted (Ctrl-C or SIGTERM: it stops
// what it is loading and cleans up first). If it is killed outright, run it again: it removes what the
// earlier run left too. It rebuilds the corpus' HNSW index after the bulk load (with the migration's
// exact definition), as a first load of a real corpus would. Only the local stack: localUrls() refuses
// anything else. Synthetic text and random vectors: nothing real.
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import pg from '../apps/server/node_modules/pg/lib/index.js';
import { sql } from '../apps/server/node_modules/kysely/dist/index.js';
import { schemaDb } from '../apps/server/src/kernel/db.ts';
import { withTenant } from '../apps/server/src/kernel/tenant.ts';
import { localUrls } from '../apps/server/src/kernel/testing/local-db.ts';
import { DIMENSIONS, search } from '../apps/server/src/cores/knowledge/knowledge.ts';

const { values } = parseArgs({ options: { chunks: { type: 'string', default: '300000' }, 'org-chunks': { type: 'string', default: '20000' }, runs: { type: 'string', default: '200' } } });
const CHUNKS = Number(values.chunks);
const ORG_CHUNKS = Number(values['org-chunks']);
const RUNS = Number(values.runs);
const PER_SOURCE = 100;
const KIND = 'measure_version';
const PROFILE = 'embedding-titan-v2-1024';
const HNSW = 'create index corpus_embeddings_hnsw_idx on knowledge.corpus_embeddings using hnsw (embedding extensions.vector_cosine_ops)';

const urls = localUrls();
const admin = new pg.Pool({ connectionString: urls.admin, max: 1 });
const app = new pg.Pool({ connectionString: urls.app, max: 2 });
const org = randomUUID();

/** Set by Ctrl-C or SIGTERM: no further step starts, and what is running is cancelled. */
let interrupted = false;
const stopIfInterrupted = () => {
  if (interrupted) throw new Error('interrupted');
};
/** A statement of the measurement, on its one connection. The cleanup never uses it: it has its own. */
let backend;
const run = async (text, values) => {
  stopIfInterrupted();
  return admin.query(text, values);
};
const interrupt = () => {
  if (interrupted) return;
  interrupted = true;
  console.log('interrupted: stopping and cleaning up, please wait');
  const canceller = new pg.Client({ connectionString: urls.admin });
  canceller
    .connect()
    .then(() => canceller.query('select pg_cancel_backend($1)', [backend]))
    .catch(() => undefined) // The statement then runs to its end, and the next one does not start.
    .finally(() => canceller.end().catch(() => undefined));
};
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

const ms = (start) => Number(process.hrtime.bigint() - start) / 1e6;
const step = async (label, fn) => {
  const start = process.hrtime.bigint();
  const out = await fn();
  console.log(`${label}: ${(ms(start) / 1000).toFixed(1)} s`);
  return out;
};

// Words of the synthetic text: GMP vocabulary and filler, so full text matches some rows and not all.
const WORDS = (
  'deviation investigation root cause capa batch release qualified person validation cleaning sterile annex quality risk assessment control ' +
  'documentation record procedure training audit complaint recall supplier change management review trend temperature humidity calibration'
).split(' ');
const vocabulary = [...WORDS, ...Array.from({ length: 3000 }, (_, i) => `term${i}`)];
const randomVector = () => `[${Array.from({ length: DIMENSIONS }, () => (Math.random() - 0.5).toFixed(4)).join(',')}]`;

async function load(table, organizationId, total) {
  const sources = Math.ceil(total / PER_SOURCE);
  const ids = Array.from({ length: sources }, () => randomUUID());
  const prefix = table === 'corpus' ? 'corpus_' : '';
  const org = organizationId === null ? [] : [organizationId];
  const orgCol = organizationId === null ? '' : ', organization_id';
  const orgVal = organizationId === null ? '' : ', $2::uuid';
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    await run(
      `insert into knowledge.${prefix}texts (source_kind, source_id, pipeline_version, format, title, status, content, content_sha256${orgCol})
       select '${KIND}', id, 2, 'pdf', 'Synthetic source', 'complete', 'x', repeat('0', 64)${orgVal} from unnest($1::uuid[]) id`,
      [batch, ...org],
    );
    await run(
      `insert into knowledge.${prefix}chunks (id, source_kind, source_id, ordinal, content, char_start, char_end, tokens${orgCol})
       select gen_random_uuid(), '${KIND}', s.id, o, w.content, 0, 1, 120${orgVal}
       from unnest($1::uuid[]) s (id) cross join generate_series(0, ${PER_SOURCE - 1}) o
       -- Correlated with the row, so each chunk gets words of its own.
       cross join lateral (select string_agg(($${org.length + 2}::text[])[1 + floor(random() * $${org.length + 3})::int], ' ') as content from generate_series(1, 80) g where o >= 0 and s.id is not null) w`,
      [batch, ...org, vocabulary, vocabulary.length],
    );
  }
  // Vectors in batches from the client: random, unit-free, as many as chunks.
  const { rows } = await run(`select id, source_id from knowledge.${prefix}chunks where source_kind = $1 ${organizationId === null ? '' : 'and organization_id = $2'}`, [KIND, ...org]);
  for (let i = 0; i < rows.length; i += 1000) {
    const batch = rows.slice(i, i + 1000);
    await run(
      `insert into knowledge.${prefix}embeddings (chunk_id, profile, source_kind, source_id, embedding${orgCol})
       select c, '${PROFILE}', '${KIND}', s, v::extensions.vector${orgVal} from unnest($1::uuid[], $${org.length + 2}::uuid[], $${org.length + 3}::text[]) as x (c, s, v)`,
      [batch.map((r) => r.id), ...org, batch.map((r) => r.source_id), batch.map(() => randomVector())],
    );
  }
  return ids;
}

/** Builds the index in the backend's own memory: a parallel build needs shared memory the local container does not have. */
async function buildIndex(query) {
  await query("set maintenance_work_mem = '1536MB'");
  await query('set max_parallel_maintenance_workers = 0');
  await query(HNSW);
}

/** Leaves the database as it was: without the synthetic rows and, even if they could not be removed, with the index. */
async function cleanup() {
  const client = new pg.Client({ connectionString: urls.admin });
  await client.connect();
  try {
    await client.query('delete from knowledge.corpus_texts where source_kind = $1', [KIND]);
    await client.query('delete from knowledge.texts where source_kind = $1', [KIND]);
  } finally {
    try {
      const { rowCount } = await client.query("select 1 from pg_indexes where indexname = 'corpus_embeddings_hnsw_idx'");
      if (rowCount === 0) await buildIndex((text) => client.query(text));
    } finally {
      await client.end();
    }
  }
}

/** A plan's lines without the long literals (vectors, id lists). */
const short = (plan) => plan.replace(/'\[[^\]]{40,}\]'/g, "'[…]'").replace(/'\{[^}]{40,}\}'/g, "'{…}'");
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

try {
  backend = (await run('select pg_backend_pid() as pid')).rows[0].pid;
  const existing = await run('select count(*)::int as n from knowledge.corpus_chunks');
  console.log(`corpus chunks before: ${existing.rows[0].n}; loading ${CHUNKS} corpus chunks and ${ORG_CHUNKS} of one organization`);
  // Missing already if an earlier run was killed.
  await run('drop index if exists knowledge.corpus_embeddings_hnsw_idx');
  const corpusSources = await step('corpus load', () => load('corpus', null, CHUNKS));
  await step('organization load', () => load('organization', org, ORG_CHUNKS));
  await step('HNSW rebuild', () => buildIndex(run));
  await run('analyze knowledge.corpus_chunks, knowledge.corpus_embeddings, knowledge.chunks, knowledge.embeddings');

  const db = schemaDb(app, 'knowledge');
  const release25 = corpusSources.slice(0, 25);
  const plan = (query, hnsw = false) =>
    withTenant(db, org, null, async (trx) => {
      if (hnsw) {
        await sql`set local hnsw.ef_search = 200`.execute(trx);
        await sql`set local hnsw.iterative_scan = strict_order`.execute(trx);
      }
      const { rows } = await sql`explain (analyze, buffers off, timing off, summary on) ${query}`.execute(trx);
      return short(rows.map((r) => Object.values(r)[0]).join('\n'));
    });
  const tsq = sql`(websearch_to_tsquery('spanish'::regconfig, 'deviation root cause') || websearch_to_tsquery('english'::regconfig, 'deviation root cause'))`;
  console.log('\n--- corpus full text, as mezq_app inside withTenant (release of 25 sources)');
  console.log(await plan(sql`select c.id from knowledge.corpus_chunks c where c.search @@ ${tsq} and c.source_id = any(${release25}::uuid[]) limit 100`));
  const vectors = (ids) => sql`select chunk_id from knowledge.corpus_embeddings e where e.profile = ${PROFILE} and e.source_id = any(${ids}::uuid[]) order by e.embedding operator(extensions.<=>) ${randomVector()}::extensions.vector limit 100`;
  console.log('\n--- corpus vectors, as mezq_app inside withTenant (release of 25 sources, iterative scan)');
  console.log(await plan(vectors(release25), true));
  console.log('\n--- corpus vectors, as mezq_app inside withTenant (release of every source, iterative scan)');
  console.log(await plan(vectors(corpusSources), true));
  console.log('\n--- corpus full text, as mezq_app inside withTenant (release of every source)');
  console.log(await plan(sql`select c.id from knowledge.corpus_chunks c where c.search @@ ${tsq} and c.source_id = any(${corpusSources}::uuid[]) limit 100`));

  const queries = ['deviation root cause', 'batch release qualified person', 'cleaning validation residues', 'temperature excursion investigation', 'supplier change management'];
  for (const [label, sourceIds] of [
    ['release of 25 sources', release25],
    [`release of every source (${corpusSources.length})`, corpusSources],
  ]) {
    const times = { combined: [], organization: [], corpus: [] };
    for (let i = 0; i < RUNS; i++) {
      stopIfInterrupted();
      const query = queries[i % queries.length];
      const start = process.hrtime.bigint();
      await withTenant(db, org, null, async (trx) => {
        const own = process.hrtime.bigint();
        await search(trx, { scope: { organizationId: org }, query, vector: { profile: PROFILE, values: JSON.parse(randomVector()) }, limit: 10 });
        times.organization.push(ms(own));
        const shared = process.hrtime.bigint();
        await search(trx, { scope: 'corpus', query, vector: { profile: PROFILE, values: JSON.parse(randomVector()) }, sourceIds, limit: 10 });
        times.corpus.push(ms(shared));
      });
      times.combined.push(ms(start));
    }
    console.log(`\n${label}, ${RUNS} runs (organization of ${ORG_CHUNKS} chunks, corpus of ${CHUNKS}):`);
    for (const [part, list] of Object.entries(times)) {
      list.sort((a, b) => a - b);
      console.log(`  ${part}: p50 ${percentile(list, 50).toFixed(1)} ms, p95 ${percentile(list, 95).toFixed(1)} ms, p99 ${percentile(list, 99).toFixed(1)} ms`);
    }
  }
} catch (error) {
  if (!interrupted) throw error;
  process.exitCode = 130;
} finally {
  await step('cleanup', cleanup);
  await Promise.all([admin.end(), app.end()]);
}