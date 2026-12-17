import { randomUUID } from 'node:crypto';
import type { DocumentDetail, VersionView } from '@mezq/contracts/documents';
import { afterAll, describe, expect, it } from 'vitest';
import { streamEvents } from '../cores/audit/testing.ts';
import { DOCUMENTS_BUCKET, EXTRACT_JOB, QUARANTINE_BUCKET } from '../cores/documents/index.ts';
import { docx, emptyPasswordPdf, objectStream, OLE2, pdf } from '../cores/documents/testing/fixtures.ts';
import { createObjectStore } from '../kernel/storage.ts';
import { localClamd } from '../kernel/testing/clamd.ts';
import { queuedJobs } from '../kernel/testing/db.ts';
import { localStorageConfig } from '../kernel/testing/local-db.ts';
import { EICAR } from '../kernel/testing/zip.ts';
import { harness, ORIGIN, type Browser } from './auth-testing.ts';
import { inviteMember, operator, organizationWithAdmin, type Member } from './org-testing.ts';

// The library over HTTP on the local stack (SC-07): the two-step upload into quarantine, the scan job
// with the real clamd and the structural check, promotion and its verified download, visible states
// that never hang, «Retry», the limits, and isolation between organizations.

// One clamd config object: a test points it away and back to make scans fail and succeed.
const clamd = { ...localClamd() };
const h = harness({ jobs: 'organizations', documents: { clamd, scanAttempts: 1 } });
afterAll(() => h.end());
const op = operator(h);
const store = createObjectStore(localStorageConfig());

const text = (body: string) => ({ name: 'informe.txt', bytes: Buffer.from(body) });
const clean = () => text(`Desviación ${randomUUID()}: temperatura fuera de rango en la cámara 3.\n`);

/** The PUT of an upload's bytes, as the browser sends it. */
function put(b: Browser, url: string, bytes: Uint8Array, headers: Record<string, string> = {}) {
  return h.app.request(url, {
    method: 'PUT',
    headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-real-ip': '192.0.2.1', 'content-type': 'application/octet-stream', cookie: `__Host-mezq_sid=${b.cookie}`, ...headers },
    body: bytes,
  });
}

async function intent(member: Member, slug: string, file: { name: string; bytes: Uint8Array }, documentId?: string) {
  return member.browser.call('POST', `/api/orgs/${slug}/documents/uploads`, { fileName: file.name, size: file.bytes.length, ...(documentId ? { documentId } : {}) });
}

/** Both steps; returns the ids and the PUT's status. */
async function upload(member: Member, slug: string, file: { name: string; bytes: Uint8Array }, documentId?: string) {
  const created = await intent(member, slug, file, documentId);
  if (created.status !== 201) throw new Error(`unexpected intent ${created.status}`);
  const body = created.body as { documentId: string; versionId: string; uploadUrl: string };
  const res = await put(member.browser, body.uploadUrl, file.bytes);
  return { ...body, status: res.status, answer: await res.json() };
}

