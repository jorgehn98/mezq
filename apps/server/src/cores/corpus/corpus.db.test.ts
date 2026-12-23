import { createHash, randomUUID } from 'node:crypto';
import type { CorpusVersionView, ReleaseDetail } from '@mezq/contracts/corpus';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { callsOf, fakeAi, platformBudget } from '../ai/testing/db.ts';
import { platformEventsAbout } from '../audit/testing.ts';
import { holdOperatorEnd, operatorActor, setAccountStatus } from '../identity/testing.ts';
import { deleteCorpusText, setCorpusTextPipeline, storedCorpusChunks, storedCorpusTextSha256 } from '../knowledge/testing/db.ts';
import { canonicalJson, type CanonicalJson } from '../../kernel/hash.ts';
import { schemaDb } from '../../kernel/db.ts';
import { startJobWorker } from '../../kernel/jobs/worker.ts';
import { jobsOf } from '../../kernel/testing/jobs.ts';
import { createObjectStore, StorageError, type ObjectStore } from '../../kernel/storage.ts';
import { withPlatform, withTenant } from '../../kernel/tenant.ts';
import { localClamd } from '../../kernel/testing/clamd.ts';
import { blockedBy, queuedJobs, urls } from '../../kernel/testing/db.ts';
import { localStorageConfig } from '../../kernel/testing/local-db.ts';
import { pdf } from '../../kernel/testing/uploads.ts';
import { dayOf, startOfDay } from './rules.ts';
import { ExtractionError } from '../knowledge/index.ts';
import { CORPUS_BUCKET, createCorpus, DATE_CHECK_JOB, EXTRACT_JOB, QUARANTINE_BUCKET, quarantineKey, RECEIVE_STALE_MS, SCAN_JOB, UPLOAD_CLEANUP_JOB, searchActiveRelease, type Actor, type Corpus } from './index.ts';
import type { RegressionQuery } from './regression.ts';
import { textPdf } from '../knowledge/testing/documents.ts';
import { chapterPdf, directivePdf, guidelinePdf } from './testing.ts';

// The corpus core on the local stack (CRP-D1..D6): a source version's PDF through quarantine, clamd,
// the structural check, extraction with its anchor profile and indexing on the platform's budget;
// releases that freeze states, texts and their manifest's hash; the regression and the activation's
// other conditions; the one lock of releases; date changes that never touch the active release; and
// every organization reading it. The corpus' jobs run only in this file's workers, and only this file
// activates releases.

vi.setConfig({ testTimeout: 90_000 });

const app = new pg.Pool({ connectionString: urls.app, max: 8 });
const owner = new pg.Pool({ connectionString: urls.admin, max: 4 });
afterAll(() => Promise.all([app.end(), owner.end()]));
const real = createObjectStore(localStorageConfig());
/** Storage as the core sees it; a test may replace some of its calls for a while. */
const faults: Partial<ObjectStore> = {};
const store: ObjectStore = {
  put: (...args) => (faults.put ?? real.put)(...args),
  get: (...args) => (faults.get ?? real.get)(...args),
  copy: (...args) => real.copy(...args),
  delete: (...args) => (faults.delete ?? real.delete)(...args),
};
/** Deletions that end only once two are under way at the same time: one after another would never end. */
function together(): ObjectStore['delete'] {
  let release!: () => void;
  const both = new Promise<void>((resolve) => (release = resolve));
  let started = 0;
  return async () => {
    if (++started === 2) release();
    await both;
  };
}
const { ai, fake } = fakeAi(app, {}, { embeddingRecords: true });
beforeAll(() => platformBudget(owner));

const day = '2026-12-18';
// The regression's sources, with codes of this run.
const RUN = randomUUID().slice(0, 8);
const CODES = { ch1: `test-ch1-${RUN}`, q9: `test-q9-${RUN}`, dir: `test-dir-${RUN}` };
const QUERIES: RegressionQuery[] = [
  { source: CODES.ch1, query: 'root cause analysis during the investigation of deviations', anchor: '1.4' },
  { source: CODES.q9, query: 'identification of hazards and evaluation of risks', anchor: '4.3' },
  { source: CODES.dir, query: 'qualified person ensures each batch was manufactured and checked', anchor: 'Article 51' },
];
const services = { pool: app, store, clamd: localClamd(), today: () => day };
const corpus = createCorpus({ ...services, ai, regression: QUERIES });
const ctx = { ip: '192.0.2.1', requestId: 'req-corpus' };
const operator = (): Promise<Actor> => operatorActor();
const LOCK = "select pg_advisory_xact_lock(hashtextextended('corpus.releases', 0))";

/** A version as the console lists it. */
async function versionOf(c: Corpus, actor: Actor, versionId: string): Promise<CorpusVersionView | undefined> {
  let cursor: string | undefined;
  for (;;) {
    const page = await c.listSources(actor.userId, { cursor, limit: 100 });
    if (page === 'invalid') throw new Error('invalid page');
    const found = page.items.flatMap((s) => s.versions).find((v) => v.id === versionId);
    if (found || page.nextCursor === null) return found;
    cursor = page.nextCursor;
  }
}

/** Runs the version's jobs, and no other's, until `done` holds for it (by default, until it stops moving). */
async function settle(c: Corpus, actor: Actor, versionId: string, done = (v: CorpusVersionView) => !['receiving', 'scanning', 'extracting', 'indexing'].includes(v.state)) {
  const worker = startJobWorker(app, c.jobKinds(), { idleMs: 50, subjectId: versionId });
  try {
    let last: CorpusVersionView | undefined;
    for (let tries = 0; tries < 600; tries++) {
      last = await versionOf(c, actor, versionId);
      if (last && done(last)) return last;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`the version did not settle: ${last?.state ?? 'missing'} ${last?.failure?.code ?? ''}`);
  } finally {
    await worker.stop();
  }
}

const stream = (bytes: Uint8Array) => new Response(bytes).body;

