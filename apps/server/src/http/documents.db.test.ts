import { createHash, randomUUID } from 'node:crypto';
import { POLL_HEADER } from '@mezq/contracts/auth';
import type { DocumentDetail, VersionView } from '@mezq/contracts/documents';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { streamEvents } from '../cores/audit/testing.ts';
import { DOCUMENTS_BUCKET, EXTRACT_JOB, QUARANTINE_BUCKET, SCAN_JOB, UPLOAD_EXPIRY_JOB } from '../cores/documents/index.ts';
import { docx, emptyPasswordPdf, objectStream, OLE2, pdf } from '../cores/documents/testing/fixtures.ts';
import { idleSessions, openSessions } from '../cores/identity/testing.ts';
import { createObjectStore, StorageError, type ObjectStore } from '../kernel/storage.ts';
import { localClamd } from '../kernel/testing/clamd.ts';
import { queuedJobIds, queuedJobs } from '../kernel/testing/db.ts';
import { localStorageConfig } from '../kernel/testing/local-db.ts';
import { EICAR } from '../kernel/testing/zip.ts';
import { harness, ORIGIN, type Browser } from './auth-testing.ts';
import { inviteMember, operator, organizationWithAdmin, type Member } from './org-testing.ts';

// The library over HTTP on the local stack (SC-07): the two-step upload into quarantine, the scan job
// with the real clamd and the structural check, promotion of the verified bytes and their verified,
// audited download, visible states that never hang, «Retry», the limits, the roles (DOC-D7) and
// isolation between organizations.

const real = createObjectStore(localStorageConfig());
/** Storage as the core sees it; a test may replace some of its calls for a while. */
const faults: Partial<ObjectStore> = {};
const store: ObjectStore = {
  put: (...args) => (faults.put ?? real.put)(...args),
  get: (...args) => (faults.get ?? real.get)(...args),
  copy: (...args) => real.copy(...args),
  delete: (...args) => (faults.delete ?? real.delete)(...args),
};
// Every test here uploads, scans with the real clamd and runs the worker: under the full suite's load
// that takes longer than the default 5 s.
vi.setConfig({ testTimeout: 60_000 });

// One clamd config object: a test points it away and back to make scans fail and succeed.
const clamd = { ...localClamd() };
const h = harness({ jobs: 'organizations', documents: { clamd, store, scanAttempts: 1 }, poolMax: 4 });
afterAll(() => h.end());
const op = operator(h);