/** The version once the worker moved it past `scanning`. */
async function settled(member: Member, slug: string, documentId: string, versionId: string): Promise<VersionView> {
  return h.runJobs(async () => {
    for (let tries = 0; tries < 600; tries++) {
      const detail = (await member.browser.call('GET', `/api/orgs/${slug}/documents/${documentId}`)).body as DocumentDetail;
      const version = detail.versions.find((v) => v.id === versionId);
      if (version && version.state !== 'scanning' && version.state !== 'uploading') return version;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('the scan did not settle');
  });
}

const download = (member: Member, slug: string, documentId: string, versionId: string) =>
  h.app.request(`/api/orgs/${slug}/documents/${documentId}/versions/${versionId}/download`, { headers: { cookie: `__Host-mezq_sid=${member.browser.cookie}`, 'x-real-ip': '192.0.2.1' } });

describe('an upload', () => {
  it('goes to quarantine, is scanned clean, promoted with its extraction queued, and downloads verified', async () => {
    const { id: orgId, slug, admin } = await organizationWithAdmin(h, await op);
    const file = { name: 'Informe de desviación – cámara 3.txt', bytes: clean().bytes };
    const up = await upload(admin, slug, file);
    expect(up).toMatchObject({ status: 200, answer: { status: 'done' } });
    expect((await admin.browser.call('GET', `/api/orgs/${slug}/documents/${up.documentId}`)).body).toMatchObject({ versions: [{ state: 'scanning', downloadable: false }] });
    // Received whole, so storage keeps it, in quarantine only.
    expect(await store.get(QUARANTINE_BUCKET, `${orgId}/${up.versionId}`)).not.toBeNull();

    const version = await settled(admin, slug, up.documentId, up.versionId);
    expect(version).toMatchObject({ state: 'clean', number: 1, fileName: file.name, format: 'txt', sizeBytes: file.bytes.length, downloadable: true, retryable: false, uploadedBy: { userId: admin.id, displayName: 'Admin Prueba' } });
    expect(version.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await queuedJobs(EXTRACT_JOB, up.versionId)).toEqual([`${EXTRACT_JOB}:${up.versionId}:0`]);
    expect(await store.get(QUARANTINE_BUCKET, `${orgId}/${up.versionId}`)).toBeNull();

    const res = await download(admin, slug, up.documentId, up.versionId);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="Informe de desviacion  camara 3.txt"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    expect(Buffer.from(await res.arrayBuffer()).equals(file.bytes)).toBe(true);

    const events = (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId);
    expect(events.map((e) => [e.action, e.actor_role])).toEqual([
      ['documents.version.uploaded', 'org_admin'],
      ['documents.version.scanned', 'system'],
    ]);
    expect(events[0]?.new_values).toMatchObject({ document_id: up.documentId, number: 1, file_name: file.name, size_bytes: file.bytes.length, sha256: version.sha256 });

    // A second version of the same document, listed with the library.
    const second = await upload(admin, slug, clean(), up.documentId);
    expect(second.documentId).toBe(up.documentId);
    await settled(admin, slug, up.documentId, second.versionId);
    expect((await admin.browser.call('GET', `/api/orgs/${slug}/documents`)).body).toMatchObject({ total: 1, nextCursor: null, items: [{ id: up.documentId, versions: 2, latest: { number: 2, state: 'clean' } }] });
  });

  it('is refused when its stored copy no longer matches its hash', async () => {
    const { id: orgId, slug, admin } = await organizationWithAdmin(h, await op);
    const up = await upload(admin, slug, clean());
    await settled(admin, slug, up.documentId, up.versionId);
    const original = await (await download(admin, slug, up.documentId, up.versionId)).arrayBuffer();
    const tampered = Buffer.from(original);
    tampered[0] = (tampered[0] as number) ^ 1;
    await store.put(DOCUMENTS_BUCKET, `${orgId}/${up.versionId}`, tampered);
    // The last bytes are held back until the hash matches: the reader never gets the whole file.
    const res = await download(admin, slug, up.documentId, up.versionId);
    await expect(res.arrayBuffer()).rejects.toThrow();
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
    const { slug, admin } = await organizationWithAdmin(h, await op);
    const up = await upload(admin, slug, file);
    expect(up.status).toBe(200);
    const version = await settled(admin, slug, up.documentId, up.versionId);
    expect(version).toMatchObject({ state: 'rejected', downloadable: false, retryable: false, rejection: { code } });
    if (code === 'malware') expect(version.rejection?.detail).toBe('Eicar-Test-Signature');
    expect(await queuedJobs(EXTRACT_JOB, up.versionId)).toEqual([]);
    const res = await download(admin, slug, up.documentId, up.versionId);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_available' });
  });

  it('passes a clean PDF and DOCX', async () => {
    const { slug, admin } = await organizationWithAdmin(h, await op);
    for (const file of [{ name: 'acta.pdf', bytes: pdf() }, { name: 'sop.docx', bytes: docx() }]) {
      const up = await upload(admin, slug, file);
      expect(await settled(admin, slug, up.documentId, up.versionId)).toMatchObject({ state: 'clean', fileName: file.name });
    }
  });

  it('that fails ends visibly failed, keeps the upload, and «Retry» scans it again, audited', async () => {
    const { id: orgId, slug, admin } = await organizationWithAdmin(h, await op);
    const reviewer = await inviteMember(h, admin, slug, ['qa_reviewer'], 'Rita Revisora');
    const port = clamd.port;
    clamd.port = 1;
    let up: Awaited<ReturnType<typeof upload>>;
    try {
      up = await upload(reviewer, slug, clean());
      // One attempt, then the worker hands the dead job to the core (onFailure).
      expect(await settled(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'failed', failure: { stage: 'scan', code: 'scan_unavailable' }, retryable: true, downloadable: false });
    } finally {
      clamd.port = port;
    }
    expect(await store.get(QUARANTINE_BUCKET, `${orgId}/${up.versionId}`)).not.toBeNull();
    const retry = `/api/orgs/${slug}/documents/${up.documentId}/versions/${up.versionId}/retry`;
    expect(await reviewer.browser.call('POST', retry, {})).toMatchObject({ status: 200, body: { status: 'done' } });
    expect(await settled(reviewer, slug, up.documentId, up.versionId)).toMatchObject({ state: 'clean', failure: null });
    expect(await reviewer.browser.call('POST', retry, {})).toMatchObject({ status: 409, body: { error: 'not_retryable' } });
    const events = (await streamEvents(orgId)).filter((e) => e.object_id === up.versionId).map((e) => [e.action, e.actor_role]);
    expect(events).toEqual([
      ['documents.version.uploaded', 'qa_reviewer'],
      ['documents.version.failed', 'system'],
      ['documents.version.retried', 'qa_reviewer'],
      ['documents.version.scanned', 'system'],
    ]);
    // A retried scan queues the extraction under the retry's own key.
    expect(await queuedJobs(EXTRACT_JOB, up.versionId)).toEqual([`${EXTRACT_JOB}:${up.versionId}:1`]);
  });
});

describe('the limits of an upload', () => {
  it('refuses a size past 50 MiB, a wrong format, other byte counts and a second PUT', async () => {
    const { slug, admin } = await organizationWithAdmin(h, await op);
    const uploads = `/api/orgs/${slug}/documents/uploads`;
    expect(await admin.browser.call('POST', uploads, { fileName: 'grande.pdf', size: 50 * 1024 * 1024 + 1 })).toMatchObject({ status: 400 });
    expect(await admin.browser.call('POST', uploads, { fileName: 'antiguo.doc', size: 10 })).toMatchObject({ status: 400 });
    expect(await admin.browser.call('POST', uploads, { fileName: '../x.pdf', size: 10 })).toMatchObject({ status: 400 });

    const file = clean();
    const created = (await intent(admin, slug, file)).body as { uploadUrl: string; documentId: string; versionId: string };
    // A declared length past the limit is refused before a byte is read.
    expect((await put(admin.browser, created.uploadUrl, file.bytes, { 'content-length': String(50 * 1024 * 1024 + 1) })).status).toBe(413);
    // JSON is not an upload's body type, and CSRF holds.
    expect((await put(admin.browser, created.uploadUrl, file.bytes, { 'content-type': 'application/json' })).status).toBe(415);
    expect((await put(admin.browser, created.uploadUrl, file.bytes, { origin: 'https://evil.example' })).status).toBe(403);
    // More or fewer bytes than declared, or another format, leave nothing behind.
    expect(await (await put(admin.browser, created.uploadUrl, Buffer.concat([file.bytes, Buffer.from('x')]))).json()).toEqual({ error: 'size_mismatch' });
    expect(await (await put(admin.browser, created.uploadUrl, file.bytes.subarray(1))).json()).toEqual({ error: 'size_mismatch' });
    const asPdf = (await intent(admin, slug, { name: 'informe.pdf', bytes: file.bytes })).body as { uploadUrl: string };
    const wrong = await put(admin.browser, asPdf.uploadUrl, file.bytes);
    expect([wrong.status, await wrong.json()]).toEqual([415, { error: 'unsupported_format' }]);
    // The right bytes still go through, once.
    expect((await put(admin.browser, created.uploadUrl, file.bytes)).status).toBe(200);
    expect(await (await put(admin.browser, created.uploadUrl, file.bytes)).json()).toEqual({ error: 'conflict' });
  });

  it('keeps at most 20 versions in the pipeline per organization, also under concurrent intents', async () => {
    const { slug, admin } = await organizationWithAdmin(h, await op);
    const answers = await Promise.all(Array.from({ length: 25 }, () => intent(admin, slug, clean())));
    expect(answers.filter((a) => a.status === 201)).toHaveLength(20);
    expect(answers.filter((a) => a.status === 429).map((a) => a.body)).toEqual(Array.from({ length: 5 }, () => ({ error: 'uploads_busy' })));
  });
});

describe('an intent whose bytes never arrive', () => {
  it('fails as upload_expired once its time passes, and its PUT is refused', async () => {
    const quick = harness({ jobs: 'organizations', documents: { clamd, uploadTtlMs: 300 } });
    try {
      const { slug, admin } = await organizationWithAdmin(quick, await operator(quick));
      const file = clean();
      const created = (await admin.browser.call('POST', `/api/orgs/${slug}/documents/uploads`, { fileName: file.name, size: file.bytes.length })).body as { documentId: string; versionId: string; uploadUrl: string };
      const failed = await quick.runJobs(async () => {
        for (let tries = 0; tries < 300; tries++) {
          const detail = (await admin.browser.call('GET', `/api/orgs/${slug}/documents/${created.documentId}`)).body as DocumentDetail;
          if (detail.versions[0]?.state === 'failed') return detail.versions[0];
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('the intent did not expire');
      });
      expect(failed).toMatchObject({ failure: { stage: 'upload', code: 'upload_expired' }, retryable: false });
      const res = await quick.app.request(created.uploadUrl, {
        method: 'PUT',
        headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/octet-stream', cookie: `__Host-mezq_sid=${admin.browser.cookie}` },
        body: file.bytes,
      });
      expect([res.status, await res.json()]).toEqual([410, { error: 'upload_expired' }]);
    } finally {
      await quick.end();
    }
  });
});

describe('the library of another organization', () => {
  it('reads as missing, and the read-only auditor never uploads', async () => {
    const first = await organizationWithAdmin(h, await op, 'Laboratorio Uno');
    const second = await organizationWithAdmin(h, await op, 'Laboratorio Dos');
    const up = await upload(first.admin, first.slug, clean());
    await settled(first.admin, first.slug, up.documentId, up.versionId);
    const other = second.admin;
    // Its own organization's URL, another organization's ids: the same 404 as ids that do not exist.
    for (const ids of [[up.documentId, up.versionId], [randomUUID(), randomUUID()]]) {
      const base = `/api/orgs/${second.slug}/documents/${ids[0]}`;
      expect(await other.browser.call('GET', base)).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect((await download(other, second.slug, ids[0] as string, ids[1] as string)).status).toBe(404);
      expect(await other.browser.call('POST', `${base}/versions/${ids[1]}/retry`, {})).toMatchObject({ status: 404 });
      expect(await (await put(other.browser, `/api/orgs/${second.slug}/documents/uploads/${ids[1]}`, Buffer.from('x'))).json()).toEqual({ error: 'not_found' });
    }
    expect(await other.browser.call('POST', `/api/orgs/${second.slug}/documents/uploads`, { fileName: 'x.txt', size: 1, documentId: up.documentId })).toMatchObject({ status: 404 });
    expect((await other.browser.call('GET', `/api/orgs/${second.slug}/documents`)).body).toMatchObject({ total: 0, items: [] });
    // Another organization's slug is not even a membership.
    expect((await other.browser.call('GET', `/api/orgs/${first.slug}/documents`)).status).toBe(404);

    const auditor = await inviteMember(h, first.admin, first.slug, ['auditor'], 'Ada Auditora');
    expect((await auditor.browser.call('GET', `/api/orgs/${first.slug}/documents`)).body).toMatchObject({ total: 1 });
    expect((await download(auditor, first.slug, up.documentId, up.versionId)).status).toBe(200);
    expect(await intent(auditor, first.slug, clean())).toMatchObject({ status: 403, body: { error: 'forbidden' } });
  });
});