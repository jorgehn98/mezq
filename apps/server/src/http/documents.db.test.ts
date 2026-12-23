import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { POLL_HEADER } from '@mezq/contracts/auth';
import { IN_PROGRESS_STATES, type DocumentDetail, type VersionView } from '@mezq/contracts/documents';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Ai } from '../cores/ai/index.ts';
import { callsOf, fakeAi } from '../cores/ai/testing/db.ts';
import { streamEvents } from '../cores/audit/testing.ts';
import { ExtractionError } from '../cores/knowledge/index.ts';
import { storedChunks, storedText, storedVectors } from '../cores/knowledge/testing/db.ts';
import { textPdf } from '../cores/knowledge/testing/documents.ts';
import { createDocuments, DOCUMENTS_BUCKET, EXTRACT_JOB, INDEX_JOB, QUARANTINE_BUCKET, SCAN_JOB, UPLOAD_EXPIRY_JOB } from '../cores/documents/index.ts';
import { versionRow } from '../cores/documents/testing.ts';
import { docx, emptyPasswordPdf, objectStream, OLE2, pdf } from '../kernel/testing/uploads.ts';
import { idleSessions, openSessions, setAccountStatus } from '../cores/identity/testing.ts';
import { createObjectStore, StorageError, type ObjectStore } from '../kernel/storage.ts';
import { localClamd } from '../kernel/testing/clamd.ts';
import { queuedJobIds, queuedJobs, urls } from '../kernel/testing/db.ts';
import { jobsOf, makeDue } from '../kernel/testing/jobs.ts';
import { localStorageConfig } from '../kernel/testing/local-db.ts';
import { EICAR } from '../kernel/testing/zip.ts';
import { harness, ORIGIN, type Browser } from './auth-testing.ts';
import { inviteMember, operator, organizationWithAdmin, type Member } from './org-testing.ts';

// The library over HTTP on the local stack (SC-07, SC-08): the two-step upload into quarantine, the
// scan job with the real clamd and the structural check, promotion of the verified bytes and their
// verified, audited download, extraction and indexing through knowledge and the AI gateway (on the
// fake OpenRouter), visible states that never hang, «Retry», the limits, the roles (DOC-D7) and
// isolation between organizations. The pipeline's jobs run only in this file's workers, each scoped
// to its test's organization (ClaimScope): workers of other files never register them, and these
// never take another test's jobs or those an earlier run left due (an upload's expiry, an hour later).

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
// Every test here uploads, scans with the real clamd and runs the worker: under the full suite's load
// that takes longer than the default 5 s.
vi.setConfig({ testTimeout: 60_000 });

// One clamd config object: a test points it away and back to make scans fail and succeed.
const clamd = { ...localClamd() };
// The AI gateway on the fake OpenRouter, with organizations born with a budget. By default its
// embeddings come with a generation record, so their route is verified; a test switches to the
// fake's default (no record: route_unverified, AI-D2) for a while.
const aiPool = new pg.Pool({ connectionString: urls.app, max: 2 });
const ownerPool = new pg.Pool({ connectionString: urls.admin, max: 1 });
const verified = fakeAi(aiPool, {}, { embeddingRecords: true });
const unverified = fakeAi(aiPool);
const embedding: { current: Pick<Ai, 'embed'> } = { current: verified.ai };
const ai: Pick<Ai, 'embed'> = { embed: (request) => embedding.current.embed(request) };
const h = harness({ jobs: 'organizations', documents: { clamd, store, scanAttempts: 1, ai }, aiBudgetMicroUsd: 10_000_000, poolMax: 4 });
afterAll(() => Promise.all([h.end(), aiPool.end(), ownerPool.end()]));
const op = operator(h);

const clean = () => ({ name: 'informe.txt', bytes: Buffer.from(`Desviación ${randomUUID()}: temperatura fuera de rango en la cámara 3.\n`) });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The organization of each lab's slug, whose jobs alone the lab's workers take. */
const labs = new Map<string, string>();

/** An organization with its administrator and a QA reviewer, who uploads (DOC-D7). */
async function lab(on = h) {
  const { id, slug, admin } = await organizationWithAdmin(on, await (on === h ? op : operator(on)));
  labs.set(slug, id);
  const reviewer = await inviteMember(on, admin, slug, ['qa_reviewer'], 'Rita Revisora');
  return { orgId: id, slug, admin, reviewer };
}

/** The PUT of an upload's bytes, as the browser sends it. */
function put(b: Browser, url: string, body: Uint8Array | ReadableStream<Uint8Array>, headers: Record<string, string> = {}, on = h) {
  return on.app.request(url, {
    method: 'PUT',
    headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-real-ip': '192.0.2.1', 'content-type': 'application/octet-stream', cookie: `__Host-mezq_sid=${b.cookie}`, ...headers },
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  });
}

const intent = (member: Member, slug: string, file: { name: string; bytes: Uint8Array }, documentId?: string) =>
  member.browser.call('POST', `/api/orgs/${slug}/documents/uploads`, { fileName: file.name, size: file.bytes.length, ...(documentId ? { documentId } : {}) });

/** Both steps; returns the ids and the PUT's answer. */
async function upload(member: Member, slug: string, file: { name: string; bytes: Uint8Array }, documentId?: string, on = h) {
  const created = await intent(member, slug, file, documentId);
  if (created.status !== 201) throw new Error(`unexpected intent ${created.status}`);
  const body = created.body as { documentId: string; versionId: string; uploadUrl: string };
  const res = await put(member.browser, body.uploadUrl, file.bytes, {}, on);
  return { ...body, status: res.status, answer: await res.json() };
}

const versionOf = async (member: Member, slug: string, documentId: string, versionId: string) =>
  ((await member.browser.call('GET', `/api/orgs/${slug}/documents/${documentId}`)).body as DocumentDetail).versions.find((v) => v.id === versionId) as VersionView;

/** The version once `done` says so (by default, once it stops moving), running its organization's worker meanwhile. */
async function until(member: Member, slug: string, documentId: string, versionId: string, done = (v: VersionView) => !IN_PROGRESS_STATES.includes(v.state), on = h): Promise<VersionView> {
  const organizationId = labs.get(slug);
  if (!organizationId) throw new Error(`no lab ${slug}`);
  return on.runJobs(async () => {
    let last: VersionView | undefined;
    for (let tries = 0; tries < 450; tries++) {
      last = await versionOf(member, slug, documentId, versionId);
      if (last && done(last)) return last;
      await new Promise((r) => setTimeout(r, 100));
    }
    // Where it stopped, before the test's own timeout hides it.
    throw new Error(`the version did not settle: ${last?.state ?? 'missing'} ${last?.failure?.code ?? ''}`);
  }, { organizationId });
}

const download = (member: Member, slug: string, documentId: string, versionId: string) =>
  h.app.request(`/api/orgs/${slug}/documents/${documentId}/versions/${versionId}/download`, { headers: { cookie: `__Host-mezq_sid=${member.browser.cookie}`, 'x-real-ip': '192.0.2.1' } });

/** A body that sends `first`, then waits for `release()` before sending `rest`. */
function paused(first: Uint8Array, rest: Uint8Array) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let step = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (step === 0) controller.enqueue(first);
      else if (step === 1) {
        await gate;
        controller.enqueue(rest);
      } else controller.close();
      step++;
    },
  });
  return { body, release };
}

describe('a customer’s PDF', () => {
  it('keeps a lot number in its margins that is not pagination, and drops a Bates series (KNW-D2)', async () => {
    const { slug, reviewer } = await lab();
    const pages = ['Lote 1234', 'Lote 8654', 'Lote 3290'].map((header, n) => ({ header, footer: `MEZQ${String(1001 + n).padStart(7, '0')}`, lines: [`Lectura ${n + 1} de la cámara.`] }));
    const up = await upload(reviewer, slug, { name: 'Registro de lotes.pdf', bytes: textPdf(pages) });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed' });
    const text = await storedText(ownerPool, up.versionId);
    expect(text).toContain('Lote 8654');
    expect(text).not.toContain('MEZQ0001002');
  });
});