const clean = () => ({ name: 'informe.txt', bytes: Buffer.from(`Desviación ${randomUUID()}: temperatura fuera de rango en la cámara 3.\n`) });
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** An organization with its administrator and a QA reviewer, who uploads (DOC-D7). */
async function lab(on = h) {
  const { id, slug, admin } = await organizationWithAdmin(on, await (on === h ? op : operator(on)));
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

/** The version once `done` says so, running the worker meanwhile. */
async function until(member: Member, slug: string, documentId: string, versionId: string, done = (v: VersionView) => !['uploading', 'receiving', 'scanning'].includes(v.state), on = h): Promise<VersionView> {
  return on.runJobs(async () => {
    let last: VersionView | undefined;
    for (let tries = 0; tries < 450; tries++) {
      last = await versionOf(member, slug, documentId, versionId);
      if (last && done(last)) return last;
      await new Promise((r) => setTimeout(r, 100));
    }
    // Where it stopped, before the test's own timeout hides it.
    throw new Error(`the version did not settle: ${last?.state ?? 'missing'} ${last?.failure?.code ?? ''}`);
  });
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

describe('an upload', () => {
  it('goes to quarantine, is scanned clean, promoted with its extraction queued, and downloads verified and audited', async () => {
    const { orgId, slug, reviewer } = await lab();
    const file = { name: 'Informe de desviación – cámara 3.txt', bytes: clean().bytes };
    const up = await upload(reviewer, slug, file);
    expect(up).toMatchObject({ status: 200, answer: { status: 'done' } });
    expect(await versionOf(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'scanning', downloadable: false });
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${up.versionId}`)).not.toBeNull();

    const version = await until(reviewer, slug, up.documentId, up.versionId);
    expect(version).toMatchObject({ state: 'clean', number: 1, fileName: file.name, format: 'txt', sizeBytes: file.bytes.length, downloadable: true, retryable: false, sha256: sha(file.bytes) });
    expect(await queuedJobs(EXTRACT_JOB, up.versionId)).toEqual([`${EXTRACT_JOB}:${up.versionId}:0`]);
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${up.versionId}`)).toBeNull();

    const res = await download(reviewer, slug, up.documentId, up.versionId);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="Informe de desviacion  camara 3.txt"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    expect(Buffer.from(await res.arrayBuffer()).equals(file.bytes)).toBe(true);

    const events = (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId);
    expect(events.map((e) => [e.action, e.actor_role])).toEqual([
      ['documents.version.uploaded', 'qa_reviewer'],
      ['documents.version.scanned', 'system'],
      ['documents.version.downloaded', 'qa_reviewer'],
    ]);
    expect(events[2]).toMatchObject({ actor_user_id: reviewer.id, new_values: { document_id: up.documentId, number: 1, sha256: version.sha256 }, ip: '192.0.2.1' });

    // A second version of the same document; the library reads only the latest and the count.
    const second = await upload(reviewer, slug, clean(), up.documentId);
    await until(reviewer, slug, up.documentId, second.versionId);
    expect((await reviewer.browser.call('GET', `/api/orgs/${slug}/documents`)).body).toMatchObject({ total: 1, items: [{ id: up.documentId, versions: 2, latest: { number: 2, state: 'clean' } }] });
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
      expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'clean' });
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
    expect(await until(reviewer, slug, created.documentId, created.versionId)).toMatchObject({ state: 'clean', sha256: sha(file.bytes) });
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
    await expect.poll(async () => (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId && e.action === 'documents.version.integrity_failed').length).toBe(2);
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

  it('passes a clean PDF and DOCX', async () => {
    const { slug, reviewer } = await lab();
    for (const file of [{ name: 'acta.pdf', bytes: pdf() }, { name: 'sop.docx', bytes: docx() }]) {
      const up = await upload(reviewer, slug, file);
      expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'clean', fileName: file.name });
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
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'clean', failure: null });
    expect(await reviewer.browser.call('POST', retry, {})).toMatchObject({ status: 409, body: { error: 'not_retryable' } });
    const events = (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId).map((e) => [e.action, e.actor_role]);
    expect(events).toEqual([
      ['documents.version.uploaded', 'qa_reviewer'],
      ['documents.version.failed', 'system'],
      ['documents.version.retried', 'qa_reviewer'],
      ['documents.version.scanned', 'system'],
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
    expect(await until(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'clean' });
  });

  it('never stays with a terminal version: a cleanup that keeps failing is tried again by the failure handlers', async () => {
    const { orgId, slug, reviewer } = await lab();
    const rejected = await upload(reviewer, slug, { name: 'eicar.txt', bytes: Buffer.from(EICAR) });
    await until(reviewer, slug, rejected.documentId, rejected.versionId);
    const refused = (await intent(reviewer, slug, clean())).body as { versionId: string; uploadUrl: string };
    expect((await put(reviewer.browser, refused.uploadUrl, Buffer.from('x'))).status).toBe(400);
    const kinds = h.documents?.jobKinds();
    const cases = [
      { versionId: rejected.versionId, kind: SCAN_JOB },
      { versionId: refused.versionId, kind: UPLOAD_EXPIRY_JOB },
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
    expect(events.map((e) => [e.action, e.actor_role, e.new_values])).toEqual([['documents.version.failed', 'qa_reviewer', { state: 'failed', stage: 'upload', code: 'upload_cancelled' }]]);
    expect(await real.get(QUARANTINE_BUCKET, `${orgId}/${created.versionId}`)).toBeNull();
    // Past cancelling once the bytes arrived.
    const done = await upload(reviewer, slug, clean());
    expect(await reviewer.browser.call('POST', `/api/orgs/${slug}/documents/uploads/${done.versionId}/cancel`, {})).toMatchObject({ status: 409, body: { error: 'conflict' } });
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
      const failed = (await streamEvents(orgId)).filter((e) => e.object_id === versionId);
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
      slow.release();
      expect((await crossingPut).status).toBe(200);
      expect(await settle(crossing, (v) => v.state === 'clean')).toMatchObject({ state: 'clean' });
      // The stalled one is cut at its own deadline.
      const cut = await stalledPut;
      expect([cut.status, await cut.json()]).toEqual([400, { error: 'upload_interrupted' }]);
      expect(await versionOf(reviewer, slug, stalled.documentId, stalled.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'upload', code: 'upload_interrupted' } });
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
  it('admits at most 20 moving versions, under concurrent intents too; clean ones wait outside it until T13', async () => {
    const { slug, reviewer } = await lab();
    const answers = await Promise.all(Array.from({ length: 25 }, () => intent(reviewer, slug, clean())));
    expect(answers.filter((a) => a.status === 201)).toHaveLength(20);
    expect(answers.filter((a) => a.status === 429).map((a) => a.body)).toEqual(Array.from({ length: 5 }, () => ({ error: 'uploads_busy' })));
  });

  it('holds «Retry» to the same limit, under concurrency, and lets clean versions out of it', async () => {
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
      // One clean, two failed: one intent fills a place, and the two retries race for the other.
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