/** Whether the quarantine still holds the version's PDF, under the key of the upload that counted. */
async function quarantined(versionId: string): Promise<boolean> {
  const { rows } = await owner.query<{ upload_token: string | null }>('select upload_token from corpus.source_versions where id = $1', [versionId]);
  const token = rows[0]?.upload_token;
  if (!token) throw new Error('no upload counted for this version');
  return (await real.get(QUARANTINE_BUCKET, quarantineKey(versionId, token))) !== null;
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const unique = (code: string) => `${code}-${randomUUID().slice(0, 8)}`;
type Dates = { draft: boolean; effectiveFrom: string | null; effectiveTo: string | null };
const CURRENT: Dates = { draft: false, effectiveFrom: '2020-01-01', effectiveTo: null };

/** A source of `profile`. */
async function sourceOf(c: Corpus, actor: Actor, code: string, profile: 'eudralex-numbered' | 'ich-decimal' | 'eurlex-articles') {
  const publisher = profile === 'eurlex-articles' ? 'eur-lex' : profile === 'ich-decimal' ? 'ich' : 'european-commission';
  const licence = { 'eur-lex': 'eu-decision-2011-833', ich: 'ich-reuse', 'european-commission': 'cc-by-4.0' }[publisher] as 'cc-by-4.0';
  const source = await c.createSource(actor, { code, title: `Synthetic ${code}`, publisher, licence, attribution: '© Synthetic for tests', anchorProfile: profile }, ctx);
  if (typeof source !== 'object') throw new Error(source);
  return source.id;
}

/**
 * Uploads a version's PDF. The corpus takes one upload at a time across the platform (CRP-D3) and
 * http/corpus-ops.db.test.ts uploads meanwhile: a busy answer is waited out (at most 30 s). It cancels
 * the body it was given, so each attempt sends a stream of its own. Every upload of this file goes through here but the one that must find it busy.
 */
async function receive(c: Corpus, actor: Actor, versionId: string, body: Uint8Array | (() => ReadableStream<Uint8Array>)) {
  for (let tries = 0; ; tries++) {
    const answer = await c.receiveFile(actor, versionId, 'test.pdf', typeof body === 'function' ? body() : stream(body), ctx);
    if (answer !== 'uploads_busy' || tries >= 300) return answer;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** A version of `sourceId` with its PDF uploaded and settled. */
async function versionWith(c: Corpus, actor: Actor, sourceId: string, bytes: Buffer, dates: Dates = CURRENT, edition = 'Test edition', newRevision = false) {
  const version = await c.createVersion(actor, sourceId, { edition, language: 'en', url: 'https://health.ec.europa.eu/test.pdf', newRevision, ...dates }, ctx);
  if (typeof version !== 'object') throw new Error(version);
  expect(await receive(c, actor, version.id, bytes)).toBe('done');
  return { versionId: version.id, version: await settle(c, actor, version.id) };
}

/** A source of `profile` with one version uploaded and settled. */
async function loaded(c: Corpus, actor: Actor, input: { code: string; profile: 'eudralex-numbered' | 'ich-decimal' | 'eurlex-articles'; bytes: Buffer; dates?: Dates }) {
  const sourceId = await sourceOf(c, actor, input.code, input.profile);
  return { sourceId, ...(await versionWith(c, actor, sourceId, input.bytes, input.dates)) };
}

/** A connection that holds the releases' lock, in a transaction the test commits when it wants. */
async function holdingLock() {
  const client = await owner.connect();
  await client.query('begin');
  await client.query(LOCK);
  return {
    query: (text: string, values?: unknown[]) => client.query(text, values),
    release: async () => {
      await client.query('commit');
      client.release();
    },
  };
}

/** Whether `promise` is still pending after `ms`. */
const pendingAfter = (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);

describe('a source version', () => {
  it('goes from its PDF to indexed: quarantine, clamd, structural check, its anchor profile, vectors on the platform’s budget, all audited', async () => {
    const actor = await operator();
    const bytes = guidelinePdf();
    const { versionId, version } = await loaded(corpus, actor, { code: unique('q9'), profile: 'ich-decimal', bytes });
    expect(version).toMatchObject({ state: 'indexed', sha256: sha(bytes), sizeBytes: bytes.length, chunks: 4, pagesWithoutText: 0, retryable: false, revision: 1 });
    expect(await quarantined(versionId)).toBe(false);
    expect((await store.get(CORPUS_BUCKET, versionId))?.size).toBe(bytes.length);
    expect((await storedCorpusChunks(owner, versionId)).map((r) => [r.section_path.at(-1), r.vectors])).toEqual([
      ['4.1 Responsibilities', 1],
      ['4.2 Initiating the Process', 1],
      ['4.3 Risk Assessment', 1],
      ['4.4 Risk Control', 1],
    ]);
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
    const actor = await operator();
    const sourceId = await sourceOf(corpus, actor, unique('dir'), 'eurlex-articles');
    const version = (await corpus.createVersion(actor, sourceId, { edition: 'E', language: 'en', url: 'https://eur-lex.europa.eu/x', draft: true, effectiveFrom: null, effectiveTo: null }, ctx)) as { id: string };
    expect(await receive(corpus, actor, version.id, Buffer.from('Article 1\n\nNot a PDF.'))).toBe('unsupported_format');
    // The refused upload gave the version back.
    expect(await versionOf(corpus, actor, version.id)).toMatchObject({ state: 'awaiting_file' });
    const active = pdf({ catalogExtra: '/OpenAction << /S /JavaScript /JS (app.alert(1)) >>' });
    expect(await receive(corpus, actor, version.id, active)).toBe('done');
    expect(await receive(corpus, actor, version.id, active)).toBe('conflict');
    expect(await settle(corpus, actor, version.id)).toMatchObject({ state: 'rejected', rejection: { code: 'pdf_javascript' } });
    expect(await quarantined(version.id)).toBe(false);
    expect(await store.get(CORPUS_BUCKET, version.id)).toBeNull();
    // The same edition and language once per source, unless it is a new revision.
    const again = { edition: 'E', language: 'en' as const, url: 'https://eur-lex.europa.eu/y', draft: true, effectiveFrom: null, effectiveTo: null };
    expect(await corpus.createVersion(actor, sourceId, again, ctx)).toBe('version_exists');
    const revision = (await corpus.createVersion(actor, sourceId, { ...again, newRevision: true }, ctx)) as { id: string };
    expect(await versionOf(corpus, actor, revision.id)).toMatchObject({ edition: 'E', revision: 2, state: 'awaiting_file' });
  });

  it('is written once: not even the table’s owner changes its file, its promotion or its text (CRP-D3)', async () => {
    const actor = await operator();
    const { versionId } = await loaded(corpus, actor, { code: unique('q9'), profile: 'ich-decimal', bytes: guidelinePdf() });
    // The application holds UPDATE on all of these columns: the trigger is what stops it too.
    const db = schemaDb(app, 'corpus');
    for (const change of [
      "sha256 = repeat('0', 64)",
      "file_name = 'otro.pdf'",
      'size_bytes = size_bytes + 1',
      'upload_token = gen_random_uuid()',
      "promoted_at = promoted_at - interval '1 day'",
      "content_sha256 = repeat('0', 64)",
      'chunks = chunks + 1',
    ]) {
      await expect(owner.query(`update corpus.source_versions set ${change} where id = $1`, [versionId]), change).rejects.toThrow(/immutable/);
      await expect(withPlatform(db, actor.userId, (trx) => sql`update corpus.source_versions set ${sql.raw(change)} where id = ${versionId}`.execute(trx)), change).rejects.toThrow(/immutable/);
    }
    await expect(owner.query("update corpus.source_versions set url = 'https://health.ec.europa.eu/otro.pdf' where id = $1", [versionId])).rejects.toThrow(/immutable/);
  });

  it('receives one PDF of the corpus at a time, without locking its version while the bytes travel', async () => {
    const actor = await operator();
    const sourceId = await sourceOf(corpus, actor, unique('q9'), 'ich-decimal');
    const [first, second] = [
      (await corpus.createVersion(actor, sourceId, { edition: 'A', language: 'en', url: 'https://www.ema.europa.eu/a', ...CURRENT }, ctx)) as { id: string },
      (await corpus.createVersion(actor, sourceId, { edition: 'B', language: 'en', url: 'https://www.ema.europa.eu/b', ...CURRENT }, ctx)) as { id: string },
    ];
    const bytes = guidelinePdf();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = () => {
      let step = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (step === 0) controller.enqueue(bytes.subarray(0, 100));
          else if (step === 1) {
            await gate;
            controller.enqueue(bytes.subarray(100));
          } else controller.close();
          step++;
        },
      });
    };
    // Another upload holds the corpus when this one starts, as another file's may: it waits, whole.
    await owner.query("update corpus.source_versions set state = 'receiving', receive_token = gen_random_uuid(), receiving_since = now() where id = $1", [second.id]);
    const uploading = receive(corpus, actor, first.id, slow);
    expect(await pendingAfter(uploading, 400)).toBe(true);
    expect((await versionOf(corpus, actor, first.id))?.state).toBe('awaiting_file');
    await owner.query("update corpus.source_versions set state = 'awaiting_file', receive_token = null, receiving_since = null where id = $1", [second.id]);
    await expect.poll(async () => (await versionOf(corpus, actor, first.id))?.state, { timeout: 10_000 }).toBe('receiving');
    // The console shows until when the reservation holds: RECEIVE_STALE_MS after it was taken.
    const until = Date.parse((await versionOf(corpus, actor, first.id))?.receivingUntil ?? '');
    expect(until - Date.now()).toBeGreaterThan(RECEIVE_STALE_MS - 60_000);
    expect(until - Date.now()).toBeLessThanOrEqual(RECEIVE_STALE_MS);
    expect(await corpus.receiveFile(actor, second.id, 'b.pdf', stream(bytes), ctx)).toBe('uploads_busy');
    // The version is not locked meanwhile: its dates can be corrected at once.
    expect(await corpus.changeDates(actor, first.id, { draft: false, effectiveFrom: '2021-01-01', effectiveTo: null }, 'Fecha de aplicación', ctx)).toBe('done');
    release();
    expect(await uploading).toBe('done');
    expect(await receive(corpus, actor, second.id, bytes)).toBe('done');
    await settle(corpus, actor, second.id);
    await settle(corpus, actor, first.id);
  });

  it('keeps each upload attempt’s quarantine apart: an attempt taken over never removes the bytes of the one that took it over', async () => {
    const actor = await operator();
    const sourceId = await sourceOf(corpus, actor, unique('q9'), 'ich-decimal');
    const version = (await corpus.createVersion(actor, sourceId, { edition: 'A', language: 'en', url: 'https://www.ema.europa.eu/a', ...CURRENT }, ctx)) as { id: string };
    const bytes = guidelinePdf();
    let cut!: () => void;
    const gate = new Promise<void>((resolve) => (cut = resolve));
    const dying = () => {
      let step = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (step++ === 0) return controller.enqueue(bytes.subarray(0, 100));
          await gate;
          controller.error(new Error('connection lost'));
        },
      });
    };
    const first = receive(corpus, actor, version.id, dying);
    await expect.poll(async () => (await versionOf(corpus, actor, version.id))?.state, { timeout: 10_000 }).toBe('receiving');
    // The first attempt looks dead: a second one takes the reservation over and finishes.
    await owner.query("update corpus.source_versions set receiving_since = now() - interval '20 minutes' where id = $1", [version.id]);
    expect(await receive(corpus, actor, version.id, bytes)).toBe('done');
    // Then the first one fails: it cleans only what it wrote.
    cut();
    expect(await first).toBe('upload_interrupted');
    expect(await settle(corpus, actor, version.id)).toMatchObject({ state: 'indexed', sha256: sha(bytes) });
  });

  it('removes the quarantined bytes of an attempt that died after storing them, once another attempt took its place', async () => {
    const actor = await operator();
    const sourceId = await sourceOf(corpus, actor, unique('q9'), 'ich-decimal');
    const version = (await corpus.createVersion(actor, sourceId, { edition: 'A', language: 'en', url: 'https://www.ema.europa.eu/a', ...CURRENT }, ctx)) as { id: string };
    const bytes = guidelinePdf();
    // The process dies right after Storage kept the bytes, before the version records them.
    faults.put = async (...args) => {
      await real.put(...args);
      return new Promise<void>(() => undefined);
    };
    let deadKey: string;
    try {
      void receive(corpus, actor, version.id, bytes);
      await expect.poll(async () => (await owner.query<{ token: string | null }>('select receive_token as token from corpus.source_versions where id = $1', [version.id])).rows[0]?.token, { timeout: 10_000 }).toBeTruthy();
      const token = (await owner.query<{ token: string }>('select receive_token as token from corpus.source_versions where id = $1', [version.id])).rows[0]?.token as string;
      deadKey = quarantineKey(version.id, token);
      await expect.poll(async () => (await real.get(QUARANTINE_BUCKET, deadKey)) !== null, { timeout: 10_000 }).toBe(true);
    } finally {
      delete faults.put;
    }
    // Its reservation expires; a new attempt takes it and finishes.
    await owner.query("update corpus.source_versions set receiving_since = now() - interval '20 minutes' where id = $1", [version.id]);
    expect(await receive(corpus, actor, version.id, bytes)).toBe('done');
    // The cleanup due for the dead attempt removes its key, and only its key.
    await corpus.jobKinds()[UPLOAD_CLEANUP_JOB]?.run({ id: randomUUID(), kind: UPLOAD_CLEANUP_JOB, organizationId: null, subjectId: version.id, attempt: 1, maxAttempts: 5, token: '' }, new AbortController().signal);
    expect(await real.get(QUARANTINE_BUCKET, deadKey)).toBeNull();
    expect(await quarantined(version.id)).toBe(true);
    expect(await settle(corpus, actor, version.id)).toMatchObject({ state: 'indexed' });
  });

  it('classifies attempts under the version’s lock: a reservation made while the cleanup runs keeps its PDF', async () => {
    const actor = await operator();
    const sourceId = await sourceOf(corpus, actor, unique('q9'), 'ich-decimal');
    const version = (await corpus.createVersion(actor, sourceId, { edition: 'A', language: 'en', url: 'https://www.ema.europa.eu/a', ...CURRENT }, ctx)) as { id: string };
    // An attempt that died long ago, its bytes left in quarantine.
    const [dead, fresh] = [randomUUID(), randomUUID()];
    await owner.query("update corpus.source_versions set state = 'receiving', receive_token = $2, receiving_since = now() - interval '20 minutes' where id = $1", [version.id, dead]);
    await owner.query('insert into corpus.upload_attempts (version_id, token) values ($1, $2)', [version.id, dead]);
    await real.put(QUARANTINE_BUCKET, quarantineKey(version.id, dead), Buffer.from('%PDF-dead'));
    // A new reservation is being made, holding the version's row, its bytes already on their way.
    await real.put(QUARANTINE_BUCKET, quarantineKey(version.id, fresh), Buffer.from('%PDF-fresh'));
    const reserving = await owner.connect();
    try {
      await reserving.query('begin');
      await reserving.query('select id from corpus.source_versions where id = $1 for update', [version.id]);
      await reserving.query('update corpus.source_versions set receive_token = $2, receiving_since = now() where id = $1', [version.id, fresh]);
      await reserving.query('insert into corpus.upload_attempts (version_id, token) values ($1, $2)', [version.id, fresh]);
      const cleaning = corpus.jobKinds()[UPLOAD_CLEANUP_JOB]?.run({ id: randomUUID(), kind: UPLOAD_CLEANUP_JOB, organizationId: null, subjectId: version.id, attempt: 1, maxAttempts: 5, token: '' }, new AbortController().signal) as Promise<void>;
      // The cleanup waits for the reservation instead of judging the attempts without it.
      expect(await pendingAfter(cleaning, 500)).toBe(true);
      await reserving.query('commit');
      await cleaning;
    } finally {
      reserving.release();
    }
    expect(await real.get(QUARANTINE_BUCKET, quarantineKey(version.id, dead))).toBeNull();
    expect(await real.get(QUARANTINE_BUCKET, quarantineKey(version.id, fresh))).not.toBeNull();
    expect((await owner.query<{ token: string }>('select token from corpus.upload_attempts where version_id = $1', [version.id])).rows.map((row) => row.token)).toEqual([fresh]);
    // Ends the simulated reservation, which would hold the corpus' one upload for 15 minutes.
    await owner.query("update corpus.source_versions set state = 'awaiting_file', receive_token = null, receiving_since = null where id = $1", [version.id]);
    await real.delete(QUARANTINE_BUCKET, quarantineKey(version.id, fresh));
  });

  it('cleans a settled version’s quarantine when removing it failed, and keeps trying while Storage fails', async () => {
    const actor = await operator();
    faults.delete = () => Promise.reject(new StorageError(503));
    let versionId: string;
    try {
      ({ versionId } = await loaded(corpus, actor, { code: unique('q9'), profile: 'ich-decimal', bytes: guidelinePdf() }));
      // Promoted and indexed, but its quarantine could not be removed.
      expect(await quarantined(versionId)).toBe(true);
      const failed = { id: randomUUID(), kind: SCAN_JOB, organizationId: null, subjectId: versionId, code: 'storage_failed' };
      // The failure handler propagates Storage's error, so it is tried again later.
      await expect(corpus.jobKinds()[SCAN_JOB]?.onFailure(failed as never)).rejects.toBeInstanceOf(StorageError);
      delete faults.delete;
      await corpus.jobKinds()[SCAN_JOB]?.onFailure(failed as never);
      expect(await quarantined(versionId)).toBe(false);
    } finally {
      delete faults.delete;
    }
  });

  it('removes the stored PDF of a version its extraction refuses', async () => {
    const actor = await operator();
    const refusing = createCorpus({ ...services, ai, extraction: () => Promise.reject(new ExtractionError('pdf_javascript')) });
    const { versionId, version } = await loaded(refusing, actor, { code: unique('q9'), profile: 'ich-decimal', bytes: guidelinePdf() });
    expect(version).toMatchObject({ state: 'rejected', rejection: { code: 'pdf_javascript' }, sha256: sha(guidelinePdf()) });
    // settle() stops its worker as soon as the version is rejected, which may hand the job back before it
    // removed the PDF, as a shutdown would: the next worker finishes.
    const worker = startJobWorker(app, refusing.jobKinds(), { idleMs: 50, subjectId: versionId });
    try {
      await expect.poll(() => real.get(CORPUS_BUCKET, versionId), { timeout: 20_000 }).toBeNull();
    } finally {
      await worker.stop();
    }
    // Left behind by a Storage that failed: the failure handler removes it.
    const cleanUp = () => refusing.jobKinds()[EXTRACT_JOB]?.onFailure({ id: randomUUID(), kind: EXTRACT_JOB, organizationId: null, subjectId: versionId, state: 'dead', code: 'storage_failed' });
    await real.put(CORPUS_BUCKET, versionId, Buffer.from('restos'));
    await cleanUp();
    expect(await real.get(CORPUS_BUCKET, versionId)).toBeNull();
    // Both copies at once, so they share one deadline inside the handler's 60 s.
    faults.delete = together();
    try {
      await cleanUp();
    } finally {
      delete faults.delete;
    }
  });

  it('fails visibly when the stored PDF is gone, and «Retry» extracts it once it is restored', async () => {
    const actor = await operator();
    faults.get = (bucket, key, options) => (bucket === CORPUS_BUCKET ? Promise.resolve(null) : real.get(bucket, key, options));
    let versionId: string;
    try {
      const gone = await loaded(corpus, actor, { code: unique('q9'), profile: 'ich-decimal', bytes: guidelinePdf() });
      expect(gone.version).toMatchObject({ state: 'failed', failure: { stage: 'extract', code: 'object_missing' }, retryable: true });
      ({ versionId } = gone);
    } finally {
      delete faults.get;
    }
    expect(await corpus.retryVersion(actor, versionId, ctx)).toBe('done');
    expect(await settle(corpus, actor, versionId)).toMatchObject({ state: 'indexed' });
    const attempts = async (kind: string) => (await jobsOf(owner, kind, versionId)).map((j) => j.maxAttempts);
    expect([await attempts(SCAN_JOB), await attempts(EXTRACT_JOB)]).toEqual([[13], [13, 13]]);
  });

  it('without the AI gateway, fails indexing visibly; the regression waits for every vector; «Retry» finishes it once there', async () => {
    const actor = await operator();
    const code = unique('q9');
    const offline = createCorpus({ ...services, regression: QUERIES });
    const { versionId, version } = await loaded(offline, actor, { code, profile: 'ich-decimal', bytes: guidelinePdf() });
    expect(version).toMatchObject({ state: 'failed', failure: { stage: 'index', code: 'indexing_unavailable' }, retryable: true, chunks: 4 });
    const release = (await offline.buildRelease(actor, { versionIds: [versionId] }, ctx)) as { id: string };
    expect(await offline.releaseDetail(actor.userId, release.id)).toMatchObject({ blockers: ['regression_missing', 'embeddings_missing'], missingEmbeddings: 4 });
    // With the gateway there, but vectors still missing: no run, which would not measure what evaluations search.
    const withQuery = createCorpus({ ...services, ai, regression: [{ source: code, query: 'identification of hazards and evaluation of risks', anchor: '4.3' }] });
    expect(await withQuery.runRegression(actor, release.id, ctx)).toBe('embeddings_missing');
    expect((await withQuery.releaseDetail(actor.userId, release.id))?.lastRegression).toBeNull();

    expect(await corpus.retryVersion(actor, versionId, ctx)).toBe('done');
    expect(await settle(corpus, actor, versionId)).toMatchObject({ state: 'indexed', retryable: false });
    expect(await withQuery.runRegression(actor, release.id, ctx)).toMatchObject({ passed: true });
    expect((await withQuery.releaseDetail(actor.userId, release.id))?.blockers).toEqual([]);
  });
});

