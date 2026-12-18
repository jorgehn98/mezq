import { createHash, randomUUID } from 'node:crypto';
import type { CorpusVersionView, ReleaseDetail } from '@mezq/contracts/corpus';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { budget, callsOf, fakeAi } from '../ai/testing/db.ts';
import { platformEventsAbout } from '../audit/testing.ts';
import { storedCorpusChunks, storedCorpusTextSha256 } from '../knowledge/testing/db.ts';
import { canonicalJson, type CanonicalJson } from '../../kernel/hash.ts';
import { schemaDb } from '../../kernel/db.ts';
import { startJobWorker } from '../../kernel/jobs/worker.ts';
import { createObjectStore } from '../../kernel/storage.ts';
import { withPlatform, withTenant } from '../../kernel/tenant.ts';
import { localClamd } from '../../kernel/testing/clamd.ts';
import { queuedJobs, urls } from '../../kernel/testing/db.ts';
import { localStorageConfig } from '../../kernel/testing/local-db.ts';
import { pdf } from '../../kernel/testing/uploads.ts';
import { CORPUS_BUCKET, createCorpus, DATE_CHECK_JOB, QUARANTINE_BUCKET, searchActiveRelease, type Actor, type Corpus } from './index.ts';
import type { RegressionQuery } from './regression.ts';
import { chapterPdf, directivePdf, guidelinePdf } from './testing.ts';

// The corpus core on the local stack (CRP-D1..D6): a source version's PDF through quarantine, clamd,
// the structural check, extraction with its anchor profile and indexing on the platform's budget;
// releases that freeze states and their manifest's hash; the regression and the activation's other
// conditions; date changes that never touch the active release; and every organization reading it.
// The corpus' jobs run only in this file's workers, and only this file activates releases.

vi.setConfig({ testTimeout: 90_000 });

const app = new pg.Pool({ connectionString: urls.app, max: 6 });
const owner = new pg.Pool({ connectionString: urls.admin, max: 2 });
afterAll(() => Promise.all([app.end(), owner.end()]));
const store = createObjectStore(localStorageConfig());
const { ai } = fakeAi(app, {}, { embeddingRecords: true });
beforeAll(() => budget(owner, null, 50_000_000));

const day = '2026-12-18';
// The regression's sources, with codes of this run.
const RUN = randomUUID().slice(0, 8);
const CODES = { ch1: `test-ch1-${RUN}`, q9: `test-q9-${RUN}`, dir: `test-dir-${RUN}` };
const QUERIES: RegressionQuery[] = [
  { source: CODES.ch1, query: 'root cause analysis during the investigation of deviations', anchor: '1.4' },
  { source: CODES.q9, query: 'identification of hazards and evaluation of risks', anchor: '4.3' },
  { source: CODES.dir, query: 'qualified person ensures each batch was manufactured and checked', anchor: 'Article 51' },
];
const corpus = createCorpus({ pool: app, store, clamd: localClamd(), ai, regression: QUERIES, today: () => day, scanAttempts: 1 });
const ctx = { ip: '192.0.2.1', requestId: 'req-corpus' };
const operator = (): Actor => ({ userId: randomUUID(), name: 'Olga Operadora', email: 'olga@example.test', role: 'operator' });

/** Runs the corpus' jobs until `done` holds for the version (by default, until it stops moving). */
async function settle(c: Corpus, actor: Actor, versionId: string, done = (v: CorpusVersionView) => !['scanning', 'extracting', 'indexing'].includes(v.state)) {
  const worker = startJobWorker(app, c.jobKinds(), { idleMs: 50 });
  try {
    let last: CorpusVersionView | undefined;
    for (let tries = 0; tries < 600; tries++) {
      last = (await c.overview(actor.userId)).sources.flatMap((s) => s.versions).find((v) => v.id === versionId);
      if (last && done(last)) return last;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`the version did not settle: ${last?.state ?? 'missing'} ${last?.failure?.code ?? ''}`);
  } finally {
    await worker.stop();
  }
}

