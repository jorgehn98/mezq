import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ReportModelV1, ReportView } from '@mezq/contracts/exports';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { DB as ExportsDB } from '../../kernel/db/types/exports.ts';
import { schemaDb } from '../../kernel/db.ts';
import { startJobWorker, type JobKind } from '../../kernel/jobs/worker.ts';
import { createObjectStore, StorageError, type ObjectStore } from '../../kernel/storage.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { queuedJobs, urls } from '../../kernel/testing/db.ts';
import { claimJob, completeParkedJob, expireLease, jobsOf, makeDue } from '../../kernel/testing/jobs.ts';
import { localStorageConfig } from '../../kernel/testing/local-db.ts';
import { streamEvents } from '../audit/testing.ts';
import { createCases } from '../cases/index.ts';
import { transition } from '../cases/testing.ts';
import { WITHOUT_EFFECTIVENESS } from '../cases/rules/fixtures.ts';
import { addVersion } from '../documents/testing.ts';
import { evaluationForReview } from '../evaluations/index.ts';
import { seedEvaluation, tamperEvaluation } from '../evaluations/testing.ts';
import { addAccount } from '../identity/testing.ts';
import { addMember, addOrganization, renameOrganization } from '../organizations/testing.ts';
import { REVIEW_APPROVED_JOB } from '../reviews/index.ts';
import { rewriteSigner, seedReview, tamperDecision } from '../reviews/testing.ts';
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
  get: (...args) => (faults.get ?? real.get)(...args),
  copy: (...args) => real.copy(...args),
  delete: (...args) => real.delete(...args),
};
// Two attempts, so a render that keeps failing ends after one backoff (2 s) instead of four.
const reports = createExports({ pool: app, store, renderAttempts: 2 });
const kinds = reports.jobKinds();
/** The database as a second instance of the core sees it: a test may take it down (every new connection refused). */
const outage = { down: false };
const flakyPool = new Proxy(app, {
  get(target, prop) {
    if (prop === 'connect') return () => (outage.down ? Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })) : target.connect());
    const value: unknown = Reflect.get(target, prop, target);
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
  },
});
const flaky = createExports({ pool: flakyPool, store, renderAttempts: 2 });
const cases = createCases({ pool: app });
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
  const created = await cases.create(reviewer, org, { content: WITHOUT_EFFECTIVENESS, documents: [{ role: 'deviation_report', versionId: document.versionId }], approverUserId: approver.userId }, ctx);
  if (typeof created === 'string') throw new Error(created);
  const submitted = await cases.submit(reviewer, org, created.caseId, { expectedHeadRevisionId: created.revisionId }, ctx);
  if (typeof submitted === 'string' || submitted.outcome !== 'submitted') throw new Error('not submitted');
  const { evaluationId } = await seedEvaluation(urls.app, { organizationId: org, caseId: created.caseId, revisionId: created.revisionId, userId: reviewer.userId, state: 'completed' });
  const seeded = await seedReview(urls.app, { organizationId: org, caseId: created.caseId, evaluationId, reviewer, approver, state: 'approved' });
  return { org, reviewer, approver, auditor, admin, ctx, caseId: created.caseId, reference: created.reference, evaluationId, reviewId: seeded.reviewId, signatureId: seeded.approvalSignatureId as string };
}
type World = Awaited<ReturnType<typeof world>>;

const list = (w: Pick<World, 'org' | 'caseId'>) => withTenant(db, w.org, null, async (trx) => (await listReports(trx, w.org, w.caseId)) ?? []);
const events = async (org: string, prefix = 'exports.') => (await streamEvents(org)).filter((e) => e.action.startsWith(prefix));
const storedModel = (w: World) =>
  withTenant(db, w.org, null, async (trx) => {
    const row = await trx.selectFrom('models').selectAll().where('signature_id', '=', w.signatureId).executeTakeFirstOrThrow();
    return { contentSha256: row.content_sha256, model: JSON.parse(row.model) as ReportModelV1 };
  });