describe('the console', () => {
  it('lists sources newest first, so the one just created is on the first page, and pages on by the last id', async () => {
    const actor = await operator();
    const older = await sourceOf(corpus, actor, unique('dir-order'), 'eudralex-numbered');
    const newer = await sourceOf(corpus, actor, unique('aaa-order'), 'eudralex-numbered');
    const first = await corpus.listSources(actor.userId, { limit: 1 });
    if (first === 'invalid') throw new Error('invalid page');
    // Another test may create one meanwhile; ours are still in creation order, the newest first.
    const ids: string[] = [];
    let page: typeof first = first;
    while (!ids.includes(older)) {
      ids.push(...page.items.map((s) => s.id));
      if (page.nextCursor === null) break;
      const next = await corpus.listSources(actor.userId, { cursor: page.nextCursor, limit: 1 });
      if (next === 'invalid') throw new Error('invalid page');
      page = next;
    }
    expect(ids.indexOf(newer)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(newer)).toBeLessThan(ids.indexOf(older));
    expect(await corpus.listSources(actor.userId, { cursor: 'dir-order', limit: 1 })).toBe('invalid');
  });
});

describe('releases', () => {
  let actor: Actor;
  beforeAll(async () => {
    actor = await operator();
  });
  let set: { ch1: string; q9: string; dir: string; future: string; dirSource: string };

  beforeAll(async () => {
    const ch1 = await loaded(corpus, actor, { code: CODES.ch1, profile: 'eudralex-numbered', bytes: chapterPdf() });
    const q9 = await loaded(corpus, actor, { code: CODES.q9, profile: 'ich-decimal', bytes: guidelinePdf() });
    const dir = await loaded(corpus, actor, { code: CODES.dir, profile: 'eurlex-articles', bytes: directivePdf(), dates: { draft: false, effectiveFrom: '2005-01-01', effectiveTo: '2028-12-24' } });
    // The directive's successor, adopted and not yet applicable.
    const next = await versionWith(corpus, actor, dir.sourceId, directivePdf(), { draft: false, effectiveFrom: '2028-12-24', effectiveTo: null }, 'Successor');
    set = { ch1: ch1.versionId, q9: q9.versionId, dir: dir.versionId, future: next.versionId, dirSource: dir.sourceId };
  }, 180_000);

  it('freezes each version’s state on its day, with what knowledge holds of its text, in the manifest’s hash', async () => {
    const built = (await corpus.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir, set.future] }, ctx)) as { id: string };
    const detail = (await corpus.releaseDetail(actor.userId, built.id)) as ReleaseDetail;
    expect(detail).toMatchObject({ status: 'draft', asOf: day, origin: 'operator', items: 4, pipelineVersion: 3, embeddingProfile: 'embedding-titan-v2-1024' });
    expect(Object.fromEntries(detail.itemsDetail.map((i) => [i.versionId, i.state]))).toEqual({ [set.ch1]: 'current', [set.q9]: 'current', [set.dir]: 'current', [set.future]: 'adopted_future' });
    const stored = await owner.query<{ manifest: CanonicalJson & { items: { version: { id: string; pipelineVersion: number; contentSha256: string } }[] }; manifest_sha256: string }>(
      'select manifest, manifest_sha256 from corpus.releases where id = $1',
      [built.id],
    );
    const row = stored.rows[0] as { manifest: CanonicalJson & { items: { version: { id: string; pipelineVersion: number; contentSha256: string } }[] }; manifest_sha256: string };
    expect(createHash('sha256').update(canonicalJson(row.manifest)).digest('hex')).toBe(row.manifest_sha256);
    expect(row.manifest_sha256).toBe(detail.manifestSha256);
    // Each item records the pipeline and text knowledge stored, read from its tables.
    const q9 = row.manifest.items.find((i) => i.version.id === set.q9);
    expect(q9?.version).toMatchObject({ pipelineVersion: 3, contentSha256: await storedCorpusTextSha256(owner, set.q9) });
    // On the day the successor applies, the old directive is superseded.
    const later = (await corpus.buildRelease(actor, { versionIds: [set.dir, set.future], asOf: '2028-12-24' }, ctx)) as { id: string };
    expect(Object.fromEntries(((await corpus.releaseDetail(actor.userId, later.id)) as ReleaseDetail).itemsDetail.map((i) => [i.versionId, i.state]))).toEqual({ [set.dir]: 'superseded', [set.future]: 'current' });
    expect(await corpus.buildRelease(actor, { versionIds: [randomUUID()] }, ctx)).toBe('not_found');
    // The picker tells an edition's languages apart.
    expect((await corpus.readyVersions(actor.userId)).find((v) => v.id === set.dir)).toMatchObject({ edition: 'Test edition', language: 'en', revision: 1 });
  });

  it('takes its items only in the transaction that creates it, and only versions of the item’s source', async () => {
    const built = (await corpus.buildRelease(actor, { versionIds: [set.q9] }, ctx)) as { id: string };
    const db = schemaDb(app, 'corpus');
    // The platform's scope cannot add an item later, nor can the table's owner.
    await expect(
      withPlatform(db, actor.userId, (trx) => sql`insert into corpus.release_items (release_id, source_version_id, source_id, state) values (${built.id}, ${set.dir}, ${set.dirSource}, 'current')`.execute(trx)),
    ).rejects.toThrow(/only when it is created/);
    await expect(owner.query("insert into corpus.release_items (release_id, source_version_id, source_id, state) values ($1, $2, $3, 'current')", [built.id, set.dir, set.dirSource])).rejects.toThrow(/only when it is created/);
    // Even in the creating transaction, an item's version belongs to its source.
    const client = await owner.connect();
    try {
      await client.query('begin');
      const id = randomUUID();
      await client.query(
        "insert into corpus.releases (id, number, as_of, origin, embedding_profile, pipeline_version, manifest, manifest_sha256, created_by) values ($1, 900000 + floor(random() * 99999)::int, '2026-12-18', 'operator', 'p', 2, '{}', repeat('0', 64), $2)",
        [id, actor.userId],
      );
      await expect(client.query("insert into corpus.release_items (release_id, source_version_id, source_id, state) values ($1, $2, $3, 'current')", [id, set.q9, set.dirSource])).rejects.toThrow(/foreign key/);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('refuses versions extracted by different pipelines, and notices a frozen text that is no longer there', async () => {
    // A second revision of the guideline's edition, its text marked as from an older pipeline.
    const q9Source = (await owner.query<{ source_id: string }>('select source_id from corpus.source_versions where id = $1', [set.q9])).rows[0]?.source_id as string;
    const older = await versionWith(corpus, actor, q9Source, guidelinePdf(), { draft: true, effectiveFrom: null, effectiveTo: null }, 'Test edition', true);
    await setCorpusTextPipeline(owner, older.versionId, 1);
    expect(await corpus.buildRelease(actor, { versionIds: [set.ch1, older.versionId] }, ctx)).toBe('mixed_pipeline');
    const alone = (await corpus.buildRelease(actor, { versionIds: [older.versionId] }, ctx)) as { id: string };
    // The release's detail names the revision of each version it froze.
    expect(await corpus.releaseDetail(actor.userId, alone.id)).toMatchObject({ pipelineVersion: 1, itemsDetail: [{ versionId: older.versionId, edition: 'Test edition', revision: 2 }] });

    // A draft whose frozen text the table's owner removed (the application cannot): it is never activated.
    const run = createCorpus({ ...services, ai, regression: [{ source: CODES.q9, query: 'identification of hazards and evaluation of risks', anchor: '4.3' }] });
    const doomed = await versionWith(corpus, actor, q9Source, guidelinePdf(), { draft: true, effectiveFrom: null, effectiveTo: null }, 'Doomed');
    const draft = (await corpus.buildRelease(actor, { versionIds: [doomed.versionId] }, ctx)) as { id: string };
    expect(await run.runRegression(actor, draft.id, ctx)).toMatchObject({ passed: true });
    await deleteCorpusText(owner, doomed.versionId);
    expect((await run.releaseDetail(actor.userId, draft.id))?.blockers).toContain('texts_changed');
    expect(await run.activateRelease(actor, draft.id, 'No debería', ctx)).not.toBe('done');
  });

  it('is activated only after the regression in force passes, with a reason; it is then immutable and the next one retires it', async () => {
    const first = (await corpus.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir] }, ctx)) as { id: string };
    expect(await corpus.activateRelease(actor, first.id, 'Primera release', ctx)).toBe('regression_missing');
    const run = await corpus.runRegression(actor, first.id, ctx);
    expect(run).toMatchObject({ passed: true, current: true, uncovered: [] });
    expect(typeof run === 'object' && run.results.map((r) => [r.versionId, r.anchor, r.rank !== null && r.rank <= 5])).toEqual([
      [set.ch1, '1.4', true],
      [set.q9, '4.3', true],
      [set.dir, 'Article 51', true],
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
    await expect(withPlatform(schemaDb(app, 'corpus'), actor.userId, (trx) => sql`update corpus.release_items set state = 'draft' where release_id = ${first.id}`.execute(trx))).rejects.toThrow(/permission denied/);

    const second = (await corpus.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir] }, ctx)) as { id: string };
    await corpus.runRegression(actor, second.id, ctx);
    expect(await corpus.activateRelease(actor, second.id, 'Sustituye a la primera', ctx)).toBe('done');
    expect(await corpus.releaseDetail(actor.userId, first.id)).toMatchObject({ status: 'retired' });
    expect((await platformEventsAbout(second.id)).at(-1)).toMatchObject({ old_values: { active_release_id: first.id } });
  });

  it('asks more questions than the gateway embeds in one call, in batches of one run', async () => {
    const calls: number[] = [];
    const counting = { embed: (input: Parameters<typeof ai.embed>[0]) => (calls.push(input.texts.length), ai.embed(input)) };
    // The last one has the only anchor that is not there: its vector and its answer are its own.
    const many: RegressionQuery[] = Array.from({ length: 65 }, (_, i) => ({ source: CODES.q9, query: `identification of hazards and evaluation of risks, question ${i}`, anchor: i === 64 ? '9.9' : '4.3' }));
    const c = createCorpus({ ...services, ai: counting, regression: many });
    const release = (await c.buildRelease(actor, { versionIds: [set.q9] }, ctx)) as { id: string };
    const run = await c.runRegression(actor, release.id, ctx);
    expect(calls).toEqual([64, 1]);
    expect(typeof run === 'object' && run.results.map((r) => r.query)).toEqual(many.map((q) => q.query));
    expect(typeof run === 'object' && run.results.filter((r) => r.rank === null).map((r) => r.anchor)).toEqual(['9.9']);
    expect((await platformEventsAbout(release.id)).filter((e) => e.action === 'corpus.release.regression_run')).toHaveLength(1);
  });

  it('is not activated when a question misses its anchor, a source has no question, or the query set changed', async () => {
    const missing: RegressionQuery[] = [...QUERIES.slice(0, 2), { source: CODES.dir, query: 'qualified person ensures each batch', anchor: 'Article 99' }];
    const strict = createCorpus({ ...services, ai, regression: missing });
    const release = (await strict.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir] }, ctx)) as { id: string };
    const run = await strict.runRegression(actor, release.id, ctx);
    expect(run).toMatchObject({ passed: false, current: true });
    expect(typeof run === 'object' && run.results.find((r) => r.anchor === 'Article 99')?.rank).toBeNull();
    expect(await strict.activateRelease(actor, release.id, 'No debería', ctx)).toBe('regression_failed');

    const uncovered = createCorpus({ ...services, ai, regression: QUERIES.slice(0, 2) });
    expect(await uncovered.runRegression(actor, release.id, ctx)).toMatchObject({ passed: false, uncovered: [CODES.dir] });
    expect((await corpus.releaseDetail(actor.userId, release.id))?.blockers).toEqual(['regression_missing']);
  });

  it('asks every current or adopted version for its anchor: a draft of the source that has it does not answer for them', async () => {
    const code = unique('mix');
    const sourceId = await sourceOf(corpus, actor, code, 'eudralex-numbered');
    // The version in force came out without the paragraph; the draft has it.
    const inForce = await versionWith(corpus, actor, sourceId, directivePdf(), CURRENT, 'In force');
    const draft = await versionWith(corpus, actor, sourceId, chapterPdf(), { draft: true, effectiveFrom: null, effectiveTo: null }, 'Draft');
    const perVersion = createCorpus({ ...services, ai, regression: [{ source: code, query: 'root cause analysis during the investigation of deviations', anchor: '1.4' }] });
    const release = (await perVersion.buildRelease(actor, { versionIds: [inForce.versionId, draft.versionId] }, ctx)) as { id: string };
    const run = await perVersion.runRegression(actor, release.id, ctx);
    expect(run).toMatchObject({ passed: false, results: [{ versionId: inForce.versionId, state: 'current', rank: null }] });
    // A source with only its draft is answered by the draft.
    const draftOnly = (await perVersion.buildRelease(actor, { versionIds: [draft.versionId] }, ctx)) as { id: string };
    expect(await perVersion.runRegression(actor, draftOnly.id, ctx)).toMatchObject({ passed: true, results: [{ versionId: draft.versionId, state: 'draft' }] });
  });

  it('keeps the active release as it froze it when a date changes: a warning, one draft release in today’s states, and the console’s alert', async () => {
    const active = (await corpus.buildRelease(actor, { versionIds: [set.ch1, set.q9, set.dir, set.future] }, ctx)) as { id: string };
    await corpus.runRegression(actor, active.id, ctx);
    expect(await corpus.activateRelease(actor, active.id, 'Con la sucesora', ctx)).toBe('done');
    const frozen = (await corpus.releaseDetail(actor.userId, active.id)) as ReleaseDetail;
    expect(await corpus.alerts(actor.userId)).toEqual([]);

    // The successor turns out to apply earlier: two current versions of the directive, no release yet.
    expect(await corpus.changeDates(actor, set.future, { draft: false, effectiveFrom: '2026-12-01', effectiveTo: null }, 'Aplicable antes de lo previsto', ctx)).toBe('done');
    expect(await corpus.alerts(actor.userId)).toEqual([{ kind: 'outdated', releaseId: active.id, number: frozen.number, items: 1, draftReleaseId: null, conflict: 'duplicate_state' }]);
    // Correcting something else while the conflict lasts warns again: nothing says the first warning was recorded (CRP-D5).
    const unrelated = (await corpus.createVersion(actor, await sourceOf(corpus, actor, unique('unrelated'), 'ich-decimal'), { edition: 'A', language: 'en', url: 'https://www.ema.europa.eu/a', ...CURRENT }, ctx)) as { id: string };
    expect(await corpus.changeDates(actor, unrelated.id, { ...CURRENT, effectiveFrom: '2021-01-01' }, 'Corregida', ctx)).toBe('done');
    expect(await corpus.changeDates(actor, set.dir, { draft: false, effectiveFrom: '2005-01-01', effectiveTo: '2026-12-01' }, 'Fecha de derogación corregida', ctx)).toBe('done');
    expect(await corpus.changeDates(actor, set.future, { draft: false, effectiveFrom: '2026-12-01', effectiveTo: null }, 'Igual', ctx)).toBe('unchanged');

    const after = (await corpus.releaseDetail(actor.userId, active.id)) as ReleaseDetail;
    expect(after).toMatchObject({ status: 'active', outdated: true, manifestSha256: frozen.manifestSha256 });
    expect(after.itemsDetail.map((i) => [i.versionId, i.state, i.stateToday])).toEqual(
      expect.arrayContaining([
        [set.dir, 'current', 'superseded'],
        [set.future, 'adopted_future', 'current'],
      ]),
    );
    const warnings = (await platformEventsAbout(active.id)).filter((e) => e.action === 'corpus.release.outdated');
    expect(warnings.map((w) => (w.new_values as { conflict: string | null }).conflict)).toEqual(['duplicate_state', 'duplicate_state', null]);
    const draftId = (warnings[2]?.new_values as { draft_release_id: string }).draft_release_id;
    expect(await corpus.alerts(actor.userId)).toEqual([{ kind: 'outdated', releaseId: active.id, number: frozen.number, items: 2, draftReleaseId: draftId, conflict: null }]);
    const listed = await corpus.listReleases(actor.userId, { limit: 100 });
    expect(listed !== 'invalid' && listed.items.find((r) => r.id === active.id)).toMatchObject({ status: 'active', outdated: true });
    const draft = (await corpus.releaseDetail(actor.userId, draftId)) as ReleaseDetail;
    expect(draft).toMatchObject({ status: 'draft', origin: 'date_change', asOf: day, outdated: false });
    expect(Object.fromEntries(draft.itemsDetail.map((i) => [i.versionId, i.state]))).toMatchObject({ [set.dir]: 'superseded', [set.future]: 'current' });

    // The date check finds nothing more to do the same day: no second draft, no second warning.
    await corpus.jobKinds()[DATE_CHECK_JOB]?.run({ id: randomUUID(), kind: DATE_CHECK_JOB, organizationId: null, subjectId: active.id, attempt: 1, maxAttempts: 5, token: '' }, new AbortController().signal);
    expect((await platformEventsAbout(active.id)).filter((e) => e.action === 'corpus.release.outdated')).toHaveLength(3);

    // Nor on a later day: the console still links that draft, and correcting a version outside the
    // active release makes no second one.
    const tomorrow = createCorpus({ ...services, ai, regression: QUERIES, today: () => '2026-12-19' });
    expect(await tomorrow.alerts(actor.userId)).toEqual([{ kind: 'outdated', releaseId: active.id, number: frozen.number, items: 2, draftReleaseId: draftId, conflict: null }]);
    const outside = await sourceOf(corpus, actor, unique('out'), 'ich-decimal');
    const other = (await corpus.createVersion(actor, outside, { edition: 'A', language: 'en', url: 'https://www.ema.europa.eu/a', ...CURRENT }, ctx)) as { id: string };
    expect(await tomorrow.changeDates(actor, other.id, { ...CURRENT, effectiveFrom: '2021-01-01' }, 'Corregida', ctx)).toBe('done');
    expect((await platformEventsAbout(active.id)).filter((e) => e.action === 'corpus.release.outdated')).toHaveLength(3);
    // The same states with another date in the manifest are another release: the draft no longer is today's.
    expect(await tomorrow.changeDates(actor, set.dir, { draft: false, effectiveFrom: '2005-01-02', effectiveTo: '2026-12-01' }, 'Un día después', ctx)).toBe('done');
    expect((await tomorrow.alerts(actor.userId))[0]?.draftReleaseId).not.toBe(draftId);
    expect(await tomorrow.changeDates(actor, set.dir, { draft: false, effectiveFrom: '2005-01-01', effectiveTo: '2026-12-01' }, 'Como estaba', ctx)).toBe('done');
    expect((await tomorrow.alerts(actor.userId))[0]?.draftReleaseId).toBe(draftId);

    // Activating the draft of today's states clears the alert.
    await corpus.runRegression(actor, draftId, ctx);
    expect(await corpus.activateRelease(actor, draftId, 'Estados de hoy', ctx)).toBe('done');
    expect(await corpus.alerts(actor.userId)).toEqual([]);
  });

  it('never takes a failed date check as done: it is recorded and another one is queued', async () => {
    const releaseId = randomUUID();
    const jobId = randomUUID();
    await corpus.jobKinds()[DATE_CHECK_JOB]?.onFailure({ id: jobId, kind: DATE_CHECK_JOB, organizationId: null, subjectId: releaseId, code: 'lease_expired' } as never);
    expect(await queuedJobs(DATE_CHECK_JOB, releaseId)).toEqual([`${DATE_CHECK_JOB}:${releaseId}:after:${jobId}`]);
    expect((await platformEventsAbout(releaseId)).map((e) => [e.action, e.actor_role, (e.new_values as { code: string }).code])).toEqual([['corpus.release.date_check_failed', 'system', 'lease_expired']]);
  });

  it('is searched by every organization, each hit with its source, frozen state and attribution; none writes the corpus', async () => {
    const org = randomUUID();
    const db = schemaDb(app, 'corpus');
    const found = await withTenant(db, org, null, (trx) => searchActiveRelease(trx, { query: 'qualified person batch' }));
    expect(found?.release.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(found?.hits[0]).toMatchObject({ sourceCode: CODES.dir, sectionPath: ['CHAPTER IV', 'Article 51'], attribution: '© Synthetic for tests' });
    await expect(withTenant(db, org, null, (trx) => sql`insert into corpus.sources (id, code, title, publisher, licence, attribution, anchor_profile, created_by) values (gen_random_uuid(), ${unique('x')}, 'x', 'ema', 'ema-reuse', 'x', 'ich-decimal', gen_random_uuid())`.execute(trx))).rejects.toThrow(/row-level security/);
  });

  it('searches only the items in the states asked for, before ranking: an evaluation reads current ones only', async () => {
    const code = unique('states');
    const sourceId = await sourceOf(corpus, actor, code, 'eudralex-numbered');
    // The version in force mentions the query once; the draft (the chapter) many times, so it ranks first.
    const weak = textPdf([{ lines: ['1.1 Storage', 'Products are stored at a controlled temperature in validated containers.', 'Storage records belong to the quality system.'] }]);
    const inForce = await versionWith(corpus, actor, sourceId, weak, CURRENT, 'In force');
    const draft = await versionWith(corpus, actor, sourceId, chapterPdf(), { draft: true, effectiveFrom: null, effectiveTo: null }, 'Draft');
    const mixed = (await corpus.buildRelease(actor, { versionIds: [inForce.versionId, draft.versionId] }, ctx)) as { id: string };
    // Made active as the tables' owner under the releases' lock: what is tested is the search, not the activation.
    const held = await holdingLock();
    await held.query("update corpus.releases set status = 'retired', retired_at = now() where status = 'active'");
    await held.query("update corpus.releases set status = 'active', activated_at = now(), activated_by = $2 where id = $1", [mixed.id, actor.userId]);
    await held.release();

    const db = schemaDb(app, 'corpus');
    const found = (limit: number, states?: ('current' | 'superseded')[]) =>
      withTenant(db, randomUUID(), null, (trx) => searchActiveRelease(trx, { query: 'quality system', limit, ...(states ? { states } : {}) }));
    const best = await found(1);
    expect(best?.release.id).toBe(mixed.id);
    expect(best?.hits.map((h) => [h.sourceId, h.state])).toEqual([[draft.versionId, 'draft']]);
    // Filtered before ranking, the one hit allowed is the version in force, not nothing.
    expect((await found(1, ['current']))?.hits.map((h) => [h.sourceId, h.state])).toEqual([[inForce.versionId, 'current']]);
    expect((await found(50, ['current']))?.hits.every((h) => h.sourceId === inForce.versionId)).toBe(true);
    expect((await found(50, ['superseded']))?.hits).toEqual([]);
  });

  /** Made active as the tables' owner, as readyDraft's tests do: what is tested is the check. */
  const activate = async (releaseId: string) => {
    const held = await holdingLock();
    await held.query("update corpus.releases set status = 'retired', retired_at = clock_timestamp() where status = 'active'");
    await held.query("update corpus.releases set status = 'active', activated_at = clock_timestamp(), activated_by = $2 where id = $1", [releaseId, actor.userId]);
    await held.release();
  };
  const warnings = async (releaseId: string) => (await platformEventsAbout(releaseId)).filter((e) => e.action === 'corpus.release.outdated');

  it('records the warning once per active release and drift, also when the operator had already made that draft', async () => {
    const { versionId } = await loaded(corpus, actor, { code: unique('early'), profile: 'ich-decimal', bytes: guidelinePdf(), dates: { ...CURRENT, effectiveTo: '2027-01-10' } });
    const build = async (asOf: string) => ((await corpus.buildRelease(actor, { versionIds: [versionId], asOf }, ctx)) as { id: string }).id;
    const [first, second, prepared] = [await build(day), await build(day), await build('2027-01-15')];
    const check = (today: string) =>
      createCorpus({ ...services, today: () => today }).jobKinds()[DATE_CHECK_JOB]?.run({ id: randomUUID(), kind: DATE_CHECK_JOB, organizationId: null, subjectId: first, attempt: 1, maxAttempts: 5, token: '' }, new AbortController().signal);
    await activate(first);
    for (const today of ['2027-01-10', '2027-01-10', '2027-01-11']) await check(today);
    expect((await warnings(first)).map((w) => w.new_values)).toEqual([expect.objectContaining({ day: '2027-01-10', outdated: 1, conflict: null })]);
    expect((await warnings(first))[0]?.new_values).not.toMatchObject({ draft_release_id: prepared });
    // Another release that becomes active with the same drift has its own warning.
    await activate(second);
    for (const today of ['2027-01-12', '2027-01-13']) await check(today);
    expect(await warnings(second)).toHaveLength(1);
    expect(await warnings(first)).toHaveLength(1);
  });

  it('never loses the warning of a conflict to a job that comes late: a correction made before it records it', async () => {
    const { sourceId, versionId } = await loaded(corpus, actor, { code: unique('late'), profile: 'ich-decimal', bytes: guidelinePdf() });
    const successor = await versionWith(corpus, actor, sourceId, guidelinePdf(), { ...CURRENT, effectiveFrom: '2027-03-01' }, 'Successor');
    const other = (await corpus.createVersion(actor, sourceId, { edition: 'Other', language: 'en', url: 'https://www.ema.europa.eu/o', ...CURRENT }, ctx)) as { id: string };
    const release = (await corpus.buildRelease(actor, { versionIds: [versionId, successor.versionId] }, ctx)) as { id: string };
    await activate(release.id);
    // The day both apply has come and its job has not run yet: an unrelated correction, then the one that solves it.
    const late = createCorpus({ ...services, today: () => '2027-03-01' });
    expect(await late.changeDates(actor, other.id, { ...CURRENT, effectiveFrom: '2021-01-01' }, 'Ajena', ctx)).toBe('done');
    expect(await late.changeDates(actor, versionId, { ...CURRENT, effectiveTo: '2027-03-01' }, 'Derogada por su sucesora', ctx)).toBe('done');
    expect((await warnings(release.id)).map((w) => (w.new_values as { conflict: string | null }).conflict)).toEqual(['duplicate_state', null]);
  });
});

