import { createHash, randomUUID } from 'node:crypto';
import {
  DOCUMENT_READERS,
  DOCUMENT_WRITERS,
  formatOf,
  IN_PROGRESS_STATES,
  MAX_UPLOAD_BYTES,
  type DocumentDetail,
  type DocumentFormat,
  type DocumentKind,
  type DocumentSummary,
  type VersionState,
  type VersionView,
} from '@mezq/contracts/documents';
import { ROLES, type Page, type Role } from '@mezq/contracts/orgs';
import { sql, type Kysely, type Selectable, type Transaction, type UpdateObject } from 'kysely';
import type pg from 'pg';
import type { DB as DocumentsDB, Versions } from '../../kernel/db/types/documents.ts';
import { schemaDb } from '../../kernel/db.ts';
import { structuralCheck } from '../../kernel/inspect.ts';
import { errorCode } from '../../kernel/error-code.ts';
import { IsolateError } from '../../kernel/isolate.ts';
import { enqueue, HOUR_OF_ATTEMPTS } from '../../kernel/jobs/queue.ts';
import { JobError, type JobKind } from '../../kernel/jobs/worker.ts';
import { scan, ScanError, type ClamdConfig } from '../../kernel/scan.ts';
import { StorageError, type ObjectStore } from '../../kernel/storage.ts';
import { withTenant } from '../../kernel/tenant.ts';
import { verifiedStream } from '../../kernel/verified-stream.ts';
import { AiError, MAX_EMBED_BATCH, type Ai, type EmbeddingProfileId } from '../ai/index.ts';
import { record, type AuditActor } from '../audit/index.ts';
import { userProfiles, type RequestContext } from '../identity/index.ts';
import { ExtractionError, extractText, ingest, pendingEmbeddings, storeEmbeddings, textOf, type Extraction } from '../knowledge/index.ts';
import { rolesToAct } from '../organizations/index.ts';
import { actions } from './actions.ts';
import { intakeStream } from './intake.ts';

/** Uploads wait here until scanned clean (DOC-D4); nothing ever reads or downloads from it. */
export const QUARANTINE_BUCKET = 'quarantine';
/** Clean versions, the only bucket reads come from. */
export const DOCUMENTS_BUCKET = 'documents';

/** Hash, antimalware, structural check and promotion of one version. */
export const SCAN_JOB = 'documents.scan';
/** Fails an upload whose bytes never arrived, or whose receipt stopped, and cleans its quarantine. */
export const UPLOAD_EXPIRY_JOB = 'documents.upload_expiry';
/** Text extraction of a clean version through knowledge (DOC-D9), then its chunks stored. */
export const EXTRACT_JOB = 'documents.extract';
/** Vectors of a version's chunks through ai, stored by knowledge (DOC-D9). */
export const INDEX_JOB = 'documents.index';
/** The embedding profile the library is indexed with (AI-D1; the benchmark of KNW-D6 may change it). */
export const EMBEDDING_PROFILE: EmbeddingProfileId = 'embedding-titan-v2-1024';
/** How a version is named as a source of knowledge (KNW-D1). */
export const SOURCE_KIND = 'document_version';

/** How long an intent waits for its bytes to start arriving (DOC-D2). */
export const UPLOAD_TTL_MS = 60 * 60_000;
/**
 * Longest receipt of one upload's bytes; past it the PUT is cut and the version fails (DOC-D2). Below
 * the 5 minutes at which Railway's edge and the server itself (http/lifecycle.ts) cut a request, whose
 * answers would not say why.
 */
export const RECEIVE_TIMEOUT_MS = 4.5 * 60_000;
/** The expiry takes a receipt for dead only this long after its deadline: the PUT ends its own, saying why. */
const RECEIVE_GRACE_MS = 30_000;
/** Versions an organization may have in the pipeline at once (DOC-D5). */
export const MAX_IN_PROGRESS = 20;