describe('an upload', () => {
  it('goes to quarantine, is scanned clean, promoted with its extraction queued, indexed, and downloads verified and audited', async () => {
    const { orgId, slug, reviewer } = await lab();
    const file = { name: 'Informe de desviación – cámara 3.txt', bytes: clean().bytes };
    const up = await upload(reviewer, slug, file);
    expect(up).toMatchObject({ status: 200, answer: { status: 'done' } });
    expect(await versionOf(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'scanning', downloadable: false });
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${up.versionId}`)).not.toBeNull();

    const version = await until(reviewer, slug, up.documentId, up.versionId);
    expect(version).toMatchObject({ state: 'indexed', number: 1, fileName: file.name, format: 'txt', sizeBytes: file.bytes.length, downloadable: true, retryable: false, sha256: sha(file.bytes) });
    expect(await queuedJobs(EXTRACT_JOB, up.versionId)).toEqual([`${EXTRACT_JOB}:${up.versionId}:0`]);
    // An hour without Storage leaves it waiting, not failed.
    expect((await jobsOf(ownerPool, EXTRACT_JOB, up.versionId)).map((j) => j.maxAttempts)).toEqual([13]);
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${up.versionId}`)).toBeNull();

    const res = await download(reviewer, slug, up.documentId, up.versionId);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="Informe de desviacion  camara 3.txt"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    expect(Buffer.from(await res.arrayBuffer()).equals(file.bytes)).toBe(true);

    const events = (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId);
    expect(events.map((e) => [e.action, e.actor_role])).toEqual([
      ['documents.version.created', 'qa_reviewer'],
      ['documents.version.uploaded', 'qa_reviewer'],
      ['documents.version.scanned', 'system'],
      ['documents.version.extracted', 'system'],
      ['documents.version.indexed', 'system'],
      ['documents.version.downloaded', 'qa_reviewer'],
    ]);
    expect(events[5]).toMatchObject({ actor_user_id: reviewer.id, new_values: { document_id: up.documentId, number: 1, sha256: version.sha256 }, ip: '192.0.2.1' });

    // A second version of the same document; the library reads only the latest and the count.
    const second = await upload(reviewer, slug, clean(), up.documentId);
    await until(reviewer, slug, up.documentId, second.versionId);
    expect((await reviewer.browser.call('GET', `/api/orgs/${slug}/documents`)).body).toMatchObject({ total: 1, items: [{ id: up.documentId, versions: 2, latest: { number: 2, state: 'indexed' } }] });
  });

  it('is promoted with the very bytes the scan verified, even if quarantine changes meanwhile', async () => {
    const { orgId, slug, reviewer } = await lab();
    const file = clean();
    const up = await upload(reviewer, slug, file);
    // Right after the scan reads quarantine, something else writes there.
    faults.get = async (bucket, key, options) => {
      const object = await real.get(bucket, key, options);
      if (bucket !== QUARANTINE_BUCKET || !object) return object;
      const bytes = Buffer.from(await new Response(object.body).arrayBuffer());
      await real.put(QUARANTINE_BUCKET, key, Buffer.from('otro contenido distinto, mismo tamaño?'));
      return { body: new Response(bytes).body as ReadableStream<Uint8Array>, size: bytes.length };
    };
    try {
      expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed' });
    } finally {
      delete faults.get;
    }
    const promoted = await real.get(DOCUMENTS_BUCKET, `${orgId}/${up.versionId}`);
    expect(sha(Buffer.from(await new Response(promoted?.body).arrayBuffer()))).toBe(sha(file.bytes));
  });

  it('is received by one PUT only: a second one meanwhile gets 409, and the first one’s bytes count', async () => {
    const { slug, reviewer } = await lab();
    const file = clean();
    const created = (await intent(reviewer, slug, file)).body as { documentId: string; versionId: string; uploadUrl: string };
    const slow = paused(file.bytes.subarray(0, 10), file.bytes.subarray(10));
    const first = put(reviewer.browser, created.uploadUrl, slow.body, { 'content-length': String(file.bytes.length) });
    await until(reviewer, slug, created.documentId, created.versionId, (v) => v.state === 'receiving');
    const other = Buffer.from(file.bytes);
    other[0] = 0x58;
    const second = await put(reviewer.browser, created.uploadUrl, other);
    expect([second.status, await second.json()]).toEqual([409, { error: 'conflict' }]);
    slow.release();
    expect((await first).status).toBe(200);
    expect(await until(reviewer, slug, created.documentId, created.versionId)).toMatchObject({ state: 'indexed', sha256: sha(file.bytes) });
  });

  it('downloads a stored copy that no longer matches neither whole nor at all, audited and logged by id', async () => {
    const { orgId, slug, reviewer } = await lab();
    const up = await upload(reviewer, slug, clean());
    await until(reviewer, slug, up.documentId, up.versionId);
    const original = Buffer.from(await (await download(reviewer, slug, up.documentId, up.versionId)).arrayBuffer());
    const key = `${orgId}/${up.versionId}`;

    // Same size, one byte changed: the last chunk is never released, the reader gets less than all.
    const tampered = Buffer.from(original);
    tampered[0] = (tampered[0] as number) ^ 1;
    await real.put(DOCUMENTS_BUCKET, key, tampered);
    const reader = (await download(reviewer, slug, up.documentId, up.versionId)).body?.getReader();
    let received = 0;
    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await (reader as ReadableStreamDefaultReader<Uint8Array>).read();
          if (done) return;
          received += value.length;
        }
      })(),
    ).rejects.toThrow();
    expect(received).toBeLessThan(original.length);

    // Larger, sent in pieces: refused before a byte leaves.
    await real.put(DOCUMENTS_BUCKET, key, ReadableStream.from([original, Buffer.alloc(256 * 1024, 1), Buffer.alloc(256 * 1024, 2)]));
    const larger = await download(reviewer, slug, up.documentId, up.versionId);
    expect([larger.status, await larger.json()]).toEqual([500, { error: 'integrity_mismatch' }]);
    const eventsOf = async (action: string) => (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId && e.action === action).length;
    await expect.poll(() => eventsOf('documents.version.integrity_failed')).toBe(2);

    // Gone: no copy was read, so nothing says it does not match.
    await real.delete(DOCUMENTS_BUCKET, key);
    const gone = await download(reviewer, slug, up.documentId, up.versionId);
    expect([gone.status, await gone.json()]).toEqual([500, { error: 'object_missing' }]);
    expect([await eventsOf('documents.version.object_missing'), await eventsOf('documents.version.integrity_failed')]).toEqual([1, 2]);
  });

  it('cuts a changed copy only once its audit is recorded, and logs a failed audit by ids and code instead of dropping it', async () => {
    const { orgId, slug, reviewer } = await lab();
    const up = await upload(reviewer, slug, clean());
    await until(reviewer, slug, up.documentId, up.versionId);
    const key = `${orgId}/${up.versionId}`;
    const original = Buffer.from(await new Response((await real.get(DOCUMENTS_BUCKET, key))?.body).arrayBuffer());
    const tampered = Buffer.from(original);
    tampered[0] = (tampered[0] as number) ^ 1;
    await real.put(DOCUMENTS_BUCKET, key, tampered);
    const drain = async (body: ReadableStream<Uint8Array>) => {
      try {
        await new Response(body).arrayBuffer();
        return 'read';
      } catch (error) {
        return String((error as { code?: unknown }).code);
      }
    };
    // The event is there as soon as the reader sees the error: no polling.
    const opened = await h.documents?.openVersion(orgId, null, up.documentId, up.versionId);
    if (!opened || typeof opened === 'string') throw new Error(String(opened));
    expect(await drain(opened.body)).toBe('integrity_mismatch');
    const failedEvents = async () => (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId && e.action === 'documents.version.integrity_failed');
    expect(await failedEvents()).toHaveLength(1);

    // A second instance whose database goes away while the copy streams: still cut, and its audit's failure is logged by ids and code.
    const pool = new pg.Pool({ connectionString: urls.app, max: 2 });
    const outage = { down: false };
    const flaky = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'connect') return () => (outage.down ? Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })) : target.connect());
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const other = createDocuments({ pool: flaky, store: real, clamd: localClamd() });
      const again = await other.openVersion(orgId, null, up.documentId, up.versionId);
      if (typeof again === 'string') throw new Error(again);
      outage.down = true;
      expect(await drain(again.body)).toBe('integrity_mismatch');
    } finally {
      outage.down = false;
      await pool.end();
    }
    const lines = logged.mock.calls.map((c) => String(c[0]));
    logged.mockRestore();
    expect(lines).toContain(`document integrity_mismatch audit failed organization=${orgId} version=${up.versionId} code=ECONNREFUSED`);
    for (const line of lines) expect(line).not.toMatch(/connection refused/);
    expect(await failedEvents()).toHaveLength(1);
  });
});