const stream = (bytes: Uint8Array) => new Response(bytes).body;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const unique = (code: string) => `${code}-${randomUUID().slice(0, 8)}`;

/** A source of `profile` with one version uploaded and settled. */
async function loaded(
  c: Corpus,
  actor: Actor,
  input: { code: string; profile: 'eudralex-numbered' | 'ich-decimal' | 'eurlex-articles'; bytes: Buffer; dates?: { draft: boolean; effectiveFrom: string | null; effectiveTo: string | null } },
) {
  const publisher = input.profile === 'eurlex-articles' ? 'eur-lex' : input.profile === 'ich-decimal' ? 'ich' : 'european-commission';
  const licence = { 'eur-lex': 'eu-decision-2011-833', ich: 'ich-reuse', 'european-commission': 'cc-by-4.0' }[publisher] as 'cc-by-4.0';
  const source = await c.createSource(actor, { code: input.code, title: `Synthetic ${input.code}`, publisher, licence, attribution: '© Synthetic for tests', anchorProfile: input.profile }, ctx);
  if (typeof source !== 'object') throw new Error(source);
  const version = await c.createVersion(
    actor,
    source.id,
    { edition: 'Test edition', language: 'en', url: 'https://health.ec.europa.eu/test.pdf', ...(input.dates ?? { draft: false, effectiveFrom: '2020-01-01', effectiveTo: null }) },
    ctx,
  );
  if (typeof version !== 'object') throw new Error(version);
  expect(await c.receiveFile(actor, version.id, `${input.code}.pdf`, stream(input.bytes), ctx)).toBe('done');
  return { sourceId: source.id, versionId: version.id, version: await settle(c, actor, version.id) };
}

