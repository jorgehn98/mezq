import { createHash, randomUUID } from 'node:crypto';
import {
  formatOf,
  IN_PROGRESS_STATES,
  MAX_UPLOAD_BYTES,
  type DocumentDetail,
  type DocumentFormat,
  type DocumentSummary,
  type VersionState,
  type VersionView,
} from '@mezq/contracts/documents';
import type { Page } from '@mezq/contracts/orgs';
import { sql, type Kysely, type Selectable, type Transaction, type UpdateObject } from 'kysely';
import type pg from 'pg';
import type { DB as DocumentsDB, Versions } from '../../kernel/db/types/documents.ts';
import { schemaDb } from '../../kernel/db.ts';
import { IsolateError, runIsolated } from '../../kernel/isolate.ts';
import { enqueue } from '../../kernel/jobs/queue.ts';
import { JobError, type JobKind } from '../../kernel/jobs/worker.ts';
import { scan, ScanError, type ClamdConfig } from '../../kernel/scan.ts';
import type { ObjectStore } from '../../kernel/storage.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { record, type AuditActor } from '../audit/index.ts';
import { userProfiles, type RequestContext } from '../identity/index.ts';
import { actions } from './actions.ts';
import { intakeStream, verifiedStream } from './intake.ts';

/** Uploads wait here until scanned clean (DOC-D4); nothing ever reads or downloads from it. */
export const QUARANTINE_BUCKET = 'quarantine';
/** Clean versions, the only bucket reads come from. */
export const DOCUMENTS_BUCKET = 'documents';

/** Hash, antimalware, structural check and promotion of one version. */
export const SCAN_JOB = 'documents.scan';
/** Fails an upload whose bytes never arrived. */
export const UPLOAD_EXPIRY_JOB = 'documents.upload_expiry';
/** Text extraction of a clean version: enqueued here, run by the knowledge pipeline (T13). */
export const EXTRACT_JOB = 'documents.extract';

/** How long an intent waits for its bytes (DOC-D2). */
export const UPLOAD_TTL_MS = 60 * 60_000;
/** Versions an organization may have in the pipeline at once (DOC-D5). */
export const MAX_IN_PROGRESS = 20;

/** The structural check's isolate: room for a 50 MiB upload and its inflation, bounded in time. */
const INSPECT_LIMITS = { memoryMb: 256, timeoutMs: 120_000, maxInputBytes: MAX_UPLOAD_BYTES + 1024, maxOutputBytes: 1024 };
const INSPECT_TASK = new URL('./inspect-task.ts', import.meta.url);
/** Refusal codes the structural check may throw; any other isolate failure is the job's, retried. */
const REFUSAL = /^(?:pdf|docx|zip|text)_[a-z0-9_]+$/;

const MAX_PAGE = 200;

export interface DocumentsOptions {
  /** The mezq_app pool. */
  pool: pg.Pool;
  store: ObjectStore;
  clamd: ClamdConfig;
  /** For tests: a shorter wait for the bytes, a smaller pipeline, fewer scan attempts. */
  uploadTtlMs?: number;
  maxInProgress?: number;
  scanAttempts?: number;
}

/** A member acting on the library, as the audit trail records them. */
export type Actor = AuditActor & { userId: string };

type Trx = Transaction<DocumentsDB>;
type VersionRow = Selectable<Versions>;

const SYSTEM: AuditActor = { userId: null, name: null, email: null, role: 'system' };
const objectKey = (organizationId: string, versionId: string) => `${organizationId}/${versionId}`;
const iso = (d: Date | null) => (d === null ? null : d.toISOString());

/** The job that redoes a failed stage, by stage; later stages add theirs with their pipeline (T13). */
const RETRY: Partial<Record<string, { state: VersionState; kind: string }>> = { scan: { state: 'scanning', kind: SCAN_JOB } };