describe('an operator who stops being one while a command of theirs runs (IDN-D10)', () => {
  it('leaves nothing of an upload that ends afterwards: the version waits for its PDF again, and nothing is recorded in their name', async () => {
    const [actor, other] = [await operator(), await operator()];
    const sourceId = await sourceOf(corpus, actor, unique('gone'), 'ich-decimal');
    const { id } = (await corpus.createVersion(actor, sourceId, { edition: 'E', language: 'en', url: 'https://health.ec.europa.eu/test.pdf', newRevision: false, ...CURRENT }, ctx)) as { id: string };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const bytes = guidelinePdf();
    const uploading = receive(corpus, actor, id, () => new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(bytes.subarray(0, 100));
        await gate;
        controller.enqueue(bytes.subarray(100));
        controller.close();
      },
    }));
    await vi.waitFor(async () => expect((await versionOf(corpus, other, id))?.state).toBe('receiving'), 60_000);
    const held = await holdOperatorEnd(actor.userId);
    release();
    await blockedBy(held.pid);
    await held.end();
    expect(await uploading).toBe('forbidden');
    expect(await versionOf(corpus, other, id)).toMatchObject({ state: 'awaiting_file', fileName: null });
    expect((await owner.query('select 1 from corpus.upload_attempts where version_id = $1', [id])).rowCount).toBe(0);
    expect((await platformEventsAbout(actor.userId)).map((e) => e.action)).not.toContain('corpus.version.uploaded');
    // Another operator uploads it at once.
    expect(await receive(corpus, other, id, bytes)).toBe('done');
    await settle(corpus, other, id);
  });

  it('is refused in every command, which waits for the withdrawal in course and changes nothing', async () => {
    const [actor, other] = [await operator(), await operator()];
    const { sourceId, versionId } = await loaded(corpus, other, { code: unique('refused'), profile: 'ich-decimal', bytes: guidelinePdf() });
    const draft = (await corpus.buildRelease(other, { versionIds: [versionId] }, ctx)) as { id: string };
    const spent = fake.inferences().length;
    const held = await holdOperatorEnd(actor.userId);
    const commands = [
      corpus.createSource(actor, { code: unique('no'), title: 'No', publisher: 'ich', licence: 'ich-reuse', attribution: '© ICH', anchorProfile: 'ich-decimal' }, ctx),
      corpus.createVersion(actor, sourceId, { edition: 'No', language: 'en', url: 'https://health.ec.europa.eu/no.pdf', newRevision: false, ...CURRENT }, ctx),
      corpus.receiveFile(actor, versionId, 'no.pdf', stream(guidelinePdf()), ctx),
    ];
    await blockedBy(held.pid, commands.length);
    await held.end();
    expect(await Promise.all(commands)).toEqual(Array(commands.length).fill('forbidden'));
    const afterwards = [
      await corpus.retryVersion(actor, versionId, ctx),
      await corpus.changeDates(actor, versionId, { draft: false, effectiveFrom: '2021-01-01', effectiveTo: null }, 'x', ctx),
      await corpus.buildRelease(actor, { versionIds: [versionId] }, ctx),
      await corpus.runRegression(actor, draft.id, ctx),
      await corpus.activateRelease(actor, draft.id, 'x', ctx),
    ];
    expect(afterwards).toEqual(Array(afterwards.length).fill('forbidden'));
    expect(fake.inferences().length).toBe(spent);
    expect(await platformEventsAbout(actor.userId)).toEqual([]);
  });

  it('is refused with a locked or a deactivated account too', async () => {
    for (const status of ['locked', 'deactivated'] as const) {
      const actor = await operator();
      await setAccountStatus(actor.userId, status);
      expect(await corpus.retryVersion(actor, randomUUID(), ctx)).toBe('forbidden');
    }
  });
});
describe('the releases’ lock (CRP-D5)', () => {
  let actor: Actor;
  beforeAll(async () => {
    actor = await operator();
  });

  /** A draft release of a fresh source with one current version, regression passed: ready to activate. */
  async function readyDraft() {
    const code = unique('lock');
    const { versionId } = await loaded(corpus, actor, { code, profile: 'ich-decimal', bytes: guidelinePdf() });
    const c = createCorpus({ ...services, ai, regression: [{ source: code, query: 'identification of hazards and evaluation of risks', anchor: '4.3' }] });
    const draft = (await c.buildRelease(actor, { versionIds: [versionId] }, ctx)) as { id: string };
    expect(await c.runRegression(actor, draft.id, ctx)).toMatchObject({ passed: true });
    return { c, versionId, draftId: draft.id };
  }

  /** Makes `releaseId` the active one as the table's owner, inside the transaction that holds the lock. */
  const activateIn = async (held: Awaited<ReturnType<typeof holdingLock>>, releaseId: string) => {
    await held.query("update corpus.releases set status = 'retired', retired_at = now() where status = 'active'");
    await held.query("update corpus.releases set status = 'active', activated_at = now(), activated_by = $2 where id = $1", [releaseId, actor.userId]);
  };

  it('makes a date correction wait, then check the release that became active meanwhile', async () => {
    const { versionId, draftId } = await readyDraft();
    const held = await holdingLock();
    await activateIn(held, draftId);
    const correcting = corpus.changeDates(actor, versionId, { draft: false, effectiveFrom: '2027-06-01', effectiveTo: null }, 'Se aplaza', ctx);
    expect(await pendingAfter(correcting, 500)).toBe(true);
    await held.release();
    expect(await correcting).toBe('done');
    expect((await platformEventsAbout(draftId)).map((e) => e.action)).toContain('corpus.release.outdated');
  });

  it('makes the date check wait, then check the release that became active meanwhile', async () => {
    const { versionId, draftId } = await readyDraft();
    const held = await holdingLock();
    await activateIn(held, draftId);
    await held.query('update corpus.source_versions set effective_from = $2 where id = $1', [versionId, '2027-06-01']);
    const checking = corpus.jobKinds()[DATE_CHECK_JOB]?.run({ id: randomUUID(), kind: DATE_CHECK_JOB, organizationId: null, subjectId: draftId, attempt: 1, maxAttempts: 5, token: '' }, new AbortController().signal) as Promise<void>;
    expect(await pendingAfter(checking, 500)).toBe(true);
    await held.release();
    await checking;
    expect((await platformEventsAbout(draftId)).map((e) => e.action)).toContain('corpus.release.outdated');
  });

  it('decides the day of the check with the database’s clock, so a server behind it at midnight loses none', async () => {
    const { versionId, draftId } = await readyDraft();
    const databaseDay = async () => dayOf((await owner.query<{ at: Date }>('select clock_timestamp() as at')).rows[0]?.at as Date);
    const today = await databaseDay();
    const held = await holdingLock();
    await activateIn(held, draftId);
    await held.query('update corpus.source_versions set effective_to = $2 where id = $1', [versionId, today]);
    await held.release();
    // The server is a moment behind: for it, the day has not come.
    vi.useFakeTimers({ toFake: ['Date'], now: startOfDay(today).getTime() - 300 });
    try {
      const behind = createCorpus({ pool: app, store, clamd: localClamd(), ai });
      await behind.jobKinds()[DATE_CHECK_JOB]?.run({ id: randomUUID(), kind: DATE_CHECK_JOB, organizationId: null, subjectId: draftId, attempt: 1, maxAttempts: 5, token: '' }, new AbortController().signal);
    } finally {
      vi.useRealTimers();
    }
    const warning = (await platformEventsAbout(draftId)).find((e) => e.action === 'corpus.release.outdated');
    expect(warning?.new_values).toMatchObject({ outdated: 1, conflict: null });
    // The database's day, which may have changed meanwhile, and never the server's, the one before.
    expect([today, await databaseDay()]).toContain((warning?.new_values as { day: string }).day);
  });

  it('makes an activation wait, then see the dates corrected meanwhile', async () => {
    const { c, versionId, draftId } = await readyDraft();
    const held = await holdingLock();
    await held.query('update corpus.source_versions set effective_from = $2 where id = $1', [versionId, '2027-06-01']);
    const activating = c.activateRelease(actor, draftId, 'En carrera', ctx);
    expect(await pendingAfter(activating, 500)).toBe(true);
    await held.release();
    expect(await activating).toBe('states_outdated');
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