describe('the scan', () => {
  const cases: [string, { name: string; bytes: Uint8Array }, string][] = [
    ['the EICAR test file', { name: 'eicar.txt', bytes: Buffer.from(EICAR) }, 'malware'],
    ['a PDF with JavaScript in a compressed object stream', { name: 'acta.pdf', bytes: pdf({ objects: [objectStream('<< /S /JavaScript /JS (app.alert(1)) >>')] }) }, 'pdf_javascript'],
    ['a PDF encrypted with an empty user password, which clamd passes', { name: 'cifrado.pdf', bytes: emptyPasswordPdf() }, 'pdf_encrypted'],
    ['a DOCX with macros', { name: 'sop.docx', bytes: docx({ extra: [{ name: 'word/vbaProject.bin', data: OLE2 }] }) }, 'docx_macros'],
  ];
  it.each(cases)('rejects %s before anything reads it, and never offers it for download', async (_, file, code) => {
    const { slug, reviewer } = await lab();
    const up = await upload(reviewer, slug, file);
    expect(up.status).toBe(200);
    const version = await until(reviewer, slug, up.documentId, up.versionId);
    expect(version).toMatchObject({ state: 'rejected', downloadable: false, retryable: false, rejection: { code } });
    if (code === 'malware') expect(version.rejection?.detail).toBe('Eicar-Test-Signature');
    expect(await queuedJobs(EXTRACT_JOB, up.versionId)).toEqual([]);
    const res = await download(reviewer, slug, up.documentId, up.versionId);
    expect([res.status, await res.json()]).toEqual([409, { error: 'not_available' }]);
  });

  it('rejects a DOCX that makes V8 abort the process that checks it, once and for good, and scans the next upload', async () => {
    const { slug, reviewer } = await lab();
    // 0.2 MiB that inflate to 90 MiB of one field code in ten million pieces, more than the check's heap holds.
    const pieces = `<w:p><w:r><w:instrText>${'ab<!---->'.repeat(10_000_000)}</w:instrText></w:r></w:p>`;
    const up = await upload(reviewer, slug, { name: 'informe.docx', bytes: docx({ documentBody: pieces }) });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'rejected', rejection: { code: 'inspection_limits' }, downloadable: false, retryable: false });
    expect(await queuedJobs(EXTRACT_JOB, up.versionId)).toEqual([]);
    const next = await upload(reviewer, slug, { name: 'sop.docx', bytes: docx() });
    expect(await until(reviewer, slug, next.documentId, next.versionId)).toMatchObject({ state: 'indexed' });
  });

  it('passes a clean PDF and DOCX', async () => {
    const { slug, reviewer } = await lab();
    for (const file of [{ name: 'acta.pdf', bytes: pdf() }, { name: 'sop.docx', bytes: docx() }]) {
      const up = await upload(reviewer, slug, file);
      expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed', fileName: file.name, downloadable: true });
    }
  });

  it('that fails ends visibly failed, keeps the upload, and «Retry» scans it again, audited; the old job changes nothing after', async () => {
    const { orgId, slug, reviewer } = await lab();
    const port = clamd.port;
    clamd.port = 1;
    let up: Awaited<ReturnType<typeof upload>>;
    try {
      up = await upload(reviewer, slug, clean());
      expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'scan', code: 'scan_unavailable' }, retryable: true });
    } finally {
      clamd.port = port;
    }
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${up.versionId}`)).not.toBeNull();
    const retry = `/api/orgs/${slug}/documents/${up.documentId}/versions/${up.versionId}/retry`;
    expect(await reviewer.browser.call('POST', retry, {})).toMatchObject({ status: 200, body: { status: 'done' } });
    // The first job's failure delivered again (at least once, decision 0014), and the job run again:
    // neither touches the version the retry owns now.
    const [oldJob] = await queuedJobIds(SCAN_JOB, up.versionId);
    const scanKind = h.documents?.jobKinds()[SCAN_JOB];
    await scanKind?.onFailure({ id: oldJob as string, kind: SCAN_JOB, organizationId: orgId, subjectId: up.versionId, state: 'dead', code: 'scan_unavailable' });
    await scanKind?.run({ id: oldJob as string, kind: SCAN_JOB, organizationId: orgId, subjectId: up.versionId, attempt: 1, maxAttempts: 1, token: randomUUID() }, new AbortController().signal);
    expect(await versionOf(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'scanning', failure: null });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed', failure: null });
    expect(await reviewer.browser.call('POST', retry, {})).toMatchObject({ status: 409, body: { error: 'not_retryable' } });
    const events = (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId).map((e) => [e.action, e.actor_role]);
    expect(events).toEqual([
      ['documents.version.created', 'qa_reviewer'],
      ['documents.version.uploaded', 'qa_reviewer'],
      ['documents.version.failed', 'system'],
      ['documents.version.retried', 'qa_reviewer'],
      ['documents.version.scanned', 'system'],
      ['documents.version.extracted', 'system'],
      ['documents.version.indexed', 'system'],
    ]);
    expect(await queuedJobs(EXTRACT_JOB, up.versionId)).toEqual([`${EXTRACT_JOB}:${up.versionId}:1`]);
  });
});

describe('quarantine', () => {
  it('is kept for the retry a late result of a job that no longer owns the version would have removed', async () => {
    const { orgId, slug, reviewer } = await lab();
    const up = await upload(reviewer, slug, clean());
    const [first] = await queuedJobIds(SCAN_JOB, up.versionId);
    const scanKind = h.documents?.jobKinds()[SCAN_JOB];
    // While the first job reads quarantine, it loses the version: it fails, and «Retry» starts another.
    faults.get = async (bucket, key, options) => {
      delete faults.get;
      await scanKind?.onFailure({ id: first as string, kind: SCAN_JOB, organizationId: orgId, subjectId: up.versionId, state: 'dead', code: 'lease_expired' });
      expect(await reviewer.browser.call('POST', `/api/orgs/${slug}/documents/${up.documentId}/versions/${up.versionId}/retry`, {})).toMatchObject({ status: 200 });
      return real.get(bucket, key, options);
    };
    try {
      // The first job goes on to a clean outcome that no longer counts.
      await scanKind?.run({ id: first as string, kind: SCAN_JOB, organizationId: orgId, subjectId: up.versionId, attempt: 1, maxAttempts: 1, token: randomUUID() }, new AbortController().signal);
    } finally {
      delete faults.get;
    }
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${up.versionId}`)).not.toBeNull();
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed' });
  });

  it('never stays with a terminal version: a cleanup that keeps failing is tried again by the failure handlers', async () => {
    const { orgId, slug, reviewer } = await lab();
    const rejected = await upload(reviewer, slug, { name: 'eicar.txt', bytes: Buffer.from(EICAR) });
    await until(reviewer, slug, rejected.documentId, rejected.versionId);
    const refused = (await intent(reviewer, slug, clean())).body as { versionId: string; uploadUrl: string };
    expect((await put(reviewer.browser, refused.uploadUrl, Buffer.from('x'))).status).toBe(400);
    // Promoted, then failed at a later stage: its quarantine is no longer needed either.
    const unreadable = await upload(reviewer, slug, { name: 'roto.pdf', bytes: Buffer.from('%PDF-1.7\nnada que leer\n') });
    expect(await until(reviewer, slug, unreadable.documentId, unreadable.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'extract' }, downloadable: true });
    const kinds = h.documents?.jobKinds();
    const cases = [
      { versionId: rejected.versionId, kind: SCAN_JOB },
      { versionId: refused.versionId, kind: UPLOAD_EXPIRY_JOB },
      { versionId: unreadable.versionId, kind: SCAN_JOB },
    ];
    // Bytes left behind by cleanups whose attempts all failed.
    for (const { versionId } of cases) await real.put(QUARANTINE_BUCKET, `${orgId}/${versionId}`, Buffer.from('restos'));
    faults.delete = () => Promise.reject(new StorageError(503));
    try {
      for (const { versionId, kind } of cases) {
        const failed = { id: randomUUID(), kind, organizationId: orgId, subjectId: versionId, state: 'dead' as const, code: 'storage_failed' };
        // Storage still down: the handler fails, so the worker postpones it and tries again.
        await expect(kinds?.[kind]?.onFailure(failed)).rejects.toBeInstanceOf(StorageError);
      }
    } finally {
      delete faults.delete;
    }
    for (const { versionId, kind } of cases) {
      await kinds?.[kind]?.onFailure({ id: randomUUID(), kind, organizationId: orgId, subjectId: versionId, state: 'dead', code: 'storage_failed' });
      expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${versionId}`)).toBeNull();
    }
    // A refused version loses both copies at once, so they share one deadline inside the handler's 60 s.
    faults.delete = together();
    try {
      await kinds?.[SCAN_JOB]?.onFailure({ id: randomUUID(), kind: SCAN_JOB, organizationId: orgId, subjectId: rejected.versionId, state: 'dead', code: 'storage_failed' });
    } finally {
      delete faults.delete;
    }
    // A scan job delivered again after the version moved on removes leftover bytes too.
    await real.put(QUARANTINE_BUCKET, `${orgId}/${unreadable.versionId}`, Buffer.from('restos'));
    const [scanJob] = await queuedJobIds(SCAN_JOB, unreadable.versionId);
    await kinds?.[SCAN_JOB]?.run({ id: scanJob as string, kind: SCAN_JOB, organizationId: orgId, subjectId: unreadable.versionId, attempt: 1, maxAttempts: 1, token: randomUUID() }, new AbortController().signal);
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${unreadable.versionId}`)).toBeNull();
  });
});