const MAX_PAGE = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface DocumentsOptions {
  /** The mezq_app pool. */
  pool: pg.Pool;
  store: ObjectStore;
  clamd: ClamdConfig;
  /**
   * The AI gateway that embeds the chunks (only `embed` is used). Without it (no OpenRouter key yet)
   * indexing fails visibly as `indexing_unavailable`, and «Retry» indexes once it is there.
   */
  ai?: Pick<Ai, 'embed'>;
  /** For tests: an extraction in place of knowledge's, for outcomes no file can be made to give. */
  extraction?: (bytes: Uint8Array, format: DocumentFormat, signal: AbortSignal) => Promise<Extraction>;
  /** For tests: shorter waits, a smaller pipeline, fewer scan attempts. */
  uploadTtlMs?: number;
  receiveTimeoutMs?: number;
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

/** The job that redoes a failed stage, by stage, and the state it starts from (DOC-D3, DOC-D9). */
const RETRY: Partial<Record<string, { state: VersionState; kind: string }>> = {
  scan: { state: 'scanning', kind: SCAN_JOB },
  extract: { state: 'clean', kind: EXTRACT_JOB },
  index: { state: 'indexing', kind: INDEX_JOB },
};
/**
 * Failures a retry cannot fix (DOC-D3, DOC-D9): the stored bytes are not the received ones, clamd's
 * limit, a quarantined upload that is gone, and a document the extraction refuses (its parser's codes,
 * or past its limits). A clean copy that is gone is not one: it may come back from a backup.
 */
const FINAL_FAILURES = new Set(['integrity_mismatch', 'scan_limit_exceeded', 'extraction_limits']);
const isFinal = (stage: string, code: string | null) => code !== null && (FINAL_FAILURES.has(code) || (code === 'object_missing' && stage === 'scan') || /^(?:pdf|docx|txt)_/.test(code));
const retryable = (v: Pick<VersionRow, 'state' | 'failed_stage' | 'failure_code'>) =>
  v.state === 'failed' && v.failed_stage !== null && RETRY[v.failed_stage] !== undefined && !isFinal(v.failed_stage, v.failure_code);

/** A refused AI call as the index job's code and whether the job tries again by itself (DOC-D9). */
function indexFailure(error: AiError): JobError {
  switch (error.code) {
    // Unverified or wrong route (AI-D2): it fails closed, and only «Retry» tries again.
    case 'rejected_route':
      return new JobError('indexing_unavailable', false);
    case 'unavailable':
    case 'record_failed':
      return new JobError('indexing_unavailable', true);
    case 'budget_exhausted':
      return new JobError('ai_budget_exhausted', false);
    // «Retry» indexes it once the organization is active again (ORG-D2).
    case 'organization_suspended':
      return new JobError('organization_suspended', false);
    default:
      return new JobError('indexing_failed', false);
  }
}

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
    // Promoted and not refused later by the extraction's structural check (DOC-D4, DOC-D9).
    downloadable: v.promoted_at !== null && state !== 'rejected',
    retryable: retryable(v),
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
  const receiveTimeoutMs = options.receiveTimeoutMs ?? RECEIVE_TIMEOUT_MS;
  const maxInProgress = options.maxInProgress ?? MAX_IN_PROGRESS;
  const scanAttempts = options.scanAttempts ?? HOUR_OF_ATTEMPTS;

  type Values = Record<string, string | number | null>;
  const audit = (trx: Trx, organizationId: string, ctx: RequestContext | null, actor: AuditActor, action: (typeof actions)[keyof typeof actions], versionId: string, values: { old?: Values; new?: Values } = {}) =>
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

  /**
   * The actor of a command, checked again in its own transaction (DOC-D7): in one of `allowed` among the
   * roles they may act with now (organizations' rolesToAct), held to the end and locked before any row of
   * the library; null when they may no longer do it.
   */
  async function acting(trx: Trx, organizationId: string, actor: Actor, allowed: readonly Role[]): Promise<Actor | null> {
    const held = (await rolesToAct(trx, organizationId, actor.userId)) ?? [];
    const role = ROLES.find((r) => allowed.includes(r) && held.includes(r));
    return role ? { ...actor, role } : null;
  }

  /** Uploader names of `rows`, through identity's channel (only these ids are looked up). */
  async function namesOf(trx: Trx, rows: readonly VersionRow[]): Promise<Map<string, string>> {
    const profiles = await userProfiles(trx, [...new Set(rows.map((r) => r.uploaded_by))]);
    return new Map([...profiles].map(([id, p]) => [id, p.displayName]));
  }

  /**
   * Moves a version out of `from` with the given columns, only if it is still in `from` and, with
   * `owner`, still held by that receipt or job: whoever finds it moved already (a repeated delivery,
   * an older job after «Retry», an expired receipt) changes nothing.
   */
  const transition = (trx: Trx, versionId: string, from: VersionState, set: UpdateObject<DocumentsDB, 'versions'>, owner: { receiveToken?: string; jobId?: string } = {}) => {
    let query = trx
      .updateTable('versions')
      .set({ ...set, updated_at: sql<Date>`now()` })
      .where('id', '=', versionId)
      .where('state', '=', from);
    if (owner.receiveToken !== undefined) query = query.where('receive_token', '=', owner.receiveToken);
    if (owner.jobId !== undefined) query = query.where('active_job_id', '=', owner.jobId);
    return query.returningAll().executeTakeFirst();
  };

  /**
   * Admission to the pipeline (DOC-D5), for a new intent and for «Retry»: serialized per organization
   * with a transaction lock, so concurrent requests never pass the limit together. An intent past its
   * expiry no longer holds a place, even before its job fails it.
   */
  async function admitted(trx: Trx, organizationId: string): Promise<boolean> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`documents.intake:${organizationId}`}, 0))`.execute(trx);
    const { busy } = await trx
      .selectFrom('versions')
      .select((eb) => eb.fn.countAll<string>().as('busy'))
      .where('organization_id', '=', organizationId)
      .where('state', 'in', [...IN_PROGRESS_STATES])
      .where((w) => w.or([w('state', '<>', 'uploading'), w('upload_expires_at', '>', sql<Date>`now()`)]))
      .executeTakeFirstOrThrow();
    return Number(busy) < maxInProgress;
  }

  /** Queues `kind` for the version and makes it the one job whose outcome counts (DOC-D3). The scan and the extraction outlast an hour without clamd or Storage. */
  async function startJob(trx: Trx, organizationId: string, versionId: string, kind: string, retries: number): Promise<void> {
    const maxAttempts = kind === SCAN_JOB ? scanAttempts : kind === EXTRACT_JOB ? HOUR_OF_ATTEMPTS : undefined;
    const job = await enqueue(trx, { kind, idempotencyKey: `${kind}:${versionId}:${retries}`, organizationId, subjectId: versionId, maxAttempts });
    await trx.updateTable('versions').set({ active_job_id: job.id }).where('id', '=', versionId).execute();
  }

  /** Removes an upload's quarantined bytes; a failure is left to the expiry job, which cleans again. */
  const dropQuarantine = (organizationId: string, versionId: string) => store.delete(QUARANTINE_BUCKET, objectKey(organizationId, versionId)).catch(() => undefined);

  /**
   * A stored copy that does not match its hash, or that is gone (DOC-D1): logged by id and audited,
   * nothing served. An audit that fails is logged by ids and code and its error kept, never dropped (as EXP-D6).
   */
  async function copyFailed(organizationId: string, versionId: string, code: 'integrity_mismatch' | 'object_missing'): Promise<void> {
    // Identifiers only: a file name or content never reaches the logs.
    console.error(`document ${code} organization=${organizationId} version=${versionId}`);
    const action = code === 'object_missing' ? actions.versionObjectMissing : actions.versionIntegrityFailed;
    try {
      await withTenant(db, organizationId, null, (trx) => audit(trx, organizationId, null, SYSTEM, action, versionId));
    } catch (error) {
      console.error(`document ${code} audit failed organization=${organizationId} version=${versionId} code=${errorCode(error)}`);
      throw error;
    }
  }

  /** The version's failure on its stage, recorded once, for the job that still owns it. */
  async function failVersion(organizationId: string, versionId: string, from: VersionState, stage: string, code: string, jobId?: string): Promise<boolean> {
    return withTenant(db, organizationId, null, async (trx) => {
      const failed = await transition(trx, versionId, from, { state: 'failed', failure_code: code, failed_stage: stage, receive_token: null, receiving_since: null }, { jobId });
      if (failed) await audit(trx, organizationId, null, SYSTEM, actions.versionFailed, versionId, { old: { state: from }, new: { state: 'failed', stage, code } });
      return failed !== undefined;
    });
  }

  /**
   * The scan's outcome for the job that owns it: clean (promoted, extraction queued) or rejected.
   * What the version no longer needs goes after the commit, judged by its state and not by this
   * outcome: a late result of a job that no longer owns it must not remove the bytes a current retry
   * is scanning, nor leave behind a copy it promoted after another job refused the file.
   */
  async function settleScan(organizationId: string, versionId: string, jobId: string, outcome: { clean: true } | { clean: false; code: string; detail?: string }): Promise<void> {
    await withTenant(db, organizationId, null, async (trx) => {
      if (outcome.clean) {
        const clean = await transition(trx, versionId, 'scanning', { state: 'clean', promoted_at: sql<Date>`now()` }, { jobId });
        if (!clean) return;
        await startJob(trx, organizationId, versionId, EXTRACT_JOB, clean.retries);
        await audit(trx, organizationId, null, SYSTEM, actions.versionScanned, versionId, { old: { state: 'scanning' }, new: { state: 'clean', sha256: clean.sha256 } });
      } else {
        const rejected = await transition(trx, versionId, 'scanning', { state: 'rejected', rejection_code: outcome.code, rejection_detail: outcome.detail ?? null }, { jobId });
        if (!rejected) return;
        await audit(trx, organizationId, null, SYSTEM, actions.versionScanned, versionId, {
          old: { state: 'scanning' },
          new: { state: 'rejected', code: outcome.code, detail: outcome.detail ?? null },
        });
      }
    });
    await cleanUpIfDone(organizationId, versionId);
  }

  /**
   * Removes the bytes a version no longer needs: the quarantine of one that failed its upload, was
   * rejected, was promoted or failed a scan no retry can fix, and the clean copy of one refused after
   * its promotion, whose hash, reason and event stay (DOC-D4). Any other failed scan keeps its bytes
   * for «Retry», and one still moving keeps them for its job. A storage failure propagates, so the
   * job, and then its failure handler, tries again (decision 0014) until nothing is left.
   */
  async function cleanUpIfDone(organizationId: string, versionId: string, signal?: AbortSignal): Promise<void> {
    const version = await withTenant(db, organizationId, null, (trx) => trx.selectFrom('versions').select(['state', 'failed_stage', 'failure_code', 'promoted_at']).where('id', '=', versionId).executeTakeFirst());
    if (!version) return;
    const key = objectKey(organizationId, versionId);
    const failedForGood = version.state === 'failed' && (version.failed_stage === 'upload' || (version.failed_stage === 'scan' && isFinal('scan', version.failure_code)));
    const buckets = [
      // Rejected is final: no job or retry ever moves the version on, so nothing can still need the copy.
      ...(version.state === 'rejected' ? [DOCUMENTS_BUCKET] : []),
      ...(version.promoted_at !== null || version.state === 'rejected' || failedForGood ? [QUARANTINE_BUCKET] : []),
    ];
    // At once, so both share one deadline: a failure handler has 60 s for everything (kernel/storage.ts).
    await Promise.all(buckets.map((bucket) => store.delete(bucket, key, { signal })));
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

  /** The scan job: hash again, clamd, the structural check, then promotion of those very bytes (DOC-D4, DOC-D8). */
  async function runScan(organizationId: string, versionId: string, jobId: string, signal: AbortSignal): Promise<void> {
    const version = await withTenant(db, organizationId, null, (trx) => trx.selectFrom('versions').selectAll().where('id', '=', versionId).executeTakeFirst());
    if (!version) return;
    // Settled already: only what it no longer needs may be left to remove.
    if (version.state !== 'scanning') return cleanUpIfDone(organizationId, versionId, signal);
    // Another job owns the version now (a «Retry» after this one failed): its outcome counts, not this one.
    if (version.active_job_id !== jobId) return;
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
    if (!verdict.clean) return settleScan(organizationId, versionId, jobId, { clean: false, code: 'malware', detail: verdict.signature });

    let refusal: string | undefined;
    try {
      refusal = await structuralCheck(version.format as DocumentFormat, bytes, signal);
    } catch (error) {
      if (error instanceof IsolateError) throw new JobError(error.code, true);
      throw error;
    }
    if (refusal) return settleScan(organizationId, versionId, jobId, { clean: false, code: refusal });

    // The bytes analysed here are the ones promoted: never a copy of a key that may have changed since.
    await store.put(DOCUMENTS_BUCKET, objectKey(organizationId, versionId), bytes, { size: bytes.length, signal });
    await settleScan(organizationId, versionId, jobId, { clean: true });
  }

  const scanKind: JobKind = {
    async run(job, signal) {
      if (job.organizationId && job.subjectId) await runScan(job.organizationId, job.subjectId, job.id, signal);
    },
    // Attempts spent, a definitive failure or a last lease that expired: the version shows it,
    // keeping its quarantined bytes for «Retry». Only for the job that still owns the version. A
    // version the job already settled, whose cleanup kept failing, has its quarantine removed here.
    async onFailure(job) {
      if (!job.organizationId || !job.subjectId) return;
      await failVersion(job.organizationId, job.subjectId, 'scanning', 'scan', job.code, job.id);
      await cleanUpIfDone(job.organizationId, job.subjectId);
    },
  };

  /**
   * The expiry of an upload (DOC-D2), idempotent: an intent whose bytes never started arriving fails
   * as `upload_expired`; a receipt in course is waited for until its own deadline, and one past it
   * (the server stopped midway) fails as `upload_interrupted`; a version that already failed its upload only has its quarantine
   * cleaned again. Waiting is a new job due at the deadline, never a held one.
   */
  async function expireUpload(organizationId: string, versionId: string): Promise<void> {
    const cleanup = await withTenant(db, organizationId, null, async (trx) => {
      // Due or not by the database's clock, the one the queue's run_after uses.
      const row = await trx
        .selectFrom('versions')
        .selectAll()
        .select([
          sql<boolean>`upload_expires_at <= now()`.as('expired'),
          sql<boolean>`receiving_since + ${receiveTimeoutMs + RECEIVE_GRACE_MS}::int * interval '1 millisecond' <= now()`.as('stalled'),
        ])
        .where('id', '=', versionId)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return false;
      const fail = async (from: 'uploading' | 'receiving', code: string) => {
        await transition(trx, versionId, from, { state: 'failed', failure_code: code, failed_stage: 'upload', receive_token: null, receiving_since: null });
        await audit(trx, organizationId, null, SYSTEM, actions.versionFailed, versionId, { old: { state: from }, new: { state: 'failed', stage: 'upload', code } });
        return true;
      };
      const later = (at: Date, key: string) =>
        enqueue(trx, { kind: UPLOAD_EXPIRY_JOB, idempotencyKey: `${UPLOAD_EXPIRY_JOB}:${versionId}:${key}`, organizationId, subjectId: versionId, runAfter: at }).then(() => false);
      if (row.state === 'uploading') {
        return row.expired ? fail('uploading', 'upload_expired') : later(row.upload_expires_at, `${row.upload_expires_at.getTime()}`);
      }
      if (row.state === 'receiving' && row.receiving_since !== null) {
        return row.stalled ? fail('receiving', 'upload_interrupted') : later(new Date(row.receiving_since.getTime() + receiveTimeoutMs + RECEIVE_GRACE_MS), row.receive_token ?? '');
      }
      return row.state === 'failed' && row.failed_stage === 'upload';
    });
    if (cleanup) await store.delete(QUARANTINE_BUCKET, objectKey(organizationId, versionId));
  }

  const expiryKind: JobKind = {
    async run(job) {
      if (job.organizationId && job.subjectId) await expireUpload(job.organizationId, job.subjectId);
    },
    // The expiry itself failed for good (its cleanup included): nothing may wait for it, so an upload
    // still open fails, and the quarantine of a failed upload is removed, or this is tried again.
    async onFailure(job) {
      if (!job.organizationId || !job.subjectId) return;
      for (const from of ['uploading', 'receiving'] as const) await failVersion(job.organizationId, job.subjectId, from, 'upload', 'upload_expired');
      await cleanUpIfDone(job.organizationId, job.subjectId);
    },
  };

  /** Ends a receipt that did not finish: the version fails its upload with `code`, audited, and its quarantine goes. */
  async function failReceipt(actor: Actor, organizationId: string, versionId: string, token: string, code: string, ctx: RequestContext): Promise<void> {
    await withTenant(db, organizationId, actor.userId, async (trx) => {
      // By whoever was uploading it, unless they lost the right meanwhile: then nobody acts, and the system records it.
      const by = (await acting(trx, organizationId, actor, DOCUMENT_WRITERS)) ?? SYSTEM;
      const failed = await transition(trx, versionId, 'receiving', { state: 'failed', failure_code: code, failed_stage: 'upload', receive_token: null, receiving_since: null }, { receiveToken: token });
      if (failed) await audit(trx, organizationId, ctx, by, actions.versionFailed, versionId, { old: { state: 'receiving' }, new: { state: 'failed', stage: 'upload', code } });
    });
    await dropQuarantine(organizationId, versionId);
  }

  /**
   * A promoted version's bytes as stored in the documents bucket, verified against its hash and size
   * as they stream (DOC-D1). Shared by downloads and the extraction.
   */
  async function promoted(organizationId: string, version: VersionRow, signal?: AbortSignal): Promise<ReadableStream<Uint8Array> | 'not_available' | 'integrity_mismatch' | 'object_missing'> {
    // Promoted means scanned clean: a later failure keeps it, a rejection by the extraction's structural check does not.
    if (version.promoted_at === null || version.sha256 === null || version.state === 'rejected') return 'not_available';
    const size = Number(version.size_bytes);
    const object = await store.get(DOCUMENTS_BUCKET, objectKey(organizationId, version.id), { signal });
    if (!object) {
      await copyFailed(organizationId, version.id, 'object_missing');
      return 'object_missing';
    }
    if (object.size !== null && object.size !== size) {
      await object.body.cancel().catch(() => undefined);
      await copyFailed(organizationId, version.id, 'integrity_mismatch');
      return 'integrity_mismatch';
    }
    // Awaited before the stream is cut, so the event is there when the reader sees the error; its own failure is the error's cause.
    return verifiedStream(object.body, version.sha256, size, () => copyFailed(organizationId, version.id, 'integrity_mismatch'));
  }

  /** The version this job may work on in `state` (the job still owns it), or undefined. */
  const owned = (organizationId: string, versionId: string, jobId: string) =>
    withTenant(db, organizationId, null, (trx) => trx.selectFrom('versions').selectAll().where('id', '=', versionId).where('active_job_id', '=', jobId).executeTakeFirst());

  /**
   * The extraction job (DOC-D9): the version moves to `extracting`, its verified bytes are extracted
   * by knowledge in a child process, and, in one transaction with the next state, the text and its
   * chunks are stored and the index job queued; a text without words stops at `requires_ocr`. A
   * document the extraction refuses fails the stage for good; anything else the job retries.
   */
  async function runExtract(organizationId: string, versionId: string, jobId: string, signal: AbortSignal): Promise<void> {
    const version = await owned(organizationId, versionId, jobId);
    // Delivered again after refusing the file: its stored copy may be left to remove.
    if (version?.state === 'rejected') return cleanUpIfDone(organizationId, versionId, signal);
    if (!version || (version.state !== 'clean' && version.state !== 'extracting')) return;
    if (version.state === 'clean') {
      const moved = await withTenant(db, organizationId, null, (trx) => transition(trx, versionId, 'clean', { state: 'extracting' }, { jobId }));
      if (!moved) return;
    }
    let bytes: Buffer;
    try {
      const body = await promoted(organizationId, version, signal);
      // «Retry» extracts again once the copy is back; a changed one never will match.
      if (typeof body === 'string') throw new JobError(body === 'integrity_mismatch' ? body : 'object_missing', false);
      bytes = Buffer.from(await new Response(body).arrayBuffer());
    } catch (error) {
      if (error instanceof JobError || signal.aborted) throw error;
      // Only verifiedStream's verdict is a changed copy; a dropped connection or a Storage error is tried again.
      if ((error as { code?: unknown } | null)?.code === 'integrity_mismatch') throw new JobError('integrity_mismatch', false);
      throw new JobError('extraction_unavailable', true);
    }

    let extraction: Extraction;
    try {
      extraction = await (options.extraction ?? ((b, format, s) => extractText(b, format, 'document', s)))(bytes, version.format as DocumentFormat, signal);
    } catch (error) {
      if (error instanceof ExtractionError && error.activeContent) {
        // Active content the scan did not see: refused like the scan's refusals, and no longer downloadable (DOC-D9).
        await withTenant(db, organizationId, null, async (trx) => {
          const rejected = await transition(trx, versionId, 'extracting', { state: 'rejected', rejection_code: error.code }, { jobId });
          if (rejected) await audit(trx, organizationId, null, SYSTEM, actions.versionExtracted, versionId, { old: { state: 'extracting' }, new: { state: 'rejected', code: error.code } });
        });
        return cleanUpIfDone(organizationId, versionId, signal);
      }
      if (error instanceof ExtractionError) {
        await failVersion(organizationId, versionId, 'extracting', 'extract', error.code, jobId);
        return;
      }
      if (signal.aborted) throw error;
      throw new JobError('extraction_unavailable', true);
    }
    await withTenant(db, organizationId, null, async (trx) => {
      const next: VersionState = extraction.status === 'requires_ocr' ? 'requires_ocr' : 'indexing';
      const moved = await transition(trx, versionId, 'extracting', { state: next }, { jobId });
      if (!moved) return;
      const stored = await ingest(trx, { scope: { organizationId }, source: { kind: SOURCE_KIND, id: versionId }, title: version.file_name, extraction });
      if (next === 'indexing') await startJob(trx, organizationId, versionId, INDEX_JOB, moved.retries);
      await audit(trx, organizationId, null, SYSTEM, actions.versionExtracted, versionId, {
        old: { state: 'extracting' },
        new: { state: next, text: extraction.status, chunks: stored.chunks, pages_without_text: extraction.pagesWithoutText.length },
      });
    });
  }

  const extractKind: JobKind = {
    async run(job, signal) {
      if (job.organizationId && job.subjectId) await runExtract(job.organizationId, job.subjectId, job.id, signal);
    },
    // Attempts spent or a last lease that expired, before or after the version moved: it shows failed,
    // and «Retry» extracts again (only for the job that still owns it).
    async onFailure(job) {
      if (!job.organizationId || !job.subjectId) return;
      for (const from of ['clean', 'extracting'] as const) await failVersion(job.organizationId, job.subjectId, from, 'extract', job.code, job.id);
      await cleanUpIfDone(job.organizationId, job.subjectId);
    },
  };

  /**
   * The index job (DOC-D9): the chunks still without a vector are embedded by ai in batches, each
   * batch stored by knowledge as it arrives, so a retried job goes on where it stopped and never pays
   * twice for a vector already stored. Once none is left the version is `indexed`, or
   * `extracted_with_gaps` when some of its pages had no text. Without an AI gateway, or with a route
   * that cannot be verified (AI-D2), it fails visibly as `indexing_unavailable`.
   */
  async function runIndex(organizationId: string, versionId: string, jobId: string, signal: AbortSignal): Promise<void> {
    const version = await owned(organizationId, versionId, jobId);
    if (version?.state !== 'indexing') return;
    const source = { kind: SOURCE_KIND, id: versionId };
    for (;;) {
      const pending = await withTenant(db, organizationId, null, (trx) => pendingEmbeddings(trx, { scope: { organizationId }, source, profile: EMBEDDING_PROFILE, limit: MAX_EMBED_BATCH }));
      if (pending.length === 0) break;
      if (!options.ai) throw new JobError('indexing_unavailable', false);
      signal.throwIfAborted();
      let vectors: number[][];
      try {
        ({ vectors } = await options.ai.embed({ organizationId, profile: EMBEDDING_PROFILE, purpose: 'document', texts: pending.map((p) => p.text), consumer: 'documents.index', signal }));
      } catch (error) {
        if (error instanceof AiError) throw indexFailure(error);
        throw error;
      }
      await withTenant(db, organizationId, null, (trx) =>
        storeEmbeddings(trx, { scope: { organizationId }, profile: EMBEDDING_PROFILE, vectors: pending.map((p, i) => ({ chunkId: p.chunkId, values: vectors[i] as number[] })) }),
      );
    }
    await withTenant(db, organizationId, null, async (trx) => {
      const text = await textOf(trx, { organizationId }, source);
      const next: VersionState = text?.status === 'with_gaps' ? 'extracted_with_gaps' : 'indexed';
      const moved = await transition(trx, versionId, 'indexing', { state: next }, { jobId });
      if (moved) await audit(trx, organizationId, null, SYSTEM, actions.versionIndexed, versionId, { old: { state: 'indexing' }, new: { state: next, profile: EMBEDDING_PROFILE, chunks: text?.chunks ?? 0 } });
    });
  }

  const indexKind: JobKind = {
    async run(job, signal) {
      if (job.organizationId && job.subjectId) await runIndex(job.organizationId, job.subjectId, job.id, signal);
    },
    async onFailure(job) {
      if (job.organizationId && job.subjectId) await failVersion(job.organizationId, job.subjectId, 'indexing', 'index', job.code, job.id);
    },
  };

  return {
    // ----- Commands -----

    /**
     * Step one of an upload (DOC-D2): records the coming version (a new document, or the next version
     * of `documentId`) in `uploading` and schedules its expiry, once admitted (DOC-D5). Audited: if the
     * bytes never arrive, who started it, on which document and with which file is in the trail.
     */
    async createUpload(
      actor: Actor,
      organizationId: string,
      input: { fileName: string; size: number; documentId?: string },
      ctx: RequestContext,
    ): Promise<{ documentId: string; versionId: string; expiresAt: Date } | 'forbidden' | 'not_found' | 'unsupported_format' | 'file_too_large' | 'uploads_busy'> {
      const format = formatOf(input.fileName);
      if (!format) return 'unsupported_format';
      if (!Number.isSafeInteger(input.size) || input.size < 1 || input.size > MAX_UPLOAD_BYTES) return 'file_too_large';
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const by = await acting(trx, organizationId, actor, DOCUMENT_WRITERS);
        if (!by) return 'forbidden';
        if (!(await admitted(trx, organizationId))) return 'uploads_busy';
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
        await audit(trx, organizationId, ctx, by, actions.versionCreated, versionId, { new: { document_id: documentId, number, file_name: input.fileName, size_bytes: input.size } });
        return { documentId, versionId, expiresAt: created.upload_expires_at };
      });
    },

    /**
     * Step two (DOC-D2): the actor's own intent is first reserved for this one PUT (`receiving`, with a
     * token), so a second PUT gets `conflict`; then the bytes stream into quarantine while they are
     * counted, hashed and sniffed. A receipt that ends whole moves the version to `scanning` and
     * queues the scan with its audit event, even if the intent's hour ran out meanwhile; one that is
     * refused, cut or not stored fails the upload with its code, audited, and leaves nothing behind. So
     * does one whose uploader lost the right to upload meanwhile, or whose organization was suspended
     * (`upload_not_allowed`, recorded by the system: they no longer act in any role).
     */
    async receiveUpload(
      actor: Actor,
      organizationId: string,
      versionId: string,
      body: ReadableStream<Uint8Array> | null,
      ctx: RequestContext,
    ): Promise<'done' | 'forbidden' | 'not_found' | 'conflict' | 'upload_expired' | 'size_mismatch' | 'unsupported_format' | 'upload_interrupted' | 'upload_too_slow' | 'storage_unavailable'> {
      const token = randomUUID();
      const reserved = await withTenant(db, organizationId, actor.userId, async (trx) => {
        if (!(await acting(trx, organizationId, actor, DOCUMENT_WRITERS))) return 'forbidden' as const;
        const version = await trx
          .selectFrom('versions')
          .selectAll()
          .select(sql<boolean>`upload_expires_at <= now()`.as('expired'))
          .where('id', '=', versionId)
          .where('uploaded_by', '=', actor.userId)
          .forUpdate()
          .executeTakeFirst();
        if (!version) return 'not_found' as const;
        if (version.state === 'failed' && version.failure_code === 'upload_expired') return 'upload_expired' as const;
        if (version.state !== 'uploading') return 'conflict' as const;
        if (version.expired) return 'upload_expired' as const;
        await transition(trx, versionId, 'uploading', { state: 'receiving', receive_token: token, receiving_since: sql<Date>`now()` });
        return version;
      });
      if (typeof reserved === 'string') return reserved;
      const size = Number(reserved.size_bytes);
      if (!body) {
        await failReceipt(actor, organizationId, versionId, token, 'size_mismatch', ctx);
        return 'size_mismatch';
      }
      const intake = intakeStream(size, reserved.format as DocumentFormat);
      const deadline = AbortSignal.timeout(receiveTimeoutMs);
      try {
        await store.put(QUARANTINE_BUCKET, objectKey(organizationId, versionId), body.pipeThrough(intake.stream), { size, signal: deadline });
      } catch (error) {
        const code = intake.refusal()?.code ?? (deadline.aborted ? 'upload_too_slow' : error instanceof StorageError ? 'storage_unavailable' : 'upload_interrupted');
        await failReceipt(actor, organizationId, versionId, token, code, ctx);
        return code;
      }
      const sha256 = intake.digest();
      const arrived = await withTenant(db, organizationId, actor.userId, async (trx) => {
        const by = await acting(trx, organizationId, actor, DOCUMENT_WRITERS);
        if (!by) {
          const failed = await transition(trx, versionId, 'receiving', { state: 'failed', failure_code: 'upload_not_allowed', failed_stage: 'upload', receive_token: null, receiving_since: null }, { receiveToken: token });
          if (failed) await audit(trx, organizationId, ctx, SYSTEM, actions.versionFailed, versionId, { old: { state: 'receiving' }, new: { state: 'failed', stage: 'upload', code: 'upload_not_allowed' } });
          return 'forbidden' as const;
        }
        const version = await transition(trx, versionId, 'receiving', { state: 'scanning', sha256, uploaded_at: sql<Date>`now()`, receive_token: null, receiving_since: null }, { receiveToken: token });
        if (!version) return 'upload_expired' as const;
        await trx.updateTable('documents').set({ updated_at: sql<Date>`now()` }).where('id', '=', version.document_id).execute();
        await startJob(trx, organizationId, versionId, SCAN_JOB, 0);
        await audit(trx, organizationId, ctx, by, actions.versionUploaded, versionId, {
          new: { document_id: version.document_id, number: version.number, file_name: version.file_name, size_bytes: size, sha256 },
        });
        return 'done' as const;
      });
      // Not allowed any more, or the expiry ended this receipt (past its deadline) while the bytes were on their way.
      if (arrived !== 'done') await dropQuarantine(organizationId, versionId);
      return arrived;
    },

    /**
     * The uploader cancels an upload still open (DOC-D2), before closing its connection: the version
     * fails as `upload_cancelled`, audited, also in the middle of a receipt, whose token no longer
     * counts (its own end then changes nothing), and its quarantine goes. A version whose bytes
     * already arrived is past cancelling (`conflict`). Who may no longer upload cancels nothing: the
     * receipt fails by itself when it ends.
     */
    async cancelUpload(actor: Actor, organizationId: string, versionId: string, ctx: RequestContext): Promise<'done' | 'forbidden' | 'not_found' | 'conflict'> {
      const outcome = await withTenant(db, organizationId, actor.userId, async (trx) => {
        const by = await acting(trx, organizationId, actor, DOCUMENT_WRITERS);
        if (!by) return 'forbidden' as const;
        const version = await trx.selectFrom('versions').select('state').where('id', '=', versionId).where('uploaded_by', '=', actor.userId).forUpdate().executeTakeFirst();
        if (!version) return 'not_found' as const;
        if (version.state !== 'uploading' && version.state !== 'receiving') return 'conflict' as const;
        const from = version.state;
        await transition(trx, versionId, from, { state: 'failed', failure_code: 'upload_cancelled', failed_stage: 'upload', receive_token: null, receiving_since: null });
        await audit(trx, organizationId, ctx, by, actions.versionFailed, versionId, { old: { state: from }, new: { state: 'failed', stage: 'upload', code: 'upload_cancelled' } });
        return 'done' as const;
      });
      if (outcome === 'done') await dropQuarantine(organizationId, versionId);
      return outcome;
    },

    /**
     * «Retry» (DOC-D3): queues the failed stage again for a version a retry can help, once admitted to
     * the pipeline like a new upload (DOC-D5), audited.
     */
    async retryVersion(actor: Actor, organizationId: string, documentId: string, versionId: string, ctx: RequestContext): Promise<'done' | 'forbidden' | 'not_found' | 'not_retryable' | 'uploads_busy'> {
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const by = await acting(trx, organizationId, actor, DOCUMENT_WRITERS);
        if (!by) return 'forbidden';
        const exists = await trx.selectFrom('versions').select('id').where('id', '=', versionId).where('document_id', '=', documentId).executeTakeFirst();
        if (!exists) return 'not_found';
        // The admission lock first, then the row: the order createUpload takes them in.
        const open = await admitted(trx, organizationId);
        const version = await trx.selectFrom('versions').selectAll().where('id', '=', versionId).forUpdate().executeTakeFirstOrThrow();
        const redo = retryable(version) ? RETRY[version.failed_stage as string] : undefined;
        if (!redo) return 'not_retryable';
        if (!open) return 'uploads_busy';
        const retries = version.retries + 1;
        await transition(trx, versionId, 'failed', { state: redo.state, failure_code: null, failed_stage: null, retries });
        await startJob(trx, organizationId, versionId, redo.kind, retries);
        await audit(trx, organizationId, ctx, by, actions.versionRetried, versionId, {
          old: { state: 'failed', stage: version.failed_stage, code: version.failure_code },
          new: { state: redo.state, retries },
        });
        return 'done';
      });
    },

    /**
     * Marks a document as an SOP of the organization or as any other document (DOC-D10), audited with
     * the old and new kind. The same kind again changes nothing and records nothing.
     */
    async setKind(actor: Actor, organizationId: string, documentId: string, kind: DocumentKind, ctx: RequestContext): Promise<'done' | 'unchanged' | 'forbidden' | 'not_found'> {
      if (!UUID.test(documentId)) return 'not_found';
      return withTenant(db, organizationId, actor.userId, async (trx) => {
        const by = await acting(trx, organizationId, actor, DOCUMENT_WRITERS);
        if (!by) return 'forbidden';
        const doc = await trx.selectFrom('documents').select('kind').where('id', '=', documentId).forUpdate().executeTakeFirst();
        if (!doc) return 'not_found';
        if (doc.kind === kind) return 'unchanged';
        await trx.updateTable('documents').set({ kind, updated_at: sql<Date>`now()` }).where('id', '=', documentId).execute();
        await record(trx, {
          organizationId,
          actor: by,
          action: actions.documentKindChanged,
          object: { type: 'document', id: documentId },
          oldValues: { kind: doc.kind },
          newValues: { kind },
          ip: ctx.ip,
          requestId: ctx.requestId,
        });
        return 'done';
      });
    },

    // ----- Reads -----

    /**
     * A version's bytes for a download or a parser (DOC-D4): only from the documents bucket, only once
     * promoted, and verified against its hash and size as they stream (DOC-D1). A download names its
     * reader, and is audited before a byte leaves (who, which version, when); a parser passes null.
     * A stored copy of another size, or missing, is refused before anything is sent.
     */
    async openVersion(
      organizationId: string,
      reader: { actor: Actor; ctx: RequestContext } | null,
      documentId: string,
      versionId: string,
    ): Promise<{ fileName: string; format: DocumentFormat; size: number; body: ReadableStream<Uint8Array> } | 'forbidden' | 'not_found' | 'not_available' | 'integrity_mismatch' | 'object_missing'> {
      const version = await withTenant(db, organizationId, reader?.actor.userId ?? null, (trx) =>
        trx.selectFrom('versions').selectAll().where('id', '=', versionId).where('document_id', '=', documentId).executeTakeFirst(),
      );
      if (!version) return 'not_found';
      const body = await promoted(organizationId, version);
      if (typeof body === 'string') return body;
      if (reader) {
        const allowed = await withTenant(db, organizationId, reader.actor.userId, async (trx) => {
          const by = await acting(trx, organizationId, reader.actor, DOCUMENT_READERS);
          if (by) await audit(trx, organizationId, reader.ctx, by, actions.versionDownloaded, versionId, { new: { document_id: documentId, number: version.number, sha256: version.sha256 } });
          return by !== null;
        }).catch(async (error: unknown) => {
          // Not recorded, not delivered: nobody will read the object that is already open.
          await body.cancel().catch(() => undefined);
          throw error;
        });
        if (!allowed) {
          await body.cancel().catch(() => undefined);
          return 'forbidden';
        }
      }
      return { fileName: version.file_name, format: version.format as DocumentFormat, size: Number(version.size_bytes), body };
    },

    /**
     * The library: documents newest first with their latest version and how many they have, filtered
     * by text in the name, with a total and a cursor over (created_at, id) (DOC-D6). Only the latest
     * version of each shown document is read.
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
        let rows = matching.select(['id', 'name', 'kind', 'created_at', 'updated_at']);
        if (after) {
          const at = new Date(Number(after[1]));
          rows = rows.where((w) => w.or([w('created_at', '<', at), w.and([w('created_at', '=', at), w('id', '<', after[2] as string)])]));
        }
        const docs = await rows.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute();
        const shown = docs.slice(0, limit);
        const ids = shown.map((d) => d.id);
        const latest = ids.length === 0 ? [] : await trx.selectFrom('versions').selectAll().where('document_id', 'in', ids).distinctOn('document_id').orderBy('document_id').orderBy('number', 'desc').execute();
        const counts =
          ids.length === 0 ? [] : await trx.selectFrom('versions').select(['document_id', (eb) => eb.fn.countAll<string>().as('n')]).where('document_id', 'in', ids).groupBy('document_id').execute();
        const names = await namesOf(trx, latest);
        const items: DocumentSummary[] = shown.flatMap((d) => {
          const version = latest.find((v) => v.document_id === d.id);
          const versions = Number(counts.find((c) => c.document_id === d.id)?.n ?? 0);
          return version ? [{ id: d.id, name: d.name, kind: d.kind as DocumentKind, createdAt: d.created_at.toISOString(), updatedAt: d.updated_at.toISOString(), versions, latest: versionView(version, names) }] : [];
        });
        return { items, total: Number(total), nextCursor: docs.length > limit && shown.length > 0 ? cursorOf(shown.at(-1) as { created_at: Date; id: string }) : null };
      });
    },

    /** One document with every version, newest first; undefined when it is not this organization's. */
    async documentDetail(organizationId: string, userId: string, documentId: string): Promise<DocumentDetail | undefined> {
      return withTenant(db, organizationId, userId, async (trx) => {
        const doc = await trx.selectFrom('documents').select(['id', 'name', 'kind', 'created_at', 'updated_at']).where('id', '=', documentId).executeTakeFirst();
        if (!doc) return undefined;
        const versions = await trx.selectFrom('versions').selectAll().where('document_id', '=', documentId).orderBy('number', 'desc').execute();
        const names = await namesOf(trx, versions);
        return { id: doc.id, name: doc.name, kind: doc.kind as DocumentKind, createdAt: doc.created_at.toISOString(), updatedAt: doc.updated_at.toISOString(), versions: versions.map((v) => versionView(v, names)) };
      });
    },

    // ----- Jobs -----

    /** The job kinds of this core, each with its failure handler, so no version is left hanging (DOC-D3). */
    jobKinds(): Record<string, JobKind> {
      return { [SCAN_JOB]: scanKind, [UPLOAD_EXPIRY_JOB]: expiryKind, [EXTRACT_JOB]: extractKind, [INDEX_JOB]: indexKind };
    },
  };
}