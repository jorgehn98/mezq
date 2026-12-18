import { createHash, randomUUID } from 'node:crypto';
import { LOCALES, type Locale } from '@mezq/contracts';
import { REPORT_ERROR_CODES, type ReportErrorCode, type ReportModelV1 } from '@mezq/contracts/exports';
import { sql, type Selectable } from 'kysely';
import type { Models, Reports } from '../../kernel/db/types/exports.ts';
import { canonicalJson, sha256Hex } from '../../kernel/hash.ts';
import { IsolateError, runIsolated } from '../../kernel/isolate.ts';
import { enqueue, holdsClaim, type ClaimedJob, type FailedJob } from '../../kernel/jobs/queue.ts';
import { JobError, type JobKind } from '../../kernel/jobs/worker.ts';
import type { ObjectStore } from '../../kernel/storage.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { verifiedStream } from '../../kernel/verified-stream.ts';
import { record } from '../audit/index.ts';
import { CaseIntegrityError } from '../cases/index.ts';
import { REVIEW_APPROVED_JOB, ReviewIntegrityError, reviewForReport, type ReviewReport } from '../reviews/index.ts';
import { actions, EXPORTS_BUCKET, RENDER_JOB, SYSTEM, type ExportsDb, type Trx } from './actions.ts';
import { readReportInput } from './input.ts';
import { buildReportModel, ReportModelError } from './model.ts';
import { REPORT_TEMPLATE_VERSION } from './report/render.ts';

// The jobs of the exports core (EXP-D5): its handler of the approval notice of reviews, which creates
// the pending ES and EN reports and queues their renders, and the render of one report. The model is
// built once per approval, by the first render, and stored; every render of either language draws it
// (EXP-D4). Only the claim that owns a job writes (holdsClaim, first in each of its transactions).

type ReportRow = Selectable<Reports>;

const TASK = new URL('./render-task.ts', import.meta.url);
/** The bucket's limit: a larger PDF would be refused by Storage on every attempt. */
const MAX_REPORT_BYTES = 25 * 1024 * 1024;
/** EXP-D1: 512 MB of heap and 60 s for one render. The worst case measured takes about 0.15 s and 1.4 MB. */
const RENDER_LIMITS = { memoryMb: 512, timeoutMs: 60_000, maxInputBytes: 32 * 1024 * 1024, maxOutputBytes: MAX_REPORT_BYTES + 1024 * 1024 };
/** What a row may show of a failure: its own codes, `unexpected` for any other (EXP-D5). */
const ROW_CODES = new Set<string>(REPORT_ERROR_CODES.filter((c) => c !== 'integrity_mismatch'));

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** `<orgId>/<reportId>/<file_sha256>.pdf`: the same model gives the same bytes and the same key, so an abandoned handler writes the same object (deploy.md). */
const objectKey = (organizationId: string, reportId: string, fileSha256: string) => `${organizationId}/${reportId}/${fileSha256}.pdf`;

/** Only the claim that owns the job writes: a lost claim fails retryably, and the owner's outcome counts. */
async function owns(trx: Trx, job: ClaimedJob): Promise<void> {
  if (!(await holdsClaim(trx, job))) throw new JobError('claim_lost', true);
}

/** A record, signature, revision or model that does not verify: never a report (EXP-D5). */
const isIntegrityError = (error: unknown) => error instanceof ReviewIntegrityError || error instanceof ReportModelError || error instanceof CaseIntegrityError;

/** The stored model of an approval, checked against its hash and against the approval reviews verified now. */
function storedModel(stored: Selectable<Models>, review: ReviewReport): ReportModelV1 {
  if (sha256Hex(stored.model) !== stored.content_sha256) throw new ReportModelError(`the model of signature ${stored.signature_id} does not match its hash`);
  const model = JSON.parse(stored.model) as ReportModelV1;
  const { review: signed, approval } = review.signatures;
  if (
    canonicalJson(model) !== stored.model ||
    model.review.id !== review.review.id ||
    model.review.recordSha256 !== review.recordSha256 ||
    model.signatures.approval.id !== approval.id ||
    model.signatures.approval.manifestSha256 !== approval.manifestSha256 ||
    model.signatures.review.manifestSha256 !== signed.manifestSha256
  ) {
    throw new ReportModelError(`the model of signature ${stored.signature_id} is not the approval's`);
  }
  return model;
}