describe('a scan that no retry can fix', () => {
  it('keeps no quarantined bytes: the file has to be uploaded again', async () => {
    const { orgId, slug, reviewer } = await lab();
    const file = clean();
    const up = await upload(reviewer, slug, file);
    const key = `${orgId}/${up.versionId}`;
    await real.put(QUARANTINE_BUCKET, key, Buffer.alloc(file.bytes.length, 0x61));
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'scan', code: 'integrity_mismatch' }, retryable: false });
    await expect.poll(() => real.get(QUARANTINE_BUCKET, key)).toBeNull();
  });
});

describe('the uploader', () => {
  it('cancels an upload in course: it fails as upload_cancelled, audited, and the connection’s end changes nothing', async () => {
    const { orgId, slug, reviewer } = await lab();
    const file = clean();
    const created = (await intent(reviewer, slug, file)).body as { documentId: string; versionId: string; uploadUrl: string };
    const slow = paused(file.bytes.subarray(0, 10), file.bytes.subarray(10));
    const receiving = put(reviewer.browser, created.uploadUrl, slow.body, { 'content-length': String(file.bytes.length) });
    await until(reviewer, slug, created.documentId, created.versionId, (v) => v.state === 'receiving');
    expect(await reviewer.browser.call('POST', `${created.uploadUrl}/cancel`, {})).toMatchObject({ status: 200, body: { status: 'done' } });
    slow.release();
    await receiving;
    expect(await versionOf(reviewer, slug, created.documentId, created.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'upload', code: 'upload_cancelled' } });
    const events = (await streamEvents(orgId)).filter((e) => e.object_id === created.versionId);
    // Who started it, on which document and with which file is in the trail whether or not its bytes arrive (DOC-D3).
    expect(events[0]).toMatchObject({ action: 'documents.version.created', actor_user_id: reviewer.id, actor_role: 'qa_reviewer', new_values: { document_id: created.documentId, number: 1, file_name: file.name, size_bytes: file.bytes.length } });
    expect(events.slice(1).map((e) => [e.action, e.actor_role, e.new_values])).toEqual([['documents.version.failed', 'qa_reviewer', { state: 'failed', stage: 'upload', code: 'upload_cancelled' }]]);
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${created.versionId}`)).toBeNull();
    // Past cancelling once the bytes arrived.
    const done = await upload(reviewer, slug, clean());
    expect(await reviewer.browser.call('POST', `/api/orgs/${slug}/documents/uploads/${done.versionId}/cancel`, {})).toMatchObject({ status: 409, body: { error: 'conflict' } });
  });
});
describe('an upload whose uploader may no longer upload when it ends (DOC-D7)', () => {
  const admin = (a: Member, slug: string, path: string, body: object) => a.browser.call('POST', `/api/orgs/${slug}/members/${path}`, body);
  it.each([
    ['is deactivated', async ({ slug, admin: a, reviewer }: Awaited<ReturnType<typeof lab>>) => admin(a, slug, `${reviewer.id}/deactivate`, { reason: 'Baja' })],
    ['becomes an auditor', async ({ slug, admin: a, reviewer }) => admin(a, slug, `${reviewer.id}/roles`, { roles: ['auditor'], reason: 'Cambio' })],
    ['has their account deactivated by the platform’s owner', async ({ reviewer }) => ({ status: (await setAccountStatus(reviewer.id, 'deactivated'), 200) })],
    ['has their organization suspended', async ({ orgId }) => (await op).browser.call('POST', `/api/ops/organizations/${orgId}/suspend`, { reason: 'Impago' })],
  ])('fails when the uploader %s meanwhile, recorded by the system, and leaves nothing behind', async (_what, revoke) => {
    const l = await lab();
    const file = clean();
    const created = (await intent(l.reviewer, l.slug, file)).body as { versionId: string; uploadUrl: string };
    const { body, release } = paused(file.bytes.subarray(0, 10), file.bytes.subarray(10));
    const arriving = put(l.reviewer.browser, created.uploadUrl, body);
    for (let tries = 0; tries < 200; tries++) {
      if ((await versionRow(created.versionId)).state === 'receiving') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect((await revoke(l)).status).toBe(200);
    release();
    const answer = await arriving;
    expect([answer.status, await answer.json()]).toEqual([403, { error: 'forbidden' }]);
    expect(await versionRow(created.versionId)).toEqual({ state: 'failed', failure_code: 'upload_not_allowed', sha256: null });
    const events = (await streamEvents(l.orgId)).filter((e) => e.object_id === created.versionId && e.action !== 'documents.version.created');
    expect(events.map((e) => [e.action, e.actor_role, e.new_values])).toEqual([['documents.version.failed', 'system', { state: 'failed', stage: 'upload', code: 'upload_not_allowed' }]]);
    expect(await queuedJobs(SCAN_JOB, created.versionId)).toEqual([]);
    expect(await real.get(QUARANTINE_BUCKET, `${l.orgId}/${created.versionId}`)).toBeNull();
  });

  it('is not cancelled by them either, and when it is cut short it is the system that records it', async () => {
    const l = await lab();
    const file = clean();
    const created = (await intent(l.reviewer, l.slug, file)).body as { documentId: string; versionId: string; uploadUrl: string };
    const slow = paused(file.bytes.subarray(0, 10), file.bytes.subarray(10, 20));
    const receiving = put(l.reviewer.browser, created.uploadUrl, slow.body);
    await until(l.reviewer, l.slug, created.documentId, created.versionId, (v) => v.state === 'receiving');
    // The request the route already let through, on the core: the organization is suspended meanwhile.
    const actor = { userId: l.reviewer.id, name: 'R', email: l.reviewer.email, role: 'qa_reviewer' };
    expect((await (await op).browser.call('POST', `/api/ops/organizations/${l.orgId}/suspend`, { reason: 'Impago' })).status).toBe(200);
    expect(await h.documents?.cancelUpload(actor, l.orgId, created.versionId, { ip: null, requestId: null })).toBe('forbidden');
    expect((await versionRow(created.versionId)).state).toBe('receiving');
    slow.release();
    await receiving;
    expect(await versionRow(created.versionId)).toMatchObject({ state: 'failed', failure_code: 'size_mismatch' });
    const events = (await streamEvents(l.orgId)).filter((e) => e.object_id === created.versionId && e.action === 'documents.version.failed');
    expect(events.map((e) => [e.actor_role, e.actor_user_id])).toEqual([['system', null]]);
  });
});

describe('a suspended organization', () => {
  it('sends nothing to the AI provider: the indexing fails saying why, and «Retry» finishes it once it is active again', async () => {
    const { orgId, slug, reviewer } = await lab();
    const opr = await op;
    const up = await upload(reviewer, slug, clean());
    const before = verified.fake.inferences().length;
    expect((await opr.browser.call('POST', `/api/ops/organizations/${orgId}/suspend`, { reason: 'Impago' })).status).toBe(200);
    await h.runJobs(async () => {
      for (let tries = 0; tries < 300 && (await versionRow(up.versionId)).state !== 'failed'; tries++) await new Promise((r) => setTimeout(r, 100));
    }, { organizationId: orgId });
    expect(await versionRow(up.versionId)).toMatchObject({ state: 'failed', failure_code: 'organization_suspended' });
    expect(verified.fake.inferences().length).toBe(before);
    expect((await opr.browser.call('POST', `/api/ops/organizations/${orgId}/reactivate`, { reason: 'Pagado' })).status).toBe(200);
    expect(await versionOf(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ retryable: true });
    expect((await reviewer.browser.call('POST', `/api/orgs/${slug}/documents/${up.documentId}/versions/${up.versionId}/retry`, {})).status).toBe(200);
    expect((await until(reviewer, slug, up.documentId, up.versionId)).state).toBe('indexed');
  });
});

describe('the file names of the library in the audit trail (DOC-D7)', () => {
  it('are the auditor’s and not the administrator’s, on the page and in both exports, which say so', async () => {
    const { slug, admin: a, reviewer } = await lab();
    const auditor = await inviteMember(h, a, slug, ['auditor'], 'Aurora Auditora');
    const file = { ...clean(), name: 'Desviacion lote A123 contaminacion.txt' };
    const up = await upload(reviewer, slug, file);
    const read = async (who: Member) => {
      const get = async (path: string) => (await h.app.request(`/api/orgs/${slug}/audit${path}`, { headers: { cookie: `__Host-mezq_sid=${who.browser.cookie}`, 'x-real-ip': '192.0.2.1' } })).text();
      return { page: await get(''), json: await get('/export?format=json'), csv: await get('/export?format=csv') };
    };
    const [admins, auditors] = [await read(a), await read(auditor)];
    for (const text of Object.values(admins)) {
      expect(text).not.toContain('lote A123');
      // What identifies the version stays.
      for (const kept of [up.versionId, sha(file.bytes)]) expect(text).toContain(kept);
    }
    for (const text of Object.values(auditors)) expect(text).toContain('lote A123');
    const marked = (json: string) => (JSON.parse(json) as { events: { action: string; withheld?: string[] }[] }).events.filter((e) => e.withheld !== undefined).map((e) => [e.action, e.withheld]);
    // Each event that lost its name says so, and no other does: a mismatch in the rest is an alteration.
    expect(marked(admins.json)).toEqual([['documents.version.created', ['file_name']], ['documents.version.uploaded', ['file_name']]]);
    expect(marked(auditors.json)).toEqual([]);
  });
});

describe('an upload that does not arrive whole', () => {
  it('fails its version with the reason, audited, and leaves nothing behind; the limits hold', async () => {
    const { orgId, slug, reviewer } = await lab();
    const uploads = `/api/orgs/${slug}/documents/uploads`;
    expect(await reviewer.browser.call('POST', uploads, { fileName: 'grande.pdf', size: 50 * 1024 * 1024 + 1 })).toMatchObject({ status: 400 });
    expect(await reviewer.browser.call('POST', uploads, { fileName: 'antiguo.doc', size: 10 })).toMatchObject({ status: 400 });
    expect(await reviewer.browser.call('POST', uploads, { fileName: `${'x'.repeat(252)}.pdf`, size: 10 })).toMatchObject({ status: 400 });

    const file = clean();
    const fresh = async (name = file.name) => (await intent(reviewer, slug, { name, bytes: file.bytes })).body as { documentId: string; versionId: string; uploadUrl: string };
    // Refused before reading, or before the reservation: the intent stays open.
    const kept = await fresh();
    expect((await put(reviewer.browser, kept.uploadUrl, file.bytes, { 'content-length': String(50 * 1024 * 1024 + 1) })).status).toBe(413);
    expect((await put(reviewer.browser, kept.uploadUrl, file.bytes, { 'content-type': 'application/json' })).status).toBe(415);
    expect((await put(reviewer.browser, kept.uploadUrl, file.bytes, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await put(reviewer.browser, kept.uploadUrl, file.bytes)).status).toBe(200);
    expect(await (await put(reviewer.browser, kept.uploadUrl, file.bytes)).json()).toEqual({ error: 'conflict' });

    // Refused while arriving: each one fails its version for good.
    const refusals: [string, () => Promise<Response>, number, string][] = [];
    const longer = await fresh();
    refusals.push([longer.versionId, async () => put(reviewer.browser, longer.uploadUrl, Buffer.concat([file.bytes, Buffer.from('x')])), 400, 'size_mismatch']);
    const shorter = await fresh();
    refusals.push([shorter.versionId, async () => put(reviewer.browser, shorter.uploadUrl, file.bytes.subarray(1)), 400, 'size_mismatch']);
    const asPdf = await fresh('informe.pdf');
    refusals.push([asPdf.versionId, async () => put(reviewer.browser, asPdf.uploadUrl, file.bytes), 415, 'unsupported_format']);
    for (const [versionId, send, status, code] of refusals) {
      const res = await send();
      expect([res.status, await res.json()]).toEqual([status, { error: code }]);
      const failed = (await streamEvents(orgId)).filter((e) => e.object_id === versionId && e.action !== 'documents.version.created');
      expect(failed.map((e) => [e.action, e.actor_role, e.new_values])).toEqual([['documents.version.failed', 'qa_reviewer', { state: 'failed', stage: 'upload', code }]]);
      expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${versionId}`)).toBeNull();
    }
    const [one] = refusals;
    expect(await versionOf(reviewer, slug, longer.documentId, one?.[0] as string)).toMatchObject({ state: 'failed', failure: { stage: 'upload', code: 'size_mismatch' }, retryable: false });
  });

  it('fails as storage_unavailable when storage refuses the bytes, and the expiry cleans up idempotently', async () => {
    const { orgId, slug, reviewer } = await lab();
    const file = clean();
    const created = (await intent(reviewer, slug, file)).body as { documentId: string; versionId: string; uploadUrl: string };
    faults.put = () => Promise.reject(new StorageError(503));
    let res: Response;
    try {
      res = await put(reviewer.browser, created.uploadUrl, file.bytes);
    } finally {
      delete faults.put;
    }
    expect([res.status, await res.json()]).toEqual([503, { error: 'storage_unavailable' }]);
    expect(await versionOf(reviewer, slug, created.documentId, created.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'upload', code: 'storage_unavailable' } });
    // Something left in quarantine: the expiry, delivered twice, removes it and changes nothing else.
    await real.put(QUARANTINE_BUCKET, `${orgId}/${created.versionId}`, file.bytes);
    const expiry = h.documents?.jobKinds()[UPLOAD_EXPIRY_JOB];
    const job = { id: randomUUID(), kind: UPLOAD_EXPIRY_JOB, organizationId: orgId, subjectId: created.versionId, attempt: 1, maxAttempts: 5, token: randomUUID() };
    await expiry?.run(job, new AbortController().signal);
    await expiry?.run(job, new AbortController().signal);
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${created.versionId}`)).toBeNull();
    expect(await versionOf(reviewer, slug, created.documentId, created.versionId)).toMatchObject({ state: 'failed', failure: { code: 'storage_unavailable' } });
  });
});

describe('the intent’s time', () => {
  it('fails an intent whose bytes never arrive, accepts a receipt that crosses the expiry, and cuts one that stalls', async () => {
    const quick = harness({ jobs: 'organizations', documents: { clamd, uploadTtlMs: 1_500, receiveTimeoutMs: 8_000 }, poolMax: 3 });
    try {
      const { slug, reviewer } = await lab(quick);
      const file = clean();
      // Another organization's expiry, due now, as an earlier run's are an hour later: this test's
      // worker never takes it. Taking them first is what cut `crossing` before the expiry of `never`
      // was reached (a thousand of them took 17 s here, past the 8 s a receipt has).
      const other = await lab();
      const foreign = (await intent(other.reviewer, other.slug, clean())).body as { versionId: string };
      const [foreignJob] = await queuedJobIds(UPLOAD_EXPIRY_JOB, foreign.versionId);
      await makeDue(ownerPool, foreignJob as string);
      const newIntent = async () =>
        (await reviewer.browser.call('POST', `/api/orgs/${slug}/documents/uploads`, { fileName: file.name, size: file.bytes.length })).body as { documentId: string; versionId: string; uploadUrl: string };
      const crossing = await newIntent();
      const stalled = await newIntent();
      const slow = paused(file.bytes.subarray(0, 10), file.bytes.subarray(10));
      const crossingPut = put(reviewer.browser, crossing.uploadUrl, slow.body, { 'content-length': String(file.bytes.length) }, quick);
      const stall = paused(file.bytes.subarray(0, 10), file.bytes.subarray(10));
      const stalledPut = put(reviewer.browser, stalled.uploadUrl, stall.body, { 'content-length': String(file.bytes.length) }, quick);
      const settle = (v: { documentId: string; versionId: string }, done: (x: VersionView) => boolean) => until(reviewer, slug, v.documentId, v.versionId, done, quick);
      // Both receipts reserved first; the intent that must expire is created after, so its hour (and
      // theirs) runs out while they are under way.
      for (const v of [crossing, stalled]) await settle(v, (x) => x.state === 'receiving');
      const never = await newIntent();
      // The expiry passes while two receipts are under way: it fails only the intent with no bytes.
      expect(await settle(never, (v) => v.state === 'failed')).toMatchObject({ failure: { stage: 'upload', code: 'upload_expired' }, retryable: false });
      expect(await versionOf(reviewer, slug, crossing.documentId, crossing.versionId)).toMatchObject({ state: 'receiving' });
      expect((await jobsOf(ownerPool, UPLOAD_EXPIRY_JOB, foreign.versionId)).map((j) => j.state)).toEqual(['queued']);
      slow.release();
      expect((await crossingPut).status).toBe(200);
      // Promoted: from here the knowledge pipeline takes it (this harness has no AI gateway).
      expect(await until(reviewer, slug, crossing.documentId, crossing.versionId, (v) => v.downloadable, quick)).toMatchObject({ downloadable: true, failure: null });
      // The stalled one is cut at its own deadline.
      const cut = await stalledPut;
      expect([cut.status, await cut.json()]).toEqual([400, { error: 'upload_too_slow' }]);
      expect(await versionOf(reviewer, slug, stalled.documentId, stalled.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'upload', code: 'upload_too_slow' } });
      stall.release();
      const late = await put(reviewer.browser, never.uploadUrl, file.bytes, {}, quick);
      expect([late.status, await late.json()]).toEqual([410, { error: 'upload_expired' }]);
    } finally {
      await quick.end();
    }
  });

  it('fails an open upload when the expiry itself fails for good (onFailure)', async () => {
    const { orgId, slug, reviewer } = await lab();
    const created = (await intent(reviewer, slug, clean())).body as { documentId: string; versionId: string };
    await h.documents?.jobKinds()[UPLOAD_EXPIRY_JOB]?.onFailure({ id: randomUUID(), kind: UPLOAD_EXPIRY_JOB, organizationId: orgId, subjectId: created.versionId, state: 'dead', code: 'storage_failed' });
    expect(await versionOf(reviewer, slug, created.documentId, created.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'upload', code: 'upload_expired' } });
  });
});

describe('the pipeline’s limit', () => {
  it('admits at most 20 moving versions, under concurrent intents too', async () => {
    const { slug, reviewer } = await lab();
    const answers = await Promise.all(Array.from({ length: 25 }, () => intent(reviewer, slug, clean())));
    expect(answers.filter((a) => a.status === 201)).toHaveLength(20);
    expect(answers.filter((a) => a.status === 429).map((a) => a.body)).toEqual(Array.from({ length: 5 }, () => ({ error: 'uploads_busy' })));
  });

  it('holds «Retry» to the same limit, under concurrency, and lets versions out of it once they stop moving', async () => {
    const small = harness({ jobs: 'organizations', documents: { clamd, scanAttempts: 1, maxInProgress: 2 }, poolMax: 3 });
    try {
      const { slug, reviewer } = await lab(small);
      const done = await upload(reviewer, slug, clean(), undefined, small);
      await until(reviewer, slug, done.documentId, done.versionId, undefined, small);
      const port = clamd.port;
      clamd.port = 1;
      const failed: Awaited<ReturnType<typeof upload>>[] = [];
      try {
        for (let i = 0; i < 2; i++) {
          const up = await upload(reviewer, slug, clean(), undefined, small);
          await until(reviewer, slug, up.documentId, up.versionId, undefined, small);
          failed.push(up);
        }
      } finally {
        clamd.port = port;
      }
      // One done (its indexing failed: this harness has no AI gateway), two failed scans: one intent fills a place, and the two retries race for the other.
      expect((await intent(reviewer, slug, clean())).status).toBe(201);
      const retries = await Promise.all(failed.map((f) => reviewer.browser.call('POST', `/api/orgs/${slug}/documents/${f.documentId}/versions/${f.versionId}/retry`, {})));
      expect(retries.map((r) => r.status).sort()).toEqual([200, 429]);
      expect(retries.find((r) => r.status === 429)?.body).toEqual({ error: 'uploads_busy' });
    } finally {
      await small.end();
    }
  });
});

describe('who sees the library', () => {
  it('review, approval and audit read; review and approval upload; administration sees nothing; another organization reads as missing', async () => {
    const first = await lab();
    const second = await lab();
    const up = await upload(first.reviewer, first.slug, clean());
    await until(first.reviewer, first.slug, up.documentId, up.versionId);
    const base = `/api/orgs/${first.slug}/documents`;

    // Administration (Annex 11: apart from GMP content): no list, no upload, no download.
    expect(await first.admin.browser.call('GET', base)).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    expect(await first.admin.browser.call('GET', `${base}/${up.documentId}`)).toMatchObject({ status: 403 });
    expect(await intent(first.admin, first.slug, clean())).toMatchObject({ status: 403 });
    expect((await download(first.admin, first.slug, up.documentId, up.versionId)).status).toBe(403);

    const auditor = await inviteMember(h, first.admin, first.slug, ['auditor'], 'Ada Auditora');
    expect((await auditor.browser.call('GET', base)).body).toMatchObject({ total: 1 });
    expect((await download(auditor, first.slug, up.documentId, up.versionId)).status).toBe(200);
    expect(await intent(auditor, first.slug, clean())).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    const approver = await inviteMember(h, first.admin, first.slug, ['qa_approver'], 'Pablo Aprobador');
    expect((await intent(approver, first.slug, clean())).status).toBe(201);

    const other = second.reviewer;
    for (const ids of [[up.documentId, up.versionId], [randomUUID(), randomUUID()]]) {
      const doc = `/api/orgs/${second.slug}/documents/${ids[0]}`;
      expect(await other.browser.call('GET', doc)).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect((await download(other, second.slug, ids[0] as string, ids[1] as string)).status).toBe(404);
      expect(await other.browser.call('POST', `${doc}/versions/${ids[1]}/retry`, {})).toMatchObject({ status: 404 });
      expect(await (await put(other.browser, `/api/orgs/${second.slug}/documents/uploads/${ids[1]}`, Buffer.from('x'))).json()).toEqual({ error: 'not_found' });
    }
    expect(await other.browser.call('POST', `/api/orgs/${second.slug}/documents/uploads`, { fileName: 'x.txt', size: 1, documentId: up.documentId })).toMatchObject({ status: 404 });
    expect((await other.browser.call('GET', `/api/orgs/${second.slug}/documents`)).body).toMatchObject({ total: 0, items: [] });
    expect((await other.browser.call('GET', base)).status).toBe(404);
  });

  it('is read by polls that never extend the session (IDN-D4)', async () => {
    const { slug, reviewer } = await lab();
    await idleSessions(reviewer.id, 10);
    const [before] = await openSessions(reviewer.id);
    expect((await reviewer.browser.call('GET', `/api/orgs/${slug}/documents`, undefined, { [POLL_HEADER]: '1' })).status).toBe(200);
    const [after] = await openSessions(reviewer.id);
    expect(after?.last_seen_at).toEqual(before?.last_seen_at);
  });
});

describe('the knowledge pipeline (SC-08)', () => {
  const knowledgeFixture = (name: string) => readFileSync(new URL(`../cores/knowledge/testing/fixtures/${name}`, import.meta.url));
  const chunksOf = (versionId: string) => storedChunks(ownerPool, versionId);
  const vectorsOf = (versionId: string) => storedVectors(ownerPool, versionId);
  const job = (kind: string, id: string, orgId: string, versionId: string) => ({ id, kind, organizationId: orgId, subjectId: versionId, attempt: 1, maxAttempts: 1, token: randomUUID() });

  it('extracts, chunks and indexes a clean PDF with its pages, labels and sections; delivering its jobs again stores nothing twice', async () => {
    const { orgId, slug, reviewer } = await lab();
    const up = await upload(reviewer, slug, { name: 'PNT-QA-014.pdf', bytes: knowledgeFixture('libreoffice.pdf') });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed', failure: null, retryable: false, downloadable: true });
    const chunks = await chunksOf(up.versionId);
    expect(chunks.map((c) => [c.ordinal, c.page_start, c.page_label_start, c.section_path.at(-1) ?? null])).toEqual([
      [0, 1, 'i', null],
      [1, 2, '1', '1 Objeto'],
      [2, 2, '1', '2 Alcance'],
      [3, 3, '2', '3.1 Garantía de calidad'],
      [4, 3, '2', '3.2 Producción'],
      [5, 4, '3', '4 Tendencias'],
    ]);
    expect(chunks.every((c) => c.organization_id === orgId)).toBe(true);
    expect(await vectorsOf(up.versionId)).toBe(6);
    const calls = (await callsOf(ownerPool, orgId)).filter((c) => c.consumer === 'documents.index');
    expect(calls.map((c) => [c.status, c.input_items])).toEqual([['succeeded', 6]]);

    // Both jobs delivered again (at least once, decision 0014): nothing moves, nothing is stored or paid twice.
    const kinds = h.documents?.jobKinds();
    const [extractJob] = await queuedJobIds(EXTRACT_JOB, up.versionId);
    const [indexJob] = await queuedJobIds(INDEX_JOB, up.versionId);
    await kinds?.[EXTRACT_JOB]?.run(job(EXTRACT_JOB, extractJob as string, orgId, up.versionId), new AbortController().signal);
    await kinds?.[INDEX_JOB]?.run(job(INDEX_JOB, indexJob as string, orgId, up.versionId), new AbortController().signal);
    expect((await chunksOf(up.versionId)).length).toBe(6);
    expect(await vectorsOf(up.versionId)).toBe(6);
    expect((await callsOf(ownerPool, orgId)).filter((c) => c.consumer === 'documents.index')).toHaveLength(1);
    const events = (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId);
    expect(events.map((e) => e.action)).toEqual(['documents.version.created', 'documents.version.uploaded', 'documents.version.scanned', 'documents.version.extracted', 'documents.version.indexed']);
    expect(events[3]?.new_values).toEqual({ state: 'indexing', text: 'complete', chunks: 6, pages_without_text: 0 });
  });

  it('indexes a DOCX with its paragraph numbers and sections', async () => {
    const { slug, reviewer } = await lab();
    const up = await upload(reviewer, slug, { name: 'PNT-QA-014.docx', bytes: knowledgeFixture('libreoffice.docx') });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed' });
    expect((await chunksOf(up.versionId))[3]).toMatchObject({ paragraph_start: 8, page_start: null, section_path: ['3 Responsabilidades', '3.1 Garantía de calidad'] });
  });

  it('stops a scanned PDF at «requires OCR»: no chunks, no indexing, nothing to retry', async () => {
    const { orgId, slug, reviewer } = await lab();
    const up = await upload(reviewer, slug, { name: 'escaneado.pdf', bytes: knowledgeFixture('scanned.pdf') });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'requires_ocr', failure: null, retryable: false, downloadable: true });
    expect(await chunksOf(up.versionId)).toEqual([]);
    expect(await queuedJobs(INDEX_JOB, up.versionId)).toEqual([]);
    expect((await callsOf(ownerPool, orgId)).filter((c) => c.consumer === 'documents.index')).toEqual([]);
  });

  it('indexes the pages with text of a PDF with a page without it, as «with gaps»', async () => {
    const { orgId, slug, reviewer } = await lab();
    const up = await upload(reviewer, slug, { name: 'parcial.pdf', bytes: knowledgeFixture('gaps.pdf') });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'extracted_with_gaps', failure: null });
    expect(await vectorsOf(up.versionId)).toBe((await chunksOf(up.versionId)).length);
    const extracted = (await streamEvents(orgId)).find((e) => e.object_id === up.versionId && e.action === 'documents.version.extracted');
    expect(extracted?.new_values).toMatchObject({ text: 'with_gaps', pages_without_text: 1 });
  });

  it('fails indexing visibly when the route of the embeddings cannot be verified, and «Retry» indexes it', async () => {
    const { orgId, slug, reviewer } = await lab();
    embedding.current = unverified.ai;
    let up: Awaited<ReturnType<typeof upload>>;
    try {
      up = await upload(reviewer, slug, { name: 'sop.docx', bytes: knowledgeFixture('libreoffice.docx') });
      expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'index', code: 'indexing_unavailable' }, retryable: true });
    } finally {
      embedding.current = verified.ai;
    }
    expect(await vectorsOf(up.versionId)).toBe(0);
    expect((await callsOf(ownerPool, orgId)).filter((c) => c.consumer === 'documents.index').map((c) => [c.status, c.error_code])).toEqual([['rejected_route', 'route_unverified']]);
    const retry = `/api/orgs/${slug}/documents/${up.documentId}/versions/${up.versionId}/retry`;
    expect(await reviewer.browser.call('POST', retry, {})).toMatchObject({ status: 200 });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed', failure: null });
    expect(await vectorsOf(up.versionId)).toBe(6);
    const events = (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId).map((e) => e.action);
    expect(events.slice(3)).toEqual(['documents.version.extracted', 'documents.version.failed', 'documents.version.retried', 'documents.version.indexed']);
  });

  it('refuses for good a file whose text cannot be read, keeping it downloadable', async () => {
    const { slug, reviewer } = await lab();
    const up = await upload(reviewer, slug, { name: 'roto.pdf', bytes: Buffer.from('%PDF-1.7\nnada que leer\n') });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'extract', code: 'pdf_unreadable' }, retryable: false, downloadable: true });
    expect(await chunksOf(up.versionId)).toEqual([]);
  });

  it('retries an extraction whose read of storage is cut, passing it the job’s signal; a changed copy fails for good', async () => {
    const { slug, reviewer } = await lab();
    const signals: unknown[] = [];
    let cuts = 1;
    faults.get = async (bucket, key, options) => {
      const object = await real.get(bucket, key, options);
      if (bucket !== DOCUMENTS_BUCKET || !object) return object;
      signals.push(options?.signal);
      if (cuts-- <= 0) return object;
      // The connection drops after the first bytes: a transport failure, not a changed copy.
      const reader = object.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { value } = await reader.read();
          if (value) controller.enqueue(value.subarray(0, 4));
          controller.error(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
          await reader.cancel();
        },
      });
      return { ...object, body };
    };
    try {
      const up = await upload(reviewer, slug, clean());
      expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed', failure: null });
      expect(signals.length).toBeGreaterThanOrEqual(2);
      expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);

      // Another copy of the same size where the version's bytes should be: not the bytes it recorded.
      const file = clean();
      faults.get = async (bucket, key, options) => {
        const object = await real.get(bucket, key, options);
        if (bucket !== DOCUMENTS_BUCKET || !object) return object;
        await object.body.cancel();
        return { ...object, body: new Response(Buffer.alloc(file.bytes.length, 0x61)).body as ReadableStream<Uint8Array> };
      };
      const changed = await upload(reviewer, slug, file);
      expect(await until(reviewer, slug, changed.documentId, changed.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'extract', code: 'integrity_mismatch' }, retryable: false });
    } finally {
      delete faults.get;
    }
  });

  it('fails visibly when the stored copy is gone, and «Retry» extracts it once it is restored', async () => {
    const { slug, reviewer } = await lab();
    faults.get = (bucket, key, options) => (bucket === DOCUMENTS_BUCKET ? Promise.resolve(null) : real.get(bucket, key, options));
    let up: Awaited<ReturnType<typeof upload>>;
    try {
      up = await upload(reviewer, slug, clean());
      expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'extract', code: 'object_missing' }, retryable: true });
    } finally {
      delete faults.get;
    }
    expect(await reviewer.browser.call('POST', `/api/orgs/${slug}/documents/${up.documentId}/versions/${up.versionId}/retry`, {})).toMatchObject({ status: 200 });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed', failure: null });
  });

  it('embeds more than one batch, and a failed second batch keeps the first for «Retry»', async () => {
    const { orgId, slug, reviewer } = await lab();
    // 70 paragraphs of about 1 900 characters: one chunk each, two batches of embeddings (64 + 6).
    const paragraph = (i: number) => `Párrafo ${i}. ${'La cámara frigorífica mantuvo su temperatura durante el turno de noche. '.repeat(26).trim()}`;
    const bytes = Buffer.from(Array.from({ length: 70 }, (_, i) => paragraph(i + 1)).join('\n\n'), 'utf8');
    // The second request is refused by OpenRouter (503: no provider for the route), once.
    verified.fake.next({}, { status: 503 });
    const up = await upload(reviewer, slug, { name: 'largo.txt', bytes });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'index', code: 'indexing_failed' }, retryable: true });
    expect((await chunksOf(up.versionId)).length).toBe(70);
    expect(await vectorsOf(up.versionId)).toBe(64);
    expect(await reviewer.browser.call('POST', `/api/orgs/${slug}/documents/${up.documentId}/versions/${up.versionId}/retry`, {})).toMatchObject({ status: 200 });
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'indexed' });
    expect(await vectorsOf(up.versionId)).toBe(70);
    const calls = (await callsOf(ownerPool, orgId)).filter((c) => c.consumer === 'documents.index');
    expect(calls.map((c) => [c.status, c.input_items])).toEqual([
      ['succeeded', 64],
      ['failed', 6],
      ['succeeded', 6],
    ]);
  });

  it('rejects a version whose extraction finds active content the scan did not see, and stops offering it for download', async () => {
    // pdf.js's second structural layer (KNW-D2) refusing what the byte scan let through: no file can
    // be made to do that on purpose (both look for the same names), so the extraction is stood in for.
    const seen = harness({
      jobs: 'organizations',
      documents: { clamd, ai, extraction: () => Promise.reject(new ExtractionError('pdf_javascript')) },
      aiBudgetMicroUsd: 1_000_000,
      poolMax: 3,
    });
    try {
      const { orgId, slug, reviewer } = await lab(seen);
      const up = await upload(reviewer, slug, clean(), undefined, seen);
      expect(await until(reviewer, slug, up.documentId, up.versionId, undefined, seen)).toMatchObject({
        state: 'rejected',
        rejection: { code: 'pdf_javascript', detail: null },
        failure: null,
        downloadable: false,
        retryable: false,
      });
      const res = await seen.app.request(`/api/orgs/${slug}/documents/${up.documentId}/versions/${up.versionId}/download`, {
        headers: { cookie: `__Host-mezq_sid=${reviewer.browser.cookie}`, 'x-real-ip': '192.0.2.1' },
      });
      expect([res.status, await res.json()]).toEqual([409, { error: 'not_available' }]);
      const extracted = (await streamEvents(orgId)).find((e) => e.object_id === up.versionId && e.action === 'documents.version.extracted');
      expect(extracted?.new_values).toEqual({ state: 'rejected', code: 'pdf_javascript' });

      // The promoted copy goes with the refusal; its hash and reason stay in the row and the event.
      const key = `${orgId}/${up.versionId}`;
      // until() stops its worker at the refusal, which may hand the job back before it removed the copy, as
      // a shutdown would: the next worker finishes.
      await seen.runJobs(async () => expect.poll(() => real.get(DOCUMENTS_BUCKET, key), { timeout: 20_000 }).toBeNull(), { organizationId: orgId });
      // Left behind by a Storage that failed: the job delivered again removes it, and so does its failure.
      const [extractJob] = await queuedJobIds(EXTRACT_JOB, up.versionId);
      const kind = seen.documents?.jobKinds()[EXTRACT_JOB];
      await real.put(DOCUMENTS_BUCKET, key, Buffer.from('restos'));
      await kind?.run(job(EXTRACT_JOB, extractJob as string, orgId, up.versionId), new AbortController().signal);
      expect(await real.get(DOCUMENTS_BUCKET, key)).toBeNull();
      await real.put(DOCUMENTS_BUCKET, key, Buffer.from('restos'));
      await kind?.onFailure({ id: extractJob as string, kind: EXTRACT_JOB, organizationId: orgId, subjectId: up.versionId, state: 'dead', code: 'storage_failed' });
      expect(await real.get(DOCUMENTS_BUCKET, key)).toBeNull();
    } finally {
      await seen.end();
    }
  });

  it('fails indexing visibly without an AI gateway (no OpenRouter key yet)', async () => {
    const bare = harness({ jobs: 'organizations', documents: { clamd }, poolMax: 3 });
    try {
      const { slug, reviewer } = await lab(bare);
      const up = await upload(reviewer, slug, clean(), undefined, bare);
      expect(await until(reviewer, slug, up.documentId, up.versionId, undefined, bare)).toMatchObject({ state: 'failed', failure: { stage: 'index', code: 'indexing_unavailable' }, retryable: true });
      expect((await jobsOf(ownerPool, SCAN_JOB, up.versionId)).map((j) => j.maxAttempts)).toEqual([13]);
    } finally {
      await bare.end();
    }
  });
});