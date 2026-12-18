import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { CaseContentV1 } from '@mezq/contracts/cases';
import type { ReportModelV1, ReportView } from '@mezq/contracts/exports';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { DB as ExportsDB } from '../../kernel/db/types/exports.ts';
import { schemaDb } from '../../kernel/db.ts';
import { startJobWorker } from '../../kernel/jobs/worker.ts';
import { createObjectStore, StorageError, type ObjectStore } from '../../kernel/storage.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { queuedJobs, urls } from '../../kernel/testing/db.ts';
import { claimJob, completeParkedJob, jobsOf } from '../../kernel/testing/jobs.ts';
import { localStorageConfig } from '../../kernel/testing/local-db.ts';
import { streamEvents } from '../audit/testing.ts';
import { createCases } from '../cases/index.ts';
import { SYNTHETIC_CASES } from '../cases/rules/fixtures.ts';
import { addVersion } from '../documents/testing.ts';
import { seedEvaluation } from '../evaluations/testing.ts';
import { addAccount } from '../identity/testing.ts';
import { addMember, addOrganization, renameOrganization } from '../organizations/testing.ts';
import { REVIEW_APPROVED_JOB } from '../reviews/index.ts';
import { seedReview, tamperDecision } from '../reviews/testing.ts';
import { createExports, EXPORTS_BUCKET, listReports, RENDER_JOB, type Actor } from './index.ts';
import { reportContentSha256 } from './model.ts';

// The exports core on the local stack (stage E5, SC-15; EXP-D4 to EXP-D6): an approved QA review,
// seeded through the reviews core's own commands, gets its ES and EN reports from the approval
// notice; the real worker renders them in an isolate into the local Storage, reading the model once
// for both languages; failures show on the report and «Retry» renders it again; downloads are
// audited before their first byte and verified against the stored hash; a ready report never
// changes; another organization and the administration reach nothing. Each test makes its own
// organization, and the workers take only its jobs.

vi.setConfig({ testTimeout: 180_000 });

const app = new pg.Pool({ connectionString: urls.app, max: 8 });
const owner = new pg.Pool({ connectionString: urls.admin, max: 2 });
afterAll(() => Promise.all([app.end(), owner.end()]));
const db = schemaDb<ExportsDB>(app, 'exports');
const real = createObjectStore(localStorageConfig());
/** Storage as the core sees it; a test may make it fail for a while. */
const faults: Partial<ObjectStore> = {};
const store: ObjectStore = {
  put: (...args) => (faults.put ?? real.put)(...args),
  get: (...args) => real.get(...args),
  copy: (...args) => real.copy(...args),
  delete: (...args) => real.delete(...args),
};
// Two attempts, so a render that keeps failing ends after one backoff (2 s) instead of four.
const reports = createExports({ pool: app, store, renderAttempts: 2 });
const kinds = reports.jobKinds();
const cases = createCases({ pool: app });
const CONTENT = SYNTHETIC_CASES.find((c) => c.id === 'es-minor-complete')?.input.content as CaseContentV1;
const randomIp = () => `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::1`;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function person(org: string, roles: string[], name: string): Promise<Actor> {
  const userId = randomUUID();
  await addAccount(userId);
  await addMember(org, userId, roles);
  return { userId, name, email: `${userId}@example.test` };
}