/** Claims the next job of `kind` of the organization, as a worker would, for `leaseMs`. */
async function claim(w: World, kind: string, leaseMs = 60_000) {
  const job = await claimJob(app, kind, leaseMs, w.org);
  if (!job) throw new Error(`no ${kind} job`);
  return job;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The code a job's run ended with, or `done`. */
const outcome = (run: Promise<void>) => run.then(() => 'done', (error: unknown) => String((error as { code?: unknown }).code));
const reportRow = (w: World, id: string) => withTenant(db, w.org, null, (trx) => trx.selectFrom('reports').selectAll().where('id', '=', id).executeTakeFirstOrThrow());

/**
 * Waits, a bounded time (5 s), until `n` backends wait behind the backend `pid` (directly or behind
 * one that waits for it), to start a race at the point it is about.
 */
async function blockedBy(pid: number, n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await owner.query<{ n: number }>(
      `with recursive waiting(pid) as (
         select a.pid from pg_stat_activity a where $1 = any(pg_blocking_pids(a.pid))
         union
         select a.pid from pg_stat_activity a join waiting w on w.pid = any(pg_blocking_pids(a.pid))
       ) select count(*)::int as n from waiting`,
      [pid],
    );
    if ((rows[0]?.n ?? 0) >= n) return;
    await sleep(25);
  }
  throw new Error(`fewer than ${n} backends ever waited behind ${pid}`);
}

/** Runs one job of `kind` by hand, as one claim of the worker would, `times` times (a delivery repeated under the same claim), then completes it. */
async function runOnce(w: World, kind: string, times = 1) {
  const job = await claim(w, kind);
  for (let i = 0; i < times; i++) await kinds[kind]?.run(job, new AbortController().signal);
  await completeParkedJob(app, job);
  return job;
}