function versionView(v: VersionRow, names: ReadonlyMap<string, string>): VersionView {
  const state = v.state as VersionState;
  return {
    id: v.id,
    number: v.number,
    fileName: v.file_name,
    format: v.format as DocumentFormat,
    sizeBytes: Number(v.size_bytes),
    sha256: v.sha256,
    state,
    rejection: v.rejection_code === null ? null : { code: v.rejection_code, detail: v.rejection_detail },
    failure: v.failure_code === null || v.failed_stage === null ? null : { stage: v.failed_stage, code: v.failure_code },
    uploadedBy: { userId: v.uploaded_by, displayName: names.get(v.uploaded_by) ?? null },
    createdAt: v.created_at.toISOString(),
    uploadedAt: iso(v.uploaded_at),
    downloadable: v.promoted_at !== null,
    retryable: state === 'failed' && v.failed_stage !== null && RETRY[v.failed_stage] !== undefined,
  };
}

/** `<epoch ms>.<id>` of the library's order (created_at desc, id desc). */
const cursorOf = (row: { created_at: Date; id: string }) => `${row.created_at.getTime()}.${row.id}`;

export type Documents = ReturnType<typeof createDocuments>;

/*
 * Every command runs as mezq_app inside withTenant(organization, actor); the jobs, as the system
 * (no user). A document or version of another organization is invisible under row level security,
 * so it reads as missing (DOC-D6). Storage keys are `<orgId>/<versionId>`; file names live only in
 * the database and in the audit trail, never in logs or keys.
 */