export function reportJobKinds({ db, store, attempts }: { db: ExportsDb; store: ObjectStore; attempts: number }): Record<string, JobKind> {
  /**
   * The approval notice (`reviews.approved:<signatureId>`, subject the QA review, REV-D6): the pending
   * ES and EN reports of the approval signature, each with its render queued, in one transaction
   * under the claim. Delivered again, it adds what is missing and nothing else.
   */
  async function onApproved(job: ClaimedJob): Promise<void> {
    const { organizationId, subjectId: reviewId } = job;
    if (!organizationId || !reviewId) return;
    await withTenant(db, organizationId, null, async (trx) => {
      await owns(trx, job);
      let report: ReviewReport | undefined;
      try {
        report = await reviewForReport(trx, organizationId, reviewId);
      } catch (error) {
        if (error instanceof ReviewIntegrityError) throw new JobError('integrity_failed', false);
        throw error;
      }
      // Not an approved QA review of this organization: nothing to report.
      if (!report) return;
      const { review } = report;
      const signatureId = report.signatures.approval.id;
      const existing = await trx.selectFrom('reports').select('locale').where('signature_id', '=', signatureId).execute();
      for (const locale of LOCALES) {
        if (existing.some((r) => r.locale === locale)) continue;
        const id = randomUUID();
        const queued = await enqueue(trx, { kind: RENDER_JOB, idempotencyKey: `${RENDER_JOB}:${id}`, organizationId, subjectId: id, maxAttempts: attempts });
        await trx
          .insertInto('reports')
          .values({ id, organization_id: organizationId, review_id: review.id, signature_id: signatureId, case_id: review.caseId, revision_id: review.revisionId, locale, template_version: REPORT_TEMPLATE_VERSION, job_id: queued.id })
          .execute();
      }
    });
  }

  /**
   * The model the report is drawn from: the stored one of its approval or, for the first render of
   * the approval, read through the channels in one read-only snapshot and built (EXP-D4); stored with
   * its hash under the claim, and the one stored is the one used (a concurrent render of the other
   * language may have stored first). The approval is verified by reviews in every case.
   */
  async function modelOf(job: ClaimedJob, row: ReportRow): Promise<{ model: ReportModelV1; contentSha256: string }> {
    const organizationId = row.organization_id;
    const read = await withTenant(
      db,
      organizationId,
      null,
      async (trx) => {
        const review = await reviewForReport(trx, organizationId, row.review_id);
        if (!review || review.signatures.approval.id !== row.signature_id) throw new ReportModelError(`QA review ${row.review_id} has no approval ${row.signature_id}`);
        const stored = await trx.selectFrom('models').selectAll().where('signature_id', '=', row.signature_id).executeTakeFirst();
        return { review, stored, built: stored ? undefined : buildReportModel(await readReportInput(trx, organizationId, review)) };
      },
      { snapshot: true },
    );
    let stored = read.stored;
    if (!stored && read.built) {
      const model = canonicalJson(read.built);
      stored = await withTenant(db, organizationId, null, async (trx) => {
        await owns(trx, job);
        await trx
          .insertInto('models')
          .values({ signature_id: row.signature_id, organization_id: organizationId, review_id: row.review_id, content_sha256: sha256Hex(model), model })
          .onConflict((oc) => oc.column('signature_id').doNothing())
          .execute();
        return trx.selectFrom('models').selectAll().where('signature_id', '=', row.signature_id).executeTakeFirstOrThrow();
      });
    }
    if (!stored) throw new ReportModelError(`signature ${row.signature_id} has no model`);
    return { model: storedModel(stored, read.review), contentSha256: stored.content_sha256 };
  }

  /** The PDF in an isolate (EXP-D1): the same model and language give the same bytes, so a failure here fails again. */
  async function render(model: ReportModelV1, locale: Locale, contentSha256: string, signal: AbortSignal): Promise<{ bytes: Buffer; missingGlyphs: number }> {
    let rendered: { bytes: Uint8Array; contentSha256: string; missingGlyphs: number };
    try {
      rendered = await runIsolated(TASK, { model, locale }, RENDER_LIMITS, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof IsolateError && error.code === 'isolate_out_of_memory') throw new JobError('isolate_out_of_memory', false);
      throw new JobError('render_failed', false);
    }
    const bytes = Buffer.from(rendered.bytes.buffer, rendered.bytes.byteOffset, rendered.bytes.byteLength);
    if (rendered.contentSha256 !== contentSha256 || bytes.length === 0 || bytes.length > MAX_REPORT_BYTES) throw new JobError('render_failed', false);
    return { bytes, missingGlyphs: rendered.missingGlyphs };
  }

  /** Stores the PDF and reads it back whole against its hash: anything short of that is Storage's, and tried again. */
  async function storeVerified(key: string, bytes: Buffer, fileSha256: string, signal: AbortSignal): Promise<void> {
    try {
      await store.put(EXPORTS_BUCKET, key, bytes, { size: bytes.length, signal });
      const object = await store.get(EXPORTS_BUCKET, key, { signal });
      if (!object) throw new JobError('storage_unavailable', true);
      await new Response(verifiedStream(object.body, fileSha256, bytes.length)).arrayBuffer();
    } catch (error) {
      if (signal.aborted || error instanceof JobError) throw error;
      // Storage refused, the connection dropped, or the copy read back is not the bytes put: put again.
      throw new JobError('storage_unavailable', true);
    }
  }

  /** The render job (EXP-D5): claim, model, isolate, Storage, read back, and the report ready with its event. */
  async function runRender(job: ClaimedJob, signal: AbortSignal): Promise<void> {
    const { organizationId, subjectId: reportId } = job;
    if (!organizationId || !reportId) return;
    const row = await withTenant(db, organizationId, null, async (trx) => {
      await owns(trx, job);
      return trx.selectFrom('reports').selectAll().where('id', '=', reportId).executeTakeFirst();
    });
    // Settled already, or another job owns it now (a «Retry» after this one failed).
    if (!row || row.state !== 'pending' || row.job_id !== job.id) return;
    // A row of another template would name a version its bytes are not: never drawn with this one.
    if (row.template_version !== REPORT_TEMPLATE_VERSION) throw new JobError('render_failed', false);

    let drawn: { model: ReportModelV1; contentSha256: string };
    try {
      drawn = await modelOf(job, row);
    } catch (error) {
      if (isIntegrityError(error)) {
        // Identifiers only (the message names ids, never content).
        console.error(`report integrity_failed organization=${organizationId} report=${reportId}`);
        throw new JobError('integrity_failed', false);
      }
      throw error;
    }
    const { bytes, missingGlyphs } = await render(drawn.model, row.locale as Locale, drawn.contentSha256, signal);
    const fileSha256 = sha256(bytes);
    const key = objectKey(organizationId, reportId, fileSha256);
    await storeVerified(key, bytes, fileSha256, signal);

    await withTenant(db, organizationId, null, async (trx) => {
      await owns(trx, job);
      const ready = await trx
        .updateTable('reports')
        .set({ state: 'ready', content_sha256: drawn.contentSha256, file_sha256: fileSha256, size_bytes: bytes.length, object_key: key, missing_glyphs: missingGlyphs, ready_at: sql<Date>`date_trunc('milliseconds', clock_timestamp())` })
        .where('id', '=', reportId)
        .where('state', '=', 'pending')
        .where('job_id', '=', job.id)
        .returning('id')
        .executeTakeFirst();
      if (!ready) return;
      await record(trx, {
        organizationId,
        actor: SYSTEM,
        action: actions.generated,
        object: { type: 'report', id: reportId },
        oldValues: { state: 'pending' },
        newValues: {
          state: 'ready',
          review_id: row.review_id,
          signature_id: row.signature_id,
          case_id: row.case_id,
          revision_id: row.revision_id,
          locale: row.locale,
          template_version: row.template_version,
          content_sha256: drawn.contentSha256,
          file_sha256: fileSha256,
          size_bytes: bytes.length,
          missing_glyphs: missingGlyphs,
        },
      });
    });
  }

  /**
   * A render that ended without a report (attempts spent, a definitive failure or a last lease that
   * expired): the report shows it, for the job that still owns it, and «Retry» renders it again. It
   * runs while the queue holds the job's row, so it never asks for the claim (queue.ts).
   */
  async function onRenderFailure(job: FailedJob): Promise<void> {
    const { organizationId, subjectId: reportId } = job;
    if (!organizationId || !reportId) return;
    const code = (ROW_CODES.has(job.code) ? job.code : 'unexpected') as ReportErrorCode;
    await withTenant(db, organizationId, null, async (trx) => {
      const failed = await trx.updateTable('reports').set({ state: 'failed', error_code: code }).where('id', '=', reportId).where('state', '=', 'pending').where('job_id', '=', job.id).returning('id').executeTakeFirst();
      if (!failed) return;
      await record(trx, { organizationId, actor: SYSTEM, action: actions.failed, object: { type: 'report', id: reportId }, oldValues: { state: 'pending' }, newValues: { state: 'failed', code } });
    });
  }

  return {
    [REVIEW_APPROVED_JOB]: {
      run: (job) => onApproved(job),
      // The notice itself failed for good: an approval whose record or signatures do not verify has no
      // report to show it on. Logged by id; the QA review's own reads refuse it as well (REV-D3).
      onFailure(job) {
        console.error(`report notice failed organization=${job.organizationId ?? 'none'} review=${job.subjectId ?? 'none'} code=${job.code}`);
        return Promise.resolve();
      },
    },
    [RENDER_JOB]: { run: runRender, onFailure: onRenderFailure },
  };
}