describe('a source version', () => {
  it('goes from its PDF to indexed: quarantine, clamd, structural check, its anchor profile, vectors on the platform’s budget, all audited', async () => {
    const actor = operator();
    const bytes = guidelinePdf();
    const { versionId, version } = await loaded(corpus, actor, { code: unique('q9'), profile: 'ich-decimal', bytes });
    expect(version).toMatchObject({ state: 'indexed', sha256: sha(bytes), sizeBytes: bytes.length, chunks: 4, pagesWithoutText: 0, retryable: false });
    expect(await store.get(QUARANTINE_BUCKET, versionId)).toBeNull();
    expect((await store.get(CORPUS_BUCKET, versionId))?.size).toBe(bytes.length);

    expect((await storedCorpusChunks(owner, versionId)).map((r) => [r.section_path.at(-1), r.vectors])).toEqual([
      ['4.1 Responsibilities', 1],
      ['4.2 Initiating the Process', 1],
      ['4.3 Risk Assessment', 1],
      ['4.4 Risk Control', 1],
    ]);
    // The text's hash is the one knowledge stored.
    expect(version.contentSha256).toBe(await storedCorpusTextSha256(owner, versionId));
    expect((await callsOf(owner, null)).some((c) => c.consumer === 'corpus.index')).toBe(true);
    const events = await platformEventsAbout(versionId);
    expect(events.map((e) => [e.action, e.actor_role])).toEqual([
      ['corpus.version.created', 'operator'],
      ['corpus.version.uploaded', 'operator'],
      ['corpus.version.scanned', 'system'],
      ['corpus.version.extracted', 'system'],
      ['corpus.version.indexed', 'system'],
    ]);
    expect(events[1]).toMatchObject({ actor_user_id: actor.userId, ip: '192.0.2.1', new_values: { sha256: sha(bytes), size_bytes: bytes.length } });
  });

  it('takes one PDF: another format is refused, a second upload conflicts, and active content is rejected', async () => {
    const actor = operator();
    const source = (await corpus.createSource(actor, { code: unique('dir'), title: 'Synthetic', publisher: 'eur-lex', licence: 'eu-decision-2011-833', attribution: '©', anchorProfile: 'eurlex-articles' }, ctx)) as { id: string };
    const version = (await corpus.createVersion(actor, source.id, { edition: 'E', language: 'en', url: 'https://eur-lex.europa.eu/x', draft: true, effectiveFrom: null, effectiveTo: null }, ctx)) as { id: string };
    expect(await corpus.receiveFile(actor, version.id, 'x.pdf', stream(Buffer.from('Article 1\n\nNot a PDF.')), ctx)).toBe('unsupported_format');
    const active = pdf({ catalogExtra: '/OpenAction << /S /JavaScript /JS (app.alert(1)) >>' });
    expect(await corpus.receiveFile(actor, version.id, 'x.pdf', stream(active), ctx)).toBe('done');
    expect(await corpus.receiveFile(actor, version.id, 'x.pdf', stream(active), ctx)).toBe('conflict');
    expect(await settle(corpus, actor, version.id)).toMatchObject({ state: 'rejected', rejection: { code: 'pdf_javascript' } });
    expect(await store.get(QUARANTINE_BUCKET, version.id)).toBeNull();
    expect(await store.get(CORPUS_BUCKET, version.id)).toBeNull();
    // The same edition and language once per source.
    expect(await corpus.createVersion(actor, source.id, { edition: 'E', language: 'en', url: 'https://eur-lex.europa.eu/y', draft: true, effectiveFrom: null, effectiveTo: null }, ctx)).toBe('version_exists');
    expect(await corpus.createSource(actor, { code: (await owner.query<{ code: string }>('select code from corpus.sources where id = $1', [source.id])).rows[0]?.code as string, title: 'Other', publisher: 'ema', licence: 'ema-reuse', attribution: '©', anchorProfile: 'ich-decimal' }, ctx)).toBe('code_taken');
  });

  it('without the AI gateway, fails indexing visibly, and «Retry» finishes it once there', async () => {
    const actor = operator();
    const offline = createCorpus({ pool: app, store, clamd: localClamd(), regression: QUERIES, today: () => day });
    const { versionId, version } = await loaded(offline, actor, { code: unique('q9'), profile: 'ich-decimal', bytes: guidelinePdf() });
    expect(version).toMatchObject({ state: 'failed', failure: { stage: 'index', code: 'indexing_unavailable' }, retryable: true, chunks: 4 });
    const release = (await offline.buildRelease(actor, { versionIds: [versionId] }, ctx)) as { id: string };
    expect(await offline.runRegression(actor, release.id, ctx)).toBe('regression_unavailable');
    expect((await offline.releaseDetail(actor.userId, release.id))?.blockers).toEqual(['regression_missing', 'embeddings_missing']);
    expect(await offline.activateRelease(actor, release.id, 'Probar sin vectores', ctx)).toBe('regression_missing');

    expect(await corpus.retryVersion(actor, versionId, ctx)).toBe('done');
    expect(await settle(corpus, actor, versionId)).toMatchObject({ state: 'indexed', retryable: false });
    expect((await corpus.releaseDetail(actor.userId, release.id))?.missingEmbeddings).toBe(0);
  });
});