export function createDocuments(options: DocumentsOptions) {
  const db: Kysely<DocumentsDB> = schemaDb<DocumentsDB>(options.pool, 'documents');
  const { store, clamd } = options;
  const ttlMs = options.uploadTtlMs ?? UPLOAD_TTL_MS;
  const maxInProgress = options.maxInProgress ?? MAX_IN_PROGRESS;
  const scanAttempts = options.scanAttempts;

  const audit = (trx: Trx, organizationId: string, ctx: RequestContext | null, actor: AuditActor, action: (typeof actions)[keyof typeof actions], versionId: string, values: { old?: Record<string, string | number | null>; new?: Record<string, string | number | null> }) =>
    record(trx, {
      organizationId,
      actor,
      action,
      object: { type: 'document_version', id: versionId },
      oldValues: values.old ?? null,
      newValues: values.new ?? null,
      ip: ctx?.ip ?? null,
      requestId: ctx?.requestId ?? null,
    });

  /** Uploader names of `rows`, through identity's channel (only these ids are looked up). */
  async function namesOf(trx: Trx, rows: readonly VersionRow[]): Promise<Map<string, string>> {
    const profiles = await userProfiles(trx, [...new Set(rows.map((r) => r.uploaded_by))]);
    return new Map([...profiles].map(([id, p]) => [id, p.displayName]));
  }

  /**
   * Moves a version out of `from` to `to` with the given columns, only if it is still in `from`:
   * whoever finds it moved already (a retried job, a concurrent finisher) changes nothing.
   */
  const transition = (trx: Trx, versionId: string, from: VersionState, set: UpdateObject<DocumentsDB, 'versions'>) =>
    trx
      .updateTable('versions')
      .set({ ...set, updated_at: sql<Date>`now()` })
      .where('id', '=', versionId)
      .where('state', '=', from)
      .returningAll()
      .executeTakeFirst();

  /** The version's failure on its stage, recorded once (a repeated delivery finds it moved). */
  async function failVersion(organizationId: string, versionId: string, from: VersionState, stage: string, code: string): Promise<boolean> {
    return withTenant(db, organizationId, null, async (trx) => {
      const failed = await transition(trx, versionId, from, { state: 'failed', failure_code: code, failed_stage: stage });
      if (failed) await audit(trx, organizationId, null, SYSTEM, actions.versionFailed, versionId, { old: { state: from }, new: { state: 'failed', stage, code } });
      return failed !== undefined;
    });
  }

  /** The scan's outcome: clean (promoted, extraction queued) or rejected with its code. */
  async function settleScan(organizationId: string, versionId: string, outcome: { clean: true } | { clean: false; code: string; detail?: string }): Promise<void> {
    await withTenant(db, organizationId, null, async (trx) => {
      if (outcome.clean) {
        const clean = await transition(trx, versionId, 'scanning', { state: 'clean', promoted_at: sql<Date>`now()` });
        if (!clean) return;
        await enqueue(trx, { kind: EXTRACT_JOB, idempotencyKey: `${EXTRACT_JOB}:${versionId}:${clean.retries}`, organizationId, subjectId: versionId });
        await audit(trx, organizationId, null, SYSTEM, actions.versionScanned, versionId, { old: { state: 'scanning' }, new: { state: 'clean', sha256: clean.sha256 } });
      } else {
        const rejected = await transition(trx, versionId, 'scanning', { state: 'rejected', rejection_code: outcome.code, rejection_detail: outcome.detail ?? null });
        if (!rejected) return;
        await audit(trx, organizationId, null, SYSTEM, actions.versionScanned, versionId, {
          old: { state: 'scanning' },
          new: { state: 'rejected', code: outcome.code, detail: outcome.detail ?? null },
        });
      }
    });
    // After the commit: a retry of this job deletes it again, which is harmless.
    await store.delete(QUARANTINE_BUCKET, objectKey(organizationId, versionId));
  }

  /** Reads a quarantined upload whole (at most its declared size, which is at most 50 MiB). */
  async function quarantined(organizationId: string, version: VersionRow, signal: AbortSignal): Promise<Buffer | undefined> {
    const object = await store.get(QUARANTINE_BUCKET, objectKey(organizationId, version.id), { signal });
    if (!object) return undefined;
    const limit = Number(version.size_bytes);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = object.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        // More than was received: not the bytes the version recorded.
        if (size > limit) throw new JobError('integrity_mismatch', false);
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks);
  }

  /** The scan job: hash again, clamd, the structural check, then promotion (DOC-D4, DOC-D8). */
  async function runScan(organizationId: string, versionId: string, signal: AbortSignal): Promise<void> {
    const version = await withTenant(db, organizationId, null, (trx) => trx.selectFrom('versions').selectAll().where('id', '=', versionId).executeTakeFirst());
    if (!version) return;
    // Already settled by an earlier delivery: only the quarantine copy may be left to remove.
    if (version.state !== 'scanning') {
      if (version.state !== 'failed') await store.delete(QUARANTINE_BUCKET, objectKey(organizationId, versionId), { signal });
      return;
    }
    const bytes = await quarantined(organizationId, version, signal);
    if (!bytes) throw new JobError('object_missing', false);
    if (bytes.length !== Number(version.size_bytes) || createHash('sha256').update(bytes).digest('hex') !== version.sha256) {
      throw new JobError('integrity_mismatch', false);
    }

    let verdict;
    try {
      verdict = await scan(clamd, bytes);
    } catch (error) {
      if (error instanceof ScanError) throw new JobError(error.code, error.code === 'scan_unavailable' || error.code === 'scan_incomplete');
      throw error;
    }
    if (!verdict.clean) return settleScan(organizationId, versionId, { clean: false, code: 'malware', detail: verdict.signature });

    try {
      await runIsolated(INSPECT_TASK, { format: version.format, bytes }, INSPECT_LIMITS, signal);
    } catch (error) {
      if (!(error instanceof IsolateError)) throw error;
      if (REFUSAL.test(error.code)) return settleScan(organizationId, versionId, { clean: false, code: error.code });
      // A file that exhausts the check's memory or time is refused, never let through.
      if (error.code === 'isolate_out_of_memory' || error.code === 'isolate_timeout') return settleScan(organizationId, versionId, { clean: false, code: 'inspection_limits' });
      throw new JobError(error.code, true);
    }

    // The copy overwrites the same key on a retry; the state changes only once.
    await store.copy({ bucket: QUARANTINE_BUCKET, key: objectKey(organizationId, versionId) }, { bucket: DOCUMENTS_BUCKET, key: objectKey(organizationId, versionId) }, { signal });
    await settleScan(organizationId, versionId, { clean: true });
  }

  const scanKind: JobKind = {
    async run(job, signal) {
      if (job.organizationId && job.subjectId) await runScan(job.organizationId, job.subjectId, signal);
    },
    // Attempts spent, a definitive failure or a last lease that expired: the version shows it,
    // keeping its quarantined bytes for «Retry».
    async onFailure(job) {
      if (job.organizationId && job.subjectId) await failVersion(job.organizationId, job.subjectId, 'scanning', 'scan', job.code);
    },
  };

  /** Fails an upload whose bytes did not arrive in time, and drops whatever part of them storage kept. */
  async function expireUpload(organizationId: string, versionId: string): Promise<void> {
    const expired = await withTenant(db, organizationId, null, async (trx) => {
      const row = await trx.selectFrom('versions').select(['state', 'upload_expires_at']).where('id', '=', versionId).executeTakeFirst();
      if (row?.state !== 'uploading') return false;
      // The job is due at the expiry; a clock that runs behind the database's tries again shortly.
      if (row.upload_expires_at.getTime() > Date.now()) throw new JobError('not_expired', true);
      const failed = await transition(trx, versionId, 'uploading', { state: 'failed', failure_code: 'upload_expired', failed_stage: 'upload' });
      if (failed) await audit(trx, organizationId, null, SYSTEM, actions.versionFailed, versionId, { old: { state: 'uploading' }, new: { state: 'failed', stage: 'upload', code: 'upload_expired' } });
      return failed !== undefined;
    });
    if (expired) await store.delete(QUARANTINE_BUCKET, objectKey(organizationId, versionId));
  }

  const expiryKind: JobKind = {
    async run(job) {
      if (job.organizationId && job.subjectId) await expireUpload(job.organizationId, job.subjectId);
    },
    async onFailure(job) {
      if (job.organizationId && job.subjectId) await failVersion(job.organizationId, job.subjectId, 'uploading', 'upload', 'upload_expired');
    },
  };

  return {
    // ----- Commands -----

    /**
     * Step one of an upload (DOC-D2): records the coming version (a new document, or the next version
     * of `documentId`) in `uploading` and schedules its expiry. Refused when the organization already
     * has MAX_IN_PROGRESS versions in the pipeline (DOC-D5); the check and the insert are serialized
     * per organization, so concurrent intents never pass the limit together.
     */
    async createUpload(
      actor: Actor,
      organizationId: string,
      input: { fileName: string; size: number; documentId?: string },
    ): Promise<{ documentId: string; versionId: string; expiresAt: Date } | 'not_found' | 'unsupported_format' | 'file_too_large' | 'uploads_busy'> {
      const format = formatOf(input.fileName);
      if (!format) return 'unsupported_format';
      if (!Number.isSafeInteger(input.size) || input.size < 1 || input.size > MAX_UPLOAD_BYTES) return 'file_too_large';
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        await sql`select pg_advisory_xact_lock(hashtextextended(${`documents.intake:${organizationId}`}, 0))`.execute(trx);
        const { busy } = await trx
          .selectFrom('versions')
          .select((eb) => eb.fn.countAll<string>().as('busy'))
          .where('organization_id', '=', organizationId)
          .where('state', 'in', [...IN_PROGRESS_STATES])
          // An intent past its expiry no longer holds a place, even before its job fails it.
          .where((w) => w.or([w('state', '<>', 'uploading'), w('upload_expires_at', '>', sql<Date>`now()`)]))
          .executeTakeFirstOrThrow();
        if (Number(busy) >= maxInProgress) return 'uploads_busy';

        let documentId = input.documentId;
        let number = 1;
        if (documentId) {
          // The document row orders its versions: concurrent new versions number one after another.
          const doc = await trx.selectFrom('documents').select('id').where('id', '=', documentId).forUpdate().executeTakeFirst();
          if (!doc) return 'not_found';
          const last = await trx.selectFrom('versions').select((eb) => eb.fn.max('number').as('n')).where('document_id', '=', documentId).executeTakeFirstOrThrow();
          number = (last.n ?? 0) + 1;
          await trx.updateTable('documents').set({ updated_at: sql<Date>`now()` }).where('id', '=', documentId).execute();
        } else {
          documentId = randomUUID();
          await trx.insertInto('documents').values({ id: documentId, organization_id: organizationId, name: input.fileName, created_by: actor.userId }).execute();
        }
        const versionId = randomUUID();
        const created = await trx
          .insertInto('versions')
          .values({
            id: versionId,
            organization_id: organizationId,
            document_id: documentId,
            number,
            file_name: input.fileName,
            format,
            size_bytes: input.size,
            uploaded_by: actor.userId,
            upload_expires_at: sql<Date>`now() + ${ttlMs}::int * interval '1 millisecond'`,
          })
          .returning('upload_expires_at')
          .executeTakeFirstOrThrow();
        await enqueue(trx, { kind: UPLOAD_EXPIRY_JOB, idempotencyKey: `${UPLOAD_EXPIRY_JOB}:${versionId}`, organizationId, subjectId: versionId, runAfter: created.upload_expires_at });
        return { documentId, versionId, expiresAt: created.upload_expires_at };
      });
    },

    /**
     * Step two (DOC-D2): streams the bytes of the actor's own intent into quarantine while counting,
     * hashing and sniffing them, then moves the version to `scanning` and queues the scan, in one
     * transaction with its audit event. Nothing reads the bytes until the scan promotes them.
     */
    async receiveUpload(
      actor: Actor,
      organizationId: string,
      versionId: string,
      body: ReadableStream<Uint8Array> | null,
      ctx: RequestContext,
    ): Promise<'done' | 'not_found' | 'conflict' | 'upload_expired' | 'size_mismatch' | 'unsupported_format'> {
      const version = await withTenant(db, organizationId, actor.userId, (trx) =>
        trx.selectFrom('versions').selectAll().where('id', '=', versionId).where('uploaded_by', '=', actor.userId).executeTakeFirst(),
      );
      if (!version) return 'not_found';
      const expired = version.state === 'uploading' ? version.upload_expires_at.getTime() <= Date.now() : version.failed_stage === 'upload';
      if (expired) return 'upload_expired';
      // The bytes already arrived: a version is received once.
      if (version.state !== 'uploading') return 'conflict';
      if (!body) return 'size_mismatch';
      const intake = intakeStream(Number(version.size_bytes), version.format as DocumentFormat);
      try {
        await store.put(QUARANTINE_BUCKET, objectKey(organizationId, versionId), body.pipeThrough(intake.stream), { size: Number(version.size_bytes) });
      } catch (error) {
        const refused = intake.refusal();
        if (refused) return refused.code;
        throw error;
      }
      const sha256 = intake.digest();
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        // Only one arrival counts, and only within the intent's time.
        const arrived = await trx
          .updateTable('versions')
          .set({ state: 'scanning', sha256, uploaded_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
          .where('id', '=', versionId)
          .where('state', '=', 'uploading')
          .where('upload_expires_at', '>', sql<Date>`now()`)
          .returningAll()
          .executeTakeFirst();
        if (!arrived) return 'upload_expired';
        await trx.updateTable('documents').set({ updated_at: sql<Date>`now()` }).where('id', '=', arrived.document_id).execute();
        await enqueue(trx, { kind: SCAN_JOB, idempotencyKey: `${SCAN_JOB}:${versionId}:0`, organizationId, subjectId: versionId, maxAttempts: scanAttempts });
        await audit(trx, organizationId, ctx, actor, actions.versionUploaded, versionId, {
          new: { document_id: arrived.document_id, number: arrived.number, file_name: arrived.file_name, size_bytes: Number(arrived.size_bytes), sha256 },
        });
        return 'done';
      });
    },

    /** «Retry» (DOC-D3): queues the failed stage again for a version whose stage can be redone, audited. */
    async retryVersion(actor: Actor, organizationId: string, documentId: string, versionId: string, ctx: RequestContext): Promise<'done' | 'not_found' | 'not_retryable'> {
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const version = await trx.selectFrom('versions').selectAll().where('id', '=', versionId).where('document_id', '=', documentId).forUpdate().executeTakeFirst();
        if (!version) return 'not_found';
        const redo = version.state === 'failed' && version.failed_stage !== null ? RETRY[version.failed_stage] : undefined;
        if (!redo) return 'not_retryable';
        const retries = version.retries + 1;
        await transition(trx, versionId, 'failed', { state: redo.state, failure_code: null, failed_stage: null, retries });
        await enqueue(trx, { kind: redo.kind, idempotencyKey: `${redo.kind}:${versionId}:${retries}`, organizationId, subjectId: versionId, maxAttempts: redo.kind === SCAN_JOB ? scanAttempts : undefined });
        await audit(trx, organizationId, ctx, actor, actions.versionRetried, versionId, {
          old: { state: 'failed', stage: version.failed_stage, code: version.failure_code },
          new: { state: redo.state, retries },
        });
        return 'done';
      });
    },

    // ----- Reads -----

    /**
     * A version's bytes for a download or a parser (DOC-D4): only from the documents bucket, only once
     * promoted, and verified against its hash and size as they stream (DOC-D1).
     */
    async openVersion(
      organizationId: string,
      userId: string | null,
      documentId: string,
      versionId: string,
    ): Promise<{ fileName: string; format: DocumentFormat; size: number; body: ReadableStream<Uint8Array> } | 'not_found' | 'not_available'> {
      const version = await withTenant(db, organizationId, userId, (trx) =>
        trx.selectFrom('versions').selectAll().where('id', '=', versionId).where('document_id', '=', documentId).executeTakeFirst(),
      );
      if (!version) return 'not_found';
      // Promoted means clean: a later stage may fail (extraction) without changing that.
      if (version.promoted_at === null || version.sha256 === null) return 'not_available';
      const object = await store.get(DOCUMENTS_BUCKET, objectKey(organizationId, versionId));
      if (!object) throw Object.assign(new Error('a promoted version is missing from storage'), { code: 'integrity_mismatch' });
      const size = Number(version.size_bytes);
      return { fileName: version.file_name, format: version.format as DocumentFormat, size, body: verifiedStream(object.body, version.sha256, size) };
    },

    /**
     * The library: documents newest first with their latest version, filtered by text in the name,
     * with a total and a cursor over (created_at, id) (DOC-D6).
     */
    async listDocuments(organizationId: string, userId: string, filters: { q?: string }, page: { cursor?: string; limit?: number } = {}): Promise<Page<DocumentSummary> | 'invalid'> {
      const limit = page.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) return 'invalid';
      const after = page.cursor === undefined ? undefined : /^(\d{1,15})\.([0-9a-f-]{36})$/.exec(page.cursor);
      if (page.cursor !== undefined && !after) return 'invalid';
      return withTenant(db, organizationId, userId, async (trx) => {
        let matching = trx.selectFrom('documents');
        if (filters.q) matching = matching.where(sql<string>`lower(name)`, 'like', `%${filters.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
        const { total } = await matching.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
        let rows = matching.select(['id', 'name', 'created_at', 'updated_at']);
        if (after) {
          const at = new Date(Number(after[1]));
          rows = rows.where((w) => w.or([w('created_at', '<', at), w.and([w('created_at', '=', at), w('id', '<', after[2] as string)])]));
        }
        const docs = await rows.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute();
        const shown = docs.slice(0, limit);
        const versions = shown.length === 0 ? [] : await trx.selectFrom('versions').selectAll().where('document_id', 'in', shown.map((d) => d.id)).orderBy('number', 'desc').execute();
        const names = await namesOf(trx, versions);
        const items: DocumentSummary[] = shown.flatMap((d) => {
          const own = versions.filter((v) => v.document_id === d.id);
          const latest = own[0];
          return latest ? [{ id: d.id, name: d.name, createdAt: d.created_at.toISOString(), updatedAt: d.updated_at.toISOString(), versions: own.length, latest: versionView(latest, names) }] : [];
        });
        return { items, total: Number(total), nextCursor: docs.length > limit && shown.length > 0 ? cursorOf(shown.at(-1) as { created_at: Date; id: string }) : null };
      });
    },

    /** One document with every version, newest first; undefined when it is not this organization's. */
    async documentDetail(organizationId: string, userId: string, documentId: string): Promise<DocumentDetail | undefined> {
      return withTenant(db, organizationId, userId, async (trx) => {
        const doc = await trx.selectFrom('documents').select(['id', 'name', 'created_at', 'updated_at']).where('id', '=', documentId).executeTakeFirst();
        if (!doc) return undefined;
        const versions = await trx.selectFrom('versions').selectAll().where('document_id', '=', documentId).orderBy('number', 'desc').execute();
        const names = await namesOf(trx, versions);
        return { id: doc.id, name: doc.name, createdAt: doc.created_at.toISOString(), updatedAt: doc.updated_at.toISOString(), versions: versions.map((v) => versionView(v, names)) };
      });
    },

    // ----- Jobs -----

    /** The job kinds of this core, each with its failure handler, so no version is left hanging (DOC-D3). */
    jobKinds(): Record<string, JobKind> {
      return { [SCAN_JOB]: scanKind, [UPLOAD_EXPIRY_JOB]: expiryKind };
    },
  };
}