/** An organization with a case whose QA review is approved: the reviewer created and submitted it, and the approval queued its notice. */
async function world() {
  const org = await addOrganization();
  const reviewer = await person(org, ['qa_reviewer'], 'Rita Revisora');
  const approver = await person(org, ['qa_approver'], 'Álvaro Aprobador');
  const auditor = await person(org, ['auditor'], 'Aurora Auditora');
  const admin = await person(org, ['org_admin'], 'Adela Administradora');
  const ctx = { ip: randomIp(), requestId: 'req-exports' };
  const document = await addVersion(org, { state: 'indexed', name: 'registro.txt' });
  const created = await cases.create(reviewer, org, { content: CONTENT, documents: [{ role: 'deviation_report', versionId: document.versionId }], approverUserId: approver.userId }, ctx);
  if (typeof created === 'string') throw new Error(created);
  const submitted = await cases.submit(reviewer, org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
  if (typeof submitted === 'string' || submitted.outcome !== 'submitted') throw new Error('not submitted');
  const { evaluationId } = await seedEvaluation(urls.app, { organizationId: org, caseId: created.caseId, revisionId: created.revisionId, userId: reviewer.userId, state: 'completed' });
  const seeded = await seedReview(urls.app, { organizationId: org, caseId: created.caseId, evaluationId, reviewer, approver, state: 'approved' });
  return { org, reviewer, approver, auditor, admin, ctx, caseId: created.caseId, reference: created.reference, reviewId: seeded.reviewId, signatureId: seeded.approvalSignatureId as string };
}
type World = Awaited<ReturnType<typeof world>>;

const list = (w: Pick<World, 'org' | 'caseId'>) => withTenant(db, w.org, null, async (trx) => (await listReports(trx, w.org, w.caseId)) ?? []);
const events = async (org: string, prefix = 'exports.') => (await streamEvents(org)).filter((e) => e.action.startsWith(prefix));
const storedModel = (w: World) =>
  withTenant(db, w.org, null, async (trx) => {
    const row = await trx.selectFrom('models').selectAll().where('signature_id', '=', w.signatureId).executeTakeFirstOrThrow();
    return { contentSha256: row.content_sha256, model: JSON.parse(row.model) as ReportModelV1 };
  });

/** Runs one job of `kind` by hand, as one claim of the worker would, `times` times (a delivery repeated under the same claim), then completes it. */
async function runOnce(w: World, kind: string, times = 1) {
  const job = await claimJob(app, kind, 60_000, w.org);
  if (!job) throw new Error(`no ${kind} job`);
  for (let i = 0; i < times; i++) await kinds[kind]?.run(job, new AbortController().signal);
  await completeParkedJob(app, job);
  return job;
}

/** Runs the organization's export jobs on a real worker until `done` holds for its reports (bounded). */
async function settle(w: World, done: (r: ReportView[]) => boolean = (r) => r.length === 2 && r.every((x) => x.state !== 'pending')): Promise<ReportView[]> {
  const worker = startJobWorker(app, kinds, { idleMs: 50, organizationId: w.org });
  try {
    for (let tries = 0; tries < 600; tries++) {
      const rows = await list(w);
      if (done(rows)) return rows;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`the reports did not settle: ${JSON.stringify(await list(w))}`);
  } finally {
    await worker.stop();
  }
}

/** The whole body of a download, or the code it was cut with. */
async function drain(body: ReadableStream<Uint8Array>): Promise<Buffer | string> {
  try {
    return Buffer.from(await new Response(body).arrayBuffer());
  } catch (error) {
    return String((error as { code?: unknown }).code);
  }
}

describe('the approval notice', () => {
  it('creates the pending ES and EN reports with a render each; delivered again, nothing more', async () => {
    const w = await world();
    expect(await queuedJobs(REVIEW_APPROVED_JOB, w.reviewId)).toEqual([`${REVIEW_APPROVED_JOB}:${w.signatureId}`]);
    await runOnce(w, REVIEW_APPROVED_JOB, 2);
    const rows = await list(w);
    expect(rows.map((r) => [r.locale, r.state, r.reviewId, r.signatureId, r.templateVersion, r.contentSha256, r.historical])).toEqual([
      ['es', 'pending', w.reviewId, w.signatureId, 'report-1.0.0', null, false],
      ['en', 'pending', w.reviewId, w.signatureId, 'report-1.0.0', null, false],
    ]);
    for (const r of rows) expect(await queuedJobs(RENDER_JOB, r.id)).toEqual([`${RENDER_JOB}:${r.id}`]);
  });
});

describe('rendering', () => {
  it('leaves both reports ready with their hashes, size and event, the stored object giving the row’s hash', async () => {
    const w = await world();
    const rows = await settle(w);
    const { contentSha256, model } = await storedModel(w);
    expect(reportContentSha256(model)).toBe(contentSha256);
    expect(model.signatures.approval.id).toBe(w.signatureId);
    for (const r of rows) {
      expect(r).toMatchObject({ state: 'ready', errorCode: null, retries: 0, contentSha256, missingGlyphs: 0 });
      const object = await real.get(EXPORTS_BUCKET, `${w.org}/${r.id}/${r.fileSha256}.pdf`);
      const bytes = Buffer.from(await new Response(object?.body).arrayBuffer());
      expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(bytes.length).toBe(r.sizeBytes);
      expect(sha256(bytes)).toBe(r.fileSha256);
    }
    // Same model, two languages: one content hash, two files.
    expect(rows[0]?.fileSha256).not.toBe(rows[1]?.fileSha256);
    const generated = await events(w.org);
    expect(generated.map((e) => [e.action, e.actor_role])).toEqual([
      ['exports.report.generated', 'system'],
      ['exports.report.generated', 'system'],
    ]);
    for (const r of rows) {
      expect(generated.find((e) => e.object_id === r.id)?.new_values).toEqual({
        state: 'ready',
        review_id: w.reviewId,
        signature_id: w.signatureId,
        case_id: w.caseId,
        revision_id: r.revisionId,
        locale: r.locale,
        template_version: 'report-1.0.0',
        content_sha256: contentSha256,
        file_sha256: r.fileSha256,
        size_bytes: r.sizeBytes,
        missing_glyphs: 0,
      });
    }
  });

  it('reads what can change once for both languages: a rename between the two renders changes neither', async () => {
    const w = await world();
    await runOnce(w, REVIEW_APPROVED_JOB);
    // Each render delivered twice under its claim: the second finds it ready and changes nothing.
    const first = await runOnce(w, RENDER_JOB, 2);
    await renameOrganization(w.org, 'Renamed between the two renders');
    const second = await runOnce(w, RENDER_JOB, 2);
    expect(first.subjectId).not.toBe(second.subjectId);
    const rows = await list(w);
    expect(rows.map((r) => r.state)).toEqual(['ready', 'ready']);
    expect(rows[0]?.contentSha256).toBe(rows[1]?.contentSha256);
    expect((await storedModel(w)).model.organization.name).toBe('Test');
    expect((await events(w.org)).map((e) => e.action)).toEqual(['exports.report.generated', 'exports.report.generated']);
  });

  it('never draws a report from a record that does not verify: integrity_failed, not tried again', async () => {
    const w = await world();
    await runOnce(w, REVIEW_APPROVED_JOB);
    await tamperDecision(w.reviewId);
    const rows = await settle(w);
    for (const r of rows) {
      expect(r).toMatchObject({ state: 'failed', errorCode: 'integrity_failed', contentSha256: null, fileSha256: null });
      expect(await jobsOf(owner, RENDER_JOB, r.id)).toMatchObject([{ state: 'failed', attempts: 1, lastErrorCode: 'integrity_failed', failureHandled: true }]);
    }
    expect((await events(w.org)).map((e) => [e.action, e.new_values])).toEqual([
      ['exports.report.failed', { state: 'failed', code: 'integrity_failed' }],
      ['exports.report.failed', { state: 'failed', code: 'integrity_failed' }],
    ]);
  });

  it('tries Storage again when it was down, and then stores', async () => {
    const w = await world();
    // Storage refuses each report's first upload, then is back.
    const refused = new Set<string>();
    faults.put = (bucket, key, ...rest) => {
      if (refused.has(key)) return real.put(bucket, key, ...rest);
      refused.add(key);
      return Promise.reject(new StorageError(503));
    };
    try {
      const rows = await settle(w);
      expect(refused.size).toBe(2);
      for (const r of rows) {
        expect(r).toMatchObject({ state: 'ready', retries: 0 });
        expect(await jobsOf(owner, RENDER_JOB, r.id)).toMatchObject([{ state: 'succeeded', attempts: 2 }]);
      }
    } finally {
      delete faults.put;
    }
  });

  it('a failure past its attempts shows on the report, and «Retry» by an editor renders it again, audited', async () => {
    const w = await world();
    faults.put = () => Promise.reject(new StorageError(503));
    let rows: ReportView[];
    try {
      rows = await settle(w);
    } finally {
      delete faults.put;
    }
    for (const r of rows) expect(r).toMatchObject({ state: 'failed', errorCode: 'storage_unavailable', retries: 0 });
    const es = rows[0] as ReportView;
    // Readers and the administration do not retry; another organization does not see it.
    expect(await reports.retry(w.org, es.id, w.auditor, w.ctx)).toBe('forbidden');
    expect(await reports.retry(w.org, es.id, w.admin, w.ctx)).toBe('forbidden');
    const elsewhere = await addOrganization();
    expect(await reports.retry(elsewhere, es.id, await person(elsewhere, ['qa_reviewer'], 'Otra'), w.ctx)).toBe('not_found');

    expect(await reports.retry(w.org, es.id, w.reviewer, w.ctx)).toBe('done');
    expect(await reports.retry(w.org, es.id, w.reviewer, w.ctx)).toBe('not_retryable');
    expect(await reports.retry(w.org, rows[1]?.id as string, w.approver, w.ctx)).toBe('done');
    expect(await queuedJobs(RENDER_JOB, es.id)).toEqual([`${RENDER_JOB}:${es.id}`, `${RENDER_JOB}:${es.id}:1`]);
    const after = await settle(w, (r) => r.every((x) => x.state === 'ready'));
    for (const r of after) expect(r).toMatchObject({ state: 'ready', errorCode: null, retries: 1 });
    expect(await reports.retry(w.org, es.id, w.reviewer, w.ctx)).toBe('not_retryable');
    const trail = await events(w.org);
    expect(trail.filter((e) => e.action === 'exports.report.retried').map((e) => [e.object_id, e.actor_user_id, e.actor_role, e.ip, e.old_values, e.new_values])).toEqual([
      [es.id, w.reviewer.userId, 'qa_reviewer', w.ctx.ip, { state: 'failed', code: 'storage_unavailable' }, { state: 'pending', retries: 1 }],
      [rows[1]?.id, w.approver.userId, 'qa_approver', w.ctx.ip, { state: 'failed', code: 'storage_unavailable' }, { state: 'pending', retries: 1 }],
    ]);
    expect(trail.filter((e) => e.action === 'exports.report.failed')).toHaveLength(2);
  });
});

describe('downloading', () => {
  it('records the download before the first byte, then streams the verified bytes, for the case’s readers only', async () => {
    const w = await world();
    const [es, en] = await settle(w);
    const opened = await reports.openReport(w.org, es?.id as string, w.auditor, w.ctx);
    if (typeof opened === 'string') throw new Error(opened);
    // Nothing read yet: the event is already there.
    expect((await events(w.org, 'exports.report.downloaded')).map((e) => [e.object_id, e.actor_user_id, e.actor_role, e.ip, e.new_values])).toEqual([
      [es?.id, w.auditor.userId, 'auditor', w.ctx.ip, { file_sha256: es?.fileSha256, locale: 'es' }],
    ]);
    expect(opened).toMatchObject({ fileName: `${w.reference}-r1-revision-qa-es.pdf`, size: es?.sizeBytes, sha256: es?.fileSha256 });
    const bytes = await drain(opened.body);
    expect(typeof bytes !== 'string' && sha256(bytes)).toBe(es?.fileSha256);
    const english = await reports.openReport(w.org, en?.id as string, w.approver, w.ctx);
    expect(typeof english !== 'string' && english.fileName).toBe(`${w.reference}-r1-qa-review-en.pdf`);
    if (typeof english !== 'string') await english.body.cancel();

    expect(await reports.openReport(w.org, es?.id as string, w.admin, w.ctx)).toBe('forbidden');
    const elsewhere = await addOrganization();
    expect(await reports.openReport(elsewhere, es?.id as string, await person(elsewhere, ['auditor'], 'Otra'), w.ctx)).toBe('not_found');
    expect(await withTenant(db, elsewhere, null, (trx) => listReports(trx, elsewhere, w.caseId))).toBeUndefined();
    expect((await events(w.org, 'exports.report.downloaded')).map((e) => e.actor_user_id)).toEqual([w.auditor.userId, w.approver.userId]);
  });

  it('a pending report is not available', async () => {
    const w = await world();
    await runOnce(w, REVIEW_APPROVED_JOB);
    const [es] = await list(w);
    expect(await reports.openReport(w.org, es?.id as string, w.reviewer, w.ctx)).toBe('not_available');
  });

  it('cuts a download whose stored bytes were changed, and audits it', async () => {
    const w = await world();
    const [es, en] = await settle(w);
    const key = (r: ReportView | undefined) => `${w.org}/${r?.id}/${r?.fileSha256}.pdf`;
    // Same size, other bytes: refused only once the whole content is read, before its last chunk leaves.
    const original = Buffer.from(await new Response((await real.get(EXPORTS_BUCKET, key(es)))?.body).arrayBuffer());
    const changed = Buffer.from(original);
    changed[changed.length - 10] = (changed[changed.length - 10] as number) ^ 0xff;
    await real.put(EXPORTS_BUCKET, key(es), changed);
    const opened = await reports.openReport(w.org, es?.id as string, w.reviewer, w.ctx);
    if (typeof opened === 'string') throw new Error(opened);
    expect(await drain(opened.body)).toBe('integrity_mismatch');
    // Another size: refused before anything is sent.
    await real.put(EXPORTS_BUCKET, key(en), Buffer.from('not the report'));
    expect(await reports.openReport(w.org, en?.id as string, w.reviewer, w.ctx)).toBe('integrity_mismatch');
    await vi.waitFor(async () => expect((await events(w.org, 'exports.report.integrity_mismatch')).length).toBe(2));
    expect((await events(w.org, 'exports.report.integrity_mismatch')).map((e) => [e.object_id, e.actor_user_id, e.new_values])).toEqual([
      [es?.id, w.reviewer.userId, { file_sha256: es?.fileSha256 }],
      [en?.id, w.reviewer.userId, { file_sha256: en?.fileSha256 }],
    ]);
  });

  it('after the case is reopened the report is historical and can still be downloaded', async () => {
    const w = await world();
    const [es] = await settle(w);
    expect(await cases.reopen(w.reviewer, w.org, w.caseId, { reason: 'Nueva información del proveedor' }, w.ctx)).toBe('done');
    expect((await list(w)).map((r) => [r.state, r.historical])).toEqual([
      ['ready', true],
      ['ready', true],
    ]);
    const opened = await reports.openReport(w.org, es?.id as string, w.auditor, w.ctx);
    if (typeof opened === 'string') throw new Error(opened);
    const bytes = await drain(opened.body);
    expect(typeof bytes !== 'string' && sha256(bytes)).toBe(es?.fileSha256);
  });
});

describe('immutability', () => {
  it('a ready report never changes, not even for the tables’ owner, and no report or model is removed', async () => {
    const w = await world();
    const [es] = await settle(w);
    const id = es?.id as string;
    await expect(owner.query("update exports.reports set file_sha256 = repeat('0', 64) where id = $1", [id])).rejects.toThrow(/never changes/);
    await expect(owner.query("update exports.reports set state = 'failed', error_code = 'render_failed' where id = $1", [id])).rejects.toThrow(/never changes/);
    await expect(withTenant(db, w.org, null, (trx) => trx.updateTable('reports').set({ state: 'pending' }).where('id', '=', id).execute())).rejects.toThrow(/never changes/);
    await expect(owner.query('delete from exports.reports where id = $1', [id])).rejects.toThrow(/append-only/);
    await expect(owner.query("update exports.models set model = '{}' where signature_id = $1", [w.signatureId])).rejects.toThrow(/append-only/);
    await expect(owner.query('delete from exports.models where signature_id = $1', [w.signatureId])).rejects.toThrow(/append-only/);
    // mezq_app holds no delete at all.
    await expect(withTenant(db, w.org, null, (trx) => trx.deleteFrom('reports').where('id', '=', id).execute())).rejects.toThrow(/permission denied/);
  });

  it('a report moves only pending → ready | failed and failed → pending', async () => {
    const w = await world();
    await runOnce(w, REVIEW_APPROVED_JOB);
    const [es] = await list(w);
    await expect(owner.query("update exports.reports set state = 'pending', retries = 1 where id = $1", [es?.id])).rejects.toThrow(/does not move from pending to pending/);
    await expect(owner.query("update exports.reports set state = 'failed', error_code = 'render_failed', locale = 'en' where id = $1", [es?.id])).rejects.toThrow(/keeps what it is a report of/);
  });
});