describe('releases', () => {
  const actor = operator();
  let set: { ch1: string; q9: string; dir: string; future: string };

  beforeAll(async () => {
    const ch1 = await loaded(corpus, actor, { code: CODES.ch1, profile: 'eudralex-numbered', bytes: chapterPdf() });
    const q9 = await loaded(corpus, actor, { code: CODES.q9, profile: 'ich-decimal', bytes: guidelinePdf() });
    const dir = await loaded(corpus, actor, { code: CODES.dir, profile: 'eurlex-articles', bytes: directivePdf(), dates: { draft: false, effectiveFrom: '2005-01-01', effectiveTo: '2028-12-24' } });
    // The directive's successor, adopted and not yet applicable.
    const next = (await corpus.createVersion(actor, dir.sourceId, { edition: 'Successor', language: 'en', url: 'https://eur-lex.europa.eu/next', draft: false, effectiveFrom: '2028-12-24', effectiveTo: null }, ctx)) as { id: string };
    expect(await corpus.receiveFile(actor, next.id, 'next.pdf', stream(directivePdf()), ctx)).toBe('done');
    expect(await settle(corpus, actor, next.id)).toMatchObject({ state: 'indexed' });
    set = { ch1: ch1.versionId, q9: q9.versionId, dir: dir.versionId, future: next.id };
  }, 180_000);

  it('freezes each version’s state on its day, with the manifest’s hash', async () => {
    const built = (await corpus.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir, set.future] }, ctx)) as { id: string };
    const detail = (await corpus.releaseDetail(actor.userId, built.id)) as ReleaseDetail;
    expect(detail).toMatchObject({ status: 'draft', asOf: day, origin: 'operator', items: 4, pipelineVersion: 2, embeddingProfile: 'embedding-titan-v2-1024' });
    expect(Object.fromEntries(detail.itemsDetail.map((i) => [i.versionId, i.state]))).toEqual({ [set.ch1]: 'current', [set.q9]: 'current', [set.dir]: 'current', [set.future]: 'adopted_future' });
    const stored = await owner.query<{ manifest: CanonicalJson; manifest_sha256: string }>('select manifest, manifest_sha256 from corpus.releases where id = $1', [built.id]);
    const row = stored.rows[0] as { manifest: CanonicalJson; manifest_sha256: string };
    expect(createHash('sha256').update(canonicalJson(row.manifest)).digest('hex')).toBe(row.manifest_sha256);
    expect(row.manifest_sha256).toBe(detail.manifestSha256);
    // On the day the successor applies, the old directive is superseded.
    const later = (await corpus.buildRelease(actor, { versionIds: [set.dir, set.future], asOf: '2028-12-24' }, ctx)) as { id: string };
    expect(Object.fromEntries(((await corpus.releaseDetail(actor.userId, later.id)) as ReleaseDetail).itemsDetail.map((i) => [i.versionId, i.state]))).toEqual({ [set.dir]: 'superseded', [set.future]: 'current' });
    expect(await corpus.buildRelease(actor, { versionIds: [randomUUID()] }, ctx)).toBe('not_found');
  });

  it('is activated only after the regression in force passes, with a reason; it is then immutable and the next one retires it', async () => {
    const first = (await corpus.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir] }, ctx)) as { id: string };
    expect(await corpus.activateRelease(actor, first.id, 'Primera release', ctx)).toBe('regression_missing');
    const run = await corpus.runRegression(actor, first.id, ctx);
    expect(run).toMatchObject({ passed: true, current: true, uncovered: [] });
    expect(typeof run === 'object' && run.results.map((r) => [r.anchor, r.rank !== null && r.rank <= 5])).toEqual([
      ['1.4', true],
      ['4.3', true],
      ['Article 51', true],
    ]);
    expect(await corpus.activateRelease(actor, first.id, 'Primera release revisada', ctx)).toBe('done');
    expect(await corpus.activateRelease(actor, first.id, 'Otra vez', ctx)).toBe('not_draft');
    const events = await platformEventsAbout(first.id);
    expect(events.map((e) => e.action)).toEqual(['corpus.release.created', 'corpus.release.regression_run', 'corpus.release.activated']);
    expect(events[2]).toMatchObject({ reason: 'Primera release revisada', actor_user_id: actor.userId, new_values: { active_release_id: first.id } });
    // Its next date of change (the directive's end) is waiting for the date check.
    expect(await queuedJobs(DATE_CHECK_JOB, first.id)).toEqual([`${DATE_CHECK_JOB}:${first.id}:2028-12-24`]);

    // Immutable, even for the table's owner: neither its manifest, nor its items, nor going back.
    await expect(owner.query("update corpus.releases set manifest_sha256 = repeat('0', 64) where id = $1", [first.id])).rejects.toThrow(/immutable/);
    await expect(owner.query("update corpus.release_items set state = 'draft' where release_id = $1", [first.id])).rejects.toThrow(/immutable/);
    await expect(owner.query('delete from corpus.release_items where release_id = $1', [first.id])).rejects.toThrow(/immutable/);
    await expect(owner.query("update corpus.releases set status = 'draft', activated_at = null, activated_by = null where id = $1", [first.id])).rejects.toThrow(/immutable/);
    // And mezq_app has no update on items at all.
    await expect(withPlatform(schemaDb(app, 'corpus'), actor.userId, (trx) => sql`update corpus.release_items set state = 'draft' where release_id = ${first.id}`.execute(trx))).rejects.toThrow(/permission denied/);

    const second = (await corpus.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir] }, ctx)) as { id: string };
    await corpus.runRegression(actor, second.id, ctx);
    expect(await corpus.activateRelease(actor, second.id, 'Sustituye a la primera', ctx)).toBe('done');
    expect(await corpus.releaseDetail(actor.userId, first.id)).toMatchObject({ status: 'retired' });
    expect((await corpus.releaseDetail(actor.userId, first.id))?.retiredAt).toMatch(/^\d{4}-/);
    expect((await platformEventsAbout(second.id)).at(-1)).toMatchObject({ old_values: { active_release_id: first.id } });
  });

  it('is not activated when a question misses its anchor, a source has no question, or the query set changed', async () => {
    const missing: RegressionQuery[] = [...QUERIES.slice(0, 2), { source: CODES.dir, query: 'qualified person ensures each batch', anchor: 'Article 99' }];
    const strict = createCorpus({ pool: app, store, clamd: localClamd(), ai, regression: missing, today: () => day });
    const release = (await strict.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir] }, ctx)) as { id: string };
    const run = await strict.runRegression(actor, release.id, ctx);
    expect(run).toMatchObject({ passed: false, current: true });
    expect(typeof run === 'object' && run.results.find((r) => r.anchor === 'Article 99')?.rank).toBeNull();
    expect(await strict.activateRelease(actor, release.id, 'No debería', ctx)).toBe('regression_failed');

    const uncovered = createCorpus({ pool: app, store, clamd: localClamd(), ai, regression: QUERIES.slice(0, 2), today: () => day });
    expect(await uncovered.runRegression(actor, release.id, ctx)).toMatchObject({ passed: false, uncovered: [CODES.dir] });
    // A run of another query set does not count for the set in force.
    expect((await corpus.releaseDetail(actor.userId, release.id))?.blockers).toEqual(['regression_missing']);
  });

  it('keeps the active release as it froze it when a date changes: a warning and one draft release in today’s states', async () => {
    const active = (await corpus.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir, set.future] }, ctx)) as { id: string };
    await corpus.runRegression(actor, active.id, ctx);
    expect(await corpus.activateRelease(actor, active.id, 'Con la sucesora', ctx)).toBe('done');
    const frozen = (await corpus.releaseDetail(actor.userId, active.id)) as ReleaseDetail;

    // The successor turns out to apply earlier, and the old directive to end then.
    expect(await corpus.changeDates(actor, set.future, { draft: false, effectiveFrom: '2026-12-01', effectiveTo: null }, 'Aplicable antes de lo previsto', ctx)).toBe('done');
    expect(await corpus.changeDates(actor, set.dir, { draft: false, effectiveFrom: '2005-01-01', effectiveTo: '2026-12-01' }, 'Fecha de derogación corregida', ctx)).toBe('done');
    expect(await corpus.changeDates(actor, set.future, { draft: false, effectiveFrom: '2026-12-01', effectiveTo: null }, 'Igual', ctx)).toBe('unchanged');

    const after = (await corpus.releaseDetail(actor.userId, active.id)) as ReleaseDetail;
    expect(after).toMatchObject({ status: 'active', manifestSha256: frozen.manifestSha256 });
    expect(after.itemsDetail.map((i) => [i.versionId, i.state, i.stateToday])).toEqual(
      expect.arrayContaining([
        [set.dir, 'current', 'superseded'],
        [set.future, 'adopted_future', 'current'],
      ]),
    );
    const warnings = (await platformEventsAbout(active.id)).filter((e) => e.action === 'corpus.release.outdated');
    // The first correction alone left two current versions of the directive: a warning without a release.
    expect(warnings.map((w) => (w.new_values as { conflict: string | null }).conflict)).toEqual(['duplicate_state', null]);
    const draftId = (warnings[1]?.new_values as { draft_release_id: string }).draft_release_id;
    const draft = (await corpus.releaseDetail(actor.userId, draftId)) as ReleaseDetail;
    expect(draft).toMatchObject({ status: 'draft', origin: 'date_change', asOf: day });
    expect(Object.fromEntries(draft.itemsDetail.map((i) => [i.versionId, i.state]))).toMatchObject({ [set.dir]: 'superseded', [set.future]: 'current' });
    expect(draft.blockers).toEqual(['regression_missing']);

    // The date check finds nothing more to do the same day: no second draft, no second warning.
    await corpus.jobKinds()[DATE_CHECK_JOB]?.run({ id: randomUUID(), kind: DATE_CHECK_JOB, organizationId: null, subjectId: active.id, attempt: 1, maxAttempts: 5, token: '' }, new AbortController().signal);
    expect((await platformEventsAbout(active.id)).filter((e) => e.action === 'corpus.release.outdated')).toHaveLength(2);
  });

  it('is searched by every organization, each hit with its source, frozen state and attribution; none writes the corpus', async () => {
    const org = randomUUID();
    const db = schemaDb(app, 'corpus');
    const found = await withTenant(db, org, null, (trx) => searchActiveRelease(trx, { query: 'qualified person batch' }));
    expect(found?.release.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(found?.hits[0]).toMatchObject({ sourceCode: CODES.dir, sectionPath: ['CHAPTER IV', 'Article 51'], attribution: '© Synthetic for tests' });
    expect(['current', 'adopted_future', 'superseded']).toContain(found?.hits[0]?.state);
    await expect(withTenant(db, org, null, (trx) => sql`insert into corpus.sources (id, code, title, publisher, licence, attribution, anchor_profile, created_by) values (gen_random_uuid(), ${unique('x')}, 'x', 'ema', 'ema-reuse', 'x', 'ich-decimal', gen_random_uuid())`.execute(trx))).rejects.toThrow(/row-level security/);
  });
});

describe('licences', () => {
  it('only admit reuse with attribution, so no PIC/S text can enter: the database checks it as well', async () => {
    const insert = (publisher: string, licence: string) =>
      owner.query("insert into corpus.sources (id, code, title, publisher, licence, attribution, anchor_profile, created_by) values ($1, $2, 'PI 041', $3, $4, '©', 'ich-decimal', $1)", [randomUUID(), unique('pics'), publisher, licence]);
    await expect(insert('pics', 'pics')).rejects.toThrow(/check constraint/);
    await expect(insert('ema', 'cc-by-4.0')).rejects.toThrow(/check constraint/);
    const source = randomUUID();
    await owner.query("insert into corpus.sources (id, code, title, publisher, licence, attribution, anchor_profile, created_by) values ($1, $2, 'T', 'ema', 'ema-reuse', '©', 'ich-decimal', $1)", [source, unique('ok')]);
    await expect(
      owner.query("insert into corpus.source_versions (id, source_id, edition, language, url, draft, created_by) values ($1, $2, 'E', 'en', 'https://picscheme.org/docs/pi041.pdf', true, $2)", [randomUUID(), source]),
    ).rejects.toThrow(/check constraint/);
  });
});