/** Runs the organization's export jobs on a real worker until `done` holds for its reports (bounded). */
async function settle(w: World, done: (r: ReportView[]) => boolean | Promise<boolean> = (r) => r.length === 2 && r.every((x) => x.state !== 'pending'), using = kinds, meanwhile?: () => Promise<void>): Promise<ReportView[]> {
  const worker = startJobWorker(app, using, { idleMs: 50, organizationId: w.org, onError: () => undefined });
  try {
    for (let tries = 0; tries < 600; tries++) {
      const rows = outage.down ? [] : await list(w);
      if (await done(rows)) return rows;
      await meanwhile?.();
      await sleep(100);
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

  it('creates the reports without verifying them: a record changed before the notice leaves two failed reports, not none', async () => {
    const w = await world();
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

  it('a notice whose attempts all failed on a database that was down still leaves its reports once it is back', async () => {
    const w = await world();
    const [notice] = await jobsOf(owner, REVIEW_APPROVED_JOB, w.reviewId);
    outage.down = true;
    try {
      // Every attempt fails; the waits between them are skipped.
      await settle(w, async () => (await jobsOf(owner, REVIEW_APPROVED_JOB, w.reviewId))[0]?.state === 'dead', flaky.jobKinds(), () => makeDue(owner, notice?.id as string));
    } finally {
      outage.down = false;
    }
    expect(await jobsOf(owner, REVIEW_APPROVED_JOB, w.reviewId)).toMatchObject([{ state: 'dead', attempts: 5, lastErrorCode: 'unexpected' }]);
    // The failure handler creates them (at once, or when the queue hands it the failure again).
    const rows = await settle(w, (r) => r.length === 2 && r.every((x) => x.state === 'ready'), flaky.jobKinds());
    expect(rows.map((r) => r.locale)).toEqual(['es', 'en']);
    expect((await jobsOf(owner, REVIEW_APPROVED_JOB, w.reviewId))[0]?.failureHandled).toBe(true);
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
    const { model } = await storedModel(w);
    expect(model.organization.name).toBe('Test');
    // What the channels give and nothing else covers: the accounts that signed, each run and the sections it abstained in.
    expect([model.signatures.review.signerEmail, model.signatures.approval.signerEmail, model.submissions[0]?.signedBy.email]).toEqual([w.reviewer.email, w.approver.email, w.reviewer.email]);
    expect(model.evaluations.map((e) => e.runs.map((r) => [r.number, r.state, r.requestedBy.userId]))).toEqual([[[1, 'completed', w.reviewer.userId]]]);
    expect(model.sections.filter((s) => s.status === 'insufficient_evidence').map((s) => s.section)).toEqual(['impact', 'root_cause', 'effectiveness', 'recommendation']);
    expect(model.revision.documents.map((d) => d.pagesWithoutText)).toEqual([[]]);
    expect((await events(w.org)).map((e) => e.action)).toEqual(['exports.report.generated', 'exports.report.generated']);
  });

  it('never draws a report from a record that changed after the notice: integrity_failed, not tried again', async () => {
    const w = await world();
    await runOnce(w, REVIEW_APPROVED_JOB);
    await tamperDecision(w.reviewId);
    for (const r of await settle(w)) expect(r).toMatchObject({ state: 'failed', errorCode: 'integrity_failed', retries: 0 });
  });

  it.each(['{"a":1.5}', '{}', '{'])('nor from a stored model that agrees with its hash and cannot be one: %s', async (model) => {
    const w = await world();
    await runOnce(w, REVIEW_APPROVED_JOB);
    await owner.query('insert into exports.models (signature_id, organization_id, review_id, content_sha256, model) values ($1, $2, $3, $4, $5)', [w.signatureId, w.org, w.reviewId, createHash('sha256').update(model).digest('hex'), model]);
    for (const r of await settle(w)) expect(r).toMatchObject({ state: 'failed', errorCode: 'integrity_failed', retries: 0 });
  });

  it('nor with a finding that is not the one evaluated, nor with a signature its audit event does not recognize', async () => {
    const altered = await world();
    await runOnce(altered, REVIEW_APPROVED_JOB);
    const evaluation = await withTenant(db, altered.org, null, (trx) => evaluationForReview(trx, altered.org, altered.evaluationId));
    await tamperEvaluation('findings', evaluation?.findings.find((f) => f.origin === 'model')?.id as string, "statement = 'La causa raíz está plenamente apoyada', severity = 'low'");
    for (const r of await settle(altered)) expect(r).toMatchObject({ state: 'failed', errorCode: 'integrity_failed', retries: 0 });

    // The rows of the signature agree with each other: only the chained event tells.
    const rewritten = await world();
    await runOnce(rewritten, REVIEW_APPROVED_JOB);
    await rewriteSigner(rewritten.signatureId, 'Otra persona');
    for (const r of await settle(rewritten)) expect(r).toMatchObject({ state: 'failed', errorCode: 'integrity_failed', retries: 0 });
  });

  it('builds the model once when both languages render at the same time', async () => {
    const w = await world();
    await runOnce(w, REVIEW_APPROVED_JOB);
    const [a, b] = [await claim(w, RENDER_JOB), await claim(w, RENDER_JOB)];
    // An uncommitted model of the approval holds both renders at their insert, after both read and built theirs.
    const holder = await owner.connect();
    let runs: Promise<string>[] = [];
    try {
      await holder.query('begin');
      await holder.query("insert into exports.models (signature_id, organization_id, review_id, content_sha256, model) values ($1, $2, $3, repeat('0', 64), '{}')", [w.signatureId, w.org, w.reviewId]);
      const pid = (await holder.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid as number;
      runs = [a, b].map((job) => outcome((kinds[RENDER_JOB] as JobKind).run(job, new AbortController().signal)));
      await blockedBy(pid, 2);
    } finally {
      // Rolled back whatever happened, which lets the renders it holds go on; both end before the
      // connection goes back to the pool, and one whose rollback failed is discarded, not reused.
      const failed = await holder.query('rollback').then(
        () => undefined,
        (error: unknown) => (error instanceof Error ? error : new Error('rollback failed')),
      );
      await Promise.allSettled(runs);
      holder.release(failed);
    }
    expect(await Promise.all(runs)).toEqual(['done', 'done']);
    for (const job of [a, b]) await completeParkedJob(app, job);
    const rows = await list(w);
    expect(rows.map((r) => r.state)).toEqual(['ready', 'ready']);
    expect(rows[0]?.contentSha256).toBe(rows[1]?.contentSha256);
    expect(rows[0]?.contentSha256).toBe((await storedModel(w)).contentSha256);
  });

  it('a render whose claim ran out while Storage held its upload publishes nothing; the claim that replaced it does', async () => {
    const w = await world();
    await runOnce(w, REVIEW_APPROVED_JOB);
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached = () => undefined as void;
    const atPut = new Promise<void>((resolve) => (reached = resolve));
    let first = true;
    faults.put = async (...args) => {
      if (first) {
        first = false;
        reached();
        await held;
      }
      return real.put(...args);
    };
    try {
      const a = await claim(w, RENDER_JOB);
      // The other language's job out of the way, so the next claim is this one's.
      await completeParkedJob(app, await claim(w, RENDER_JOB));
      const running = outcome((kinds[RENDER_JOB] as JobKind).run(a, new AbortController().signal));
      await atPut;
      // Its holder stalled past its lease: another worker takes the job.
      await expireLease(owner, a.id);
      const b = await claim(w, RENDER_JOB);
      expect(b.id).toBe(a.id);
      release();
      expect(await running).toBe('claim_lost');
      expect(await reportRow(w, a.subjectId as string)).toMatchObject({ state: 'pending', file_sha256: null });
      expect(await events(w.org)).toEqual([]);
      expect(await outcome((kinds[RENDER_JOB] as JobKind).run(b, new AbortController().signal))).toBe('done');
      await completeParkedJob(app, b);
      expect(await reportRow(w, a.subjectId as string)).toMatchObject({ state: 'ready' });
      expect((await events(w.org)).map((e) => [e.action, e.object_id])).toEqual([['exports.report.generated', a.subjectId]]);
    } finally {
      release();
      delete faults.put;
    }
  });

  it('a stored copy read back altered is never published: the report stays pending until a good copy verifies', async () => {
    const w = await world();
    await runOnce(w, REVIEW_APPROVED_JOB);
    const altered = new Set<string>();
    faults.get = async (bucket, key, options) => {
      const object = await real.get(bucket, key, options);
      if (!object || altered.has(key)) return object;
      altered.add(key);
      const bytes = Buffer.from(await new Response(object.body).arrayBuffer());
      bytes[bytes.length - 10] = (bytes[bytes.length - 10] as number) ^ 0xff;
      return { body: new Response(bytes).body as ReadableStream<Uint8Array>, size: bytes.length };
    };
    try {
      const a = await claim(w, RENDER_JOB);
      expect(await outcome((kinds[RENDER_JOB] as JobKind).run(a, new AbortController().signal))).toBe('storage_unavailable');
      expect(await reportRow(w, a.subjectId as string)).toMatchObject({ state: 'pending', file_sha256: null });
      expect(await events(w.org)).toEqual([]);
      // Its claim ends without a recorded result (as a worker that died): the worker takes it again
      // (its second attempt) and the other language.
      await expireLease(owner, a.id);
      const rows = await settle(w, (r) => r.every((x) => x.state === 'ready'));
      const report = rows.find((r) => r.id === a.subjectId) as ReportView;
      const stored = await real.get(EXPORTS_BUCKET, `${w.org}/${report.id}/${report.fileSha256}.pdf`);
      expect(sha256(Buffer.from(await new Response(stored?.body).arrayBuffer()))).toBe(report.fileSha256);
      expect(await jobsOf(owner, RENDER_JOB, report.id)).toMatchObject([{ state: 'succeeded', attempts: 2 }]);
    } finally {
      delete faults.get;
    }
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

    const [first] = await jobsOf(owner, RENDER_JOB, es.id);
    expect(await reports.retry(w.org, es.id, w.reviewer, w.ctx)).toBe('done');
    expect(await reports.retry(w.org, es.id, w.reviewer, w.ctx)).toBe('not_retryable');
    // The first job's failure handed over again, late: the report is the new job's now, and nothing changes.
    await (kinds[RENDER_JOB] as JobKind).onFailure({ id: first?.id as string, kind: RENDER_JOB, organizationId: w.org, subjectId: es.id, state: 'dead', code: 'storage_unavailable' });
    expect(await reportRow(w, es.id)).toMatchObject({ state: 'pending', error_code: null, retries: 1, job_id: (await jobsOf(owner, RENDER_JOB, es.id))[1]?.id });
    expect(await reports.retry(w.org, rows[1]?.id as string, w.approver, w.ctx)).toBe('done');
    expect(await queuedJobs(RENDER_JOB, es.id)).toEqual([`${RENDER_JOB}:${es.id}`, `${RENDER_JOB}:${es.id}:1`]);
    const after = await settle(w, (r) => r.every((x) => x.state === 'ready'));
    for (const r of after) expect(r).toMatchObject({ state: 'ready', errorCode: null, retries: 1 });
    expect(await reports.retry(w.org, es.id, w.reviewer, w.ctx)).toBe('not_retryable');
    const trail = await events(w.org);
    expect(trail.filter((e) => e.action === 'exports.report.retried').map((e) => [e.object_id, e.actor_user_id, e.actor_role, e.ip, e.old_values, e.new_values])).toEqual([
      [es.id, w.reviewer.userId, 'qa_reviewer', w.ctx.ip, { state: 'failed', code: 'storage_unavailable', template_version: 'report-1.0.0' }, { state: 'pending', retries: 1, template_version: 'report-1.0.0' }],
      [rows[1]?.id, w.approver.userId, 'qa_approver', w.ctx.ip, { state: 'failed', code: 'storage_unavailable', template_version: 'report-1.0.0' }, { state: 'pending', retries: 1, template_version: 'report-1.0.0' }],
    ]);
    expect(trail.filter((e) => e.action === 'exports.report.failed')).toHaveLength(2);
  });

  it('«Retry» renders a report failed under an older template with the current one, which the row then names', async () => {
    const w = await world();
    faults.put = () => Promise.reject(new StorageError(503));
    let rows: ReportView[];
    try {
      rows = await settle(w);
    } finally {
      delete faults.put;
    }
    const es = rows[0] as ReportView;
    // As if it had failed before the server was upgraded: only the tables' owner, past the trigger, can write that.
    const client = await owner.connect();
    try {
      await client.query('begin');
      await client.query('alter table exports.reports disable trigger reports_guard');
      await client.query("update exports.reports set template_version = 'report-0.9.0' where id = $1", [es.id]);
      await client.query('alter table exports.reports enable trigger reports_guard');
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
    expect(await reports.retry(w.org, es.id, w.reviewer, w.ctx)).toBe('done');
    const after = await settle(w, (r) => r[0]?.state === 'ready');
    expect(after[0]).toMatchObject({ state: 'ready', templateVersion: 'report-1.0.0', retries: 1 });
    expect((await events(w.org, 'exports.report.retried'))[0]?.old_values).toMatchObject({ template_version: 'report-0.9.0' });
    // Only that move changes the template.
    await expect(owner.query("update exports.reports set template_version = 'report-0.9.0' where id = $1", [rows[1]?.id])).rejects.toThrow(/does not move|only a retry/);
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
    // Recorded before the download was cut.
    expect((await events(w.org, 'exports.report.integrity_mismatch')).map((e) => e.object_id)).toEqual([es?.id]);
    // Another size: refused before anything is sent.
    await real.put(EXPORTS_BUCKET, key(en), Buffer.from('not the report'));
    expect(await reports.openReport(w.org, en?.id as string, w.reviewer, w.ctx)).toBe('integrity_mismatch');
    expect((await events(w.org, 'exports.report.integrity_mismatch')).map((e) => [e.object_id, e.actor_user_id, e.new_values])).toEqual([
      [es?.id, w.reviewer.userId, { file_sha256: es?.fileSha256 }],
      [en?.id, w.reviewer.userId, { file_sha256: en?.fileSha256 }],
    ]);
  });

  it('a stored copy that is missing is said and audited as such, never as altered, and nothing counts as downloaded', async () => {
    const w = await world();
    const [es] = await settle(w);
    await real.delete(EXPORTS_BUCKET, `${w.org}/${es?.id}/${es?.fileSha256}.pdf`);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const answer = await reports.openReport(w.org, es?.id as string, w.auditor, w.ctx);
    const lines = logged.mock.calls.map((c) => String(c[0]));
    logged.mockRestore();
    expect(answer).toBe('object_missing');
    expect(lines).toContain(`report object_missing organization=${w.org} report=${es?.id}`);
    expect((await events(w.org, 'exports.report.')).filter((e) => e.action !== 'exports.report.generated').map((e) => [e.action, e.object_id, e.actor_user_id, e.actor_role, e.new_values])).toEqual([
      ['exports.report.object_missing', es?.id, w.auditor.userId, 'auditor', { file_sha256: es?.fileSha256 }],
    ]);
    // The row stays as it was: what it says of the file is still so once the copy is restored.
    expect((await list(w)).find((r) => r.id === es?.id)).toMatchObject({ state: 'ready', errorCode: null, fileSha256: es?.fileSha256 });
  });

  it('a mismatch whose audit fails is still cut, and the failure is logged by ids and code', async () => {
    const w = await world();
    const [es] = await settle(w);
    const key = `${w.org}/${es?.id}/${es?.fileSha256}.pdf`;
    const original = Buffer.from(await new Response((await real.get(EXPORTS_BUCKET, key))?.body).arrayBuffer());
    original[original.length - 10] = (original[original.length - 10] as number) ^ 0xff;
    await real.put(EXPORTS_BUCKET, key, original);
    const opened = await flaky.openReport(w.org, es?.id as string, w.reviewer, w.ctx);
    if (typeof opened === 'string') throw new Error(opened);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    outage.down = true;
    try {
      expect(await drain(opened.body)).toBe('integrity_mismatch');
    } finally {
      outage.down = false;
    }
    const lines = logged.mock.calls.map((c) => String(c[0]));
    logged.mockRestore();
    expect(lines).toContain(`report integrity_mismatch audit failed organization=${w.org} report=${es?.id} code=ECONNREFUSED`);
    for (const line of lines) expect(line).not.toMatch(/connection refused/);
    expect(await events(w.org, 'exports.report.integrity_mismatch')).toEqual([]);
  });

  it('after the case is reopened the report is historical and can still be downloaded', async () => {
    const w = await world();
    const [es] = await settle(w);
    expect(await cases.reopen(w.reviewer, w.org, w.caseId, await transition(cases, w.org, w.caseId, 'Nueva información del proveedor'), w.ctx)).toBe('done');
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
    // mezq_app inserts only what a new report is of, never its closing, and holds no delete at all.
    await expect(
      withTenant(db, w.org, null, (trx) =>
        trx
          .insertInto('reports')
          .values({ id: randomUUID(), organization_id: w.org, review_id: w.reviewId, signature_id: randomUUID(), case_id: w.caseId, revision_id: es?.revisionId as string, locale: 'es', template_version: 'report-1.0.0', job_id: randomUUID(), state: 'failed', error_code: 'render_failed' })
          .execute(),
      ),
    ).rejects.toThrow(/permission denied/);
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