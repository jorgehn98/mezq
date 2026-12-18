import { createHash, randomUUID } from 'node:crypto';
import {
  MAX_CORPUS_FILE_BYTES,
  type ActivationBlocker,
  type CorpusAnchorProfile,
  type CorpusLanguage,
  type CorpusOverview,
  type CorpusSourceView,
  type CorpusVersionState,
  type CorpusVersionView,
  type CreateSourceRequest,
  type CreateVersionRequest,
  type Licence,
  type Publisher,
  type RegressionRunView,
  type RegulatoryState,
  type ReleaseDetail,
  type ReleaseItemView,
  type ReleaseSummary,
} from '@mezq/contracts/corpus';
import { sql, type Kysely, type Selectable, type Transaction, type UpdateObject } from 'kysely';
import type pg from 'pg';
import { now } from '../../kernel/clock.ts';
import type { DB as CorpusDB, Releases, Sources, SourceVersions } from '../../kernel/db/types/corpus.ts';
import { schemaDb } from '../../kernel/db.ts';
import { SNIFF_BYTES, sniff } from '../../kernel/files.ts';
import { structuralCheck } from '../../kernel/inspect.ts';
import { IsolateError } from '../../kernel/isolate.ts';
import { enqueue } from '../../kernel/jobs/queue.ts';
import { JobError, type JobKind } from '../../kernel/jobs/worker.ts';
import { scan, ScanError, type ClamdConfig } from '../../kernel/scan.ts';
import { StorageError, type ObjectStore } from '../../kernel/storage.ts';
import { withPlatform } from '../../kernel/tenant.ts';
import { AiError, MAX_EMBED_BATCH, type Ai, type EmbeddingProfileId } from '../ai/index.ts';
import { record, type AuditActor } from '../audit/index.ts';
import type { RequestContext } from '../identity/index.ts';
import { ExtractionError, extractText, ingest, missingEmbeddings, pendingEmbeddings, PIPELINE_VERSION, search, storeEmbeddings, textOf, type AnchorProfile, type Extraction, type SearchHit } from '../knowledge/index.ts';
import { actions } from './actions.ts';
import { hasAnchor, regressionSha256, TOP_K, V1_REGRESSION, type RegressionQuery } from './regression.ts';
import { dayOf, manifestOf, nextChange, stateOn, type ManifestItem, type VersionDates } from './rules.ts';

/** A version's PDF until scanned clean (CRP-D3); nothing ever reads or serves it from here. */
export const QUARANTINE_BUCKET = 'corpus-quarantine';
/** Clean PDFs of the corpus' versions. */
export const CORPUS_BUCKET = 'corpus';
/** How a version is named as a source of knowledge (KNW-D1). */
export const SOURCE_KIND = 'corpus_version';
/** The embedding profile the corpus is indexed with; a release records it, and searches it with it. */
export const EMBEDDING_PROFILE: EmbeddingProfileId = 'embedding-titan-v2-1024';

export const SCAN_JOB = 'corpus.scan';
export const EXTRACT_JOB = 'corpus.extract';
export const INDEX_JOB = 'corpus.index';
/** Checks, on the day a frozen state stops holding, whether the active release is outdated (CRP-D5). */
export const DATE_CHECK_JOB = 'corpus.date_check';

export interface CorpusOptions {
  /** The mezq_app pool. */
  pool: pg.Pool;
  store: ObjectStore;
  clamd: ClamdConfig;
  /** The AI gateway (only `embed`): without it indexing fails visibly and the regression cannot run (CRP-D6). */
  ai?: Pick<Ai, 'embed'>;
  /** For tests: an extraction in place of knowledge's child process. */
  extraction?: (bytes: Uint8Array, profile: AnchorProfile, signal: AbortSignal) => Promise<Extraction>;
  /** For tests: another query set than V1's. */
  regression?: readonly RegressionQuery[];
  /** For tests: the UTC day it is. */
  today?: () => string;
  scanAttempts?: number;
}

/** An operator acting on the corpus, as the audit trail records them (role `operator`). */
export type Actor = AuditActor & { userId: string };

type Trx = Transaction<CorpusDB>;
type VersionRow = Selectable<SourceVersions> & { from_day: string | null; to_day: string | null };
type SourceRow = Selectable<Sources>;
type ReleaseRow = Selectable<Releases> & { as_of_day: string };

const SYSTEM: AuditActor = { userId: null, name: null, email: null, role: 'system' };
const iso = (d: Date | null) => (d === null ? null : d.toISOString());
const datesOf = (v: VersionRow): VersionDates => ({ draft: v.draft, effectiveFrom: v.from_day, effectiveTo: v.to_day });

/** The job that redoes a failed stage, and the state it starts from. */
const RETRY: Partial<Record<string, { state: CorpusVersionState; kind: string }>> = {
  scan: { state: 'scanning', kind: SCAN_JOB },
  extract: { state: 'extracting', kind: EXTRACT_JOB },
  index: { state: 'indexing', kind: INDEX_JOB },
};
/** Failures a retry cannot fix: a changed copy, clamd's limit, a PDF the extraction refuses (as DOC-D3, DOC-D9). */
const FINAL_FAILURES = new Set(['integrity_mismatch', 'object_missing', 'scan_limit_exceeded', 'extraction_limits']);
const isFinal = (code: string | null) => code !== null && (FINAL_FAILURES.has(code) || /^pdf_/.test(code));
const retryable = (v: Pick<VersionRow, 'state' | 'failed_stage' | 'failure_code'>) =>
  v.state === 'failed' && v.failed_stage !== null && RETRY[v.failed_stage] !== undefined && !isFinal(v.failure_code);

/** A refused AI call as the index job's code and whether the job tries again by itself (as DOC-D9). */
function indexFailure(error: AiError): JobError {
  switch (error.code) {
    case 'rejected_route':
      return new JobError('indexing_unavailable', false);
    case 'unavailable':
    case 'record_failed':
      return new JobError('indexing_unavailable', true);
    case 'budget_exhausted':
      return new JobError('ai_budget_exhausted', false);
    default:
      return new JobError('indexing_failed', false);
  }
}

/** Versions whose text is in knowledge: the ones a release may include (CRP-D4). */
const HAS_TEXT: readonly CorpusVersionState[] = ['indexing', 'indexed'];
const hasText = (v: VersionRow) => v.content_sha256 !== null && v.state !== 'requires_ocr' && v.state !== 'rejected' && (HAS_TEXT.includes(v.state as CorpusVersionState) || (v.state === 'failed' && v.failed_stage === 'index'));

function versionView(v: VersionRow, today: string): CorpusVersionView {
  return {
    id: v.id,
    sourceId: v.source_id,
    edition: v.edition,
    language: v.language as CorpusLanguage,
    url: v.url,
    draft: v.draft,
    effectiveFrom: v.from_day,
    effectiveTo: v.to_day,
    stateToday: stateOn(datesOf(v), today),
    fileName: v.file_name,
    sizeBytes: v.size_bytes === null ? null : Number(v.size_bytes),
    sha256: v.sha256,
    state: v.state as CorpusVersionState,
    rejection: v.rejection_code === null ? null : { code: v.rejection_code, detail: v.rejection_detail },
    failure: v.failure_code === null || v.failed_stage === null ? null : { stage: v.failed_stage, code: v.failure_code },
    retryable: retryable(v),
    contentSha256: v.content_sha256,
    chunks: v.chunks,
    pagesWithoutText: v.pages_without_text,
    createdAt: v.created_at.toISOString(),
  };
}

function releaseSummary(r: ReleaseRow, items: number): ReleaseSummary {
  return {
    id: r.id,
    number: r.number,
    asOf: r.as_of_day,
    origin: r.origin as ReleaseSummary['origin'],
    status: r.status as ReleaseSummary['status'],
    manifestSha256: r.manifest_sha256,
    items,
    createdAt: r.created_at.toISOString(),
    activatedAt: iso(r.activated_at),
    retiredAt: iso(r.retired_at),
  };
}

// Calendar dates are read as text: pg would turn them into Dates at local midnight.
const view = <DB>(trx: Transaction<DB>): Kysely<CorpusDB> => (trx as unknown as Kysely<CorpusDB>).withoutPlugins().withSchema('corpus');
const versions = (db: Kysely<CorpusDB>) =>
  db.selectFrom('source_versions').selectAll().select([sql<string | null>`effective_from::text`.as('from_day'), sql<string | null>`effective_to::text`.as('to_day')]);
const releases = (db: Kysely<CorpusDB>) => db.selectFrom('releases').selectAll().select(sql<string>`as_of::text`.as('as_of_day'));

/** A hit of the active release's search, with the source, version and state it comes from. */
export interface CorpusHit extends SearchHit {
  sourceCode: string;
  sourceTitle: string;
  edition: string;
  language: string;
  state: RegulatoryState;
  licence: string;
  attribution: string;
}

/** The active release as every scope reads it (E4 records its id and manifest hash with each evaluation). */
export interface ActiveRelease {
  id: string;
  number: number;
  manifestSha256: string;
  embeddingProfile: string;
}

/** The active release, read in the caller's transaction (any scope: every scope reads the corpus); undefined if none. */
export async function activeRelease<DB>(trx: Transaction<DB>): Promise<ActiveRelease | undefined> {
  const row = await view(trx).selectFrom('releases').select(['id', 'number', 'manifest_sha256', 'embedding_profile']).where('status', '=', 'active').executeTakeFirst();
  return row && { id: row.id, number: row.number, manifestSha256: row.manifest_sha256, embeddingProfile: row.embedding_profile };
}

/**
 * Searches the active release's texts (knowledge's hybrid search over the corpus, KNW-D5), in the
 * caller's transaction and from any scope: every organization reads the corpus (CRP-D1). Only the
 * release's versions are searched, and each hit says which source, version and frozen state it comes
 * from, with its licence and attribution, which every citation carries. The query's vector, if any,
 * must come from `ai.embed` under the release's embedding profile. Undefined when no release is active.
 */
export async function searchActiveRelease<DB>(
  trx: Transaction<DB>,
  request: { query: string; vector?: readonly number[]; limit?: number },
): Promise<{ release: ActiveRelease; hits: CorpusHit[] } | undefined> {
  const release = await activeRelease(trx);
  if (!release) return undefined;
  const items = await itemsOf(view(trx), release.id);
  const hits = await search(trx, {
    scope: 'corpus',
    query: request.query,
    vector: request.vector ? { profile: release.embeddingProfile, values: request.vector } : undefined,
    sourceIds: items.map((i) => i.versionId),
    limit: request.limit,
  });
  const byVersion = new Map(items.map((i) => [i.versionId, i]));
  return {
    release,
    hits: hits.flatMap((hit) => {
      const item = byVersion.get(hit.sourceId);
      return item
        ? [{ ...hit, sourceCode: item.sourceCode, sourceTitle: item.sourceTitle, edition: item.edition, language: item.language, state: item.state, licence: item.licence, attribution: item.attribution }]
        : [];
    }),
  };
}

/** A release's items with their source and version, in the release's order (source code, version id). */
async function itemsOf(db: Kysely<CorpusDB>, releaseId: string): Promise<(Omit<ReleaseItemView, 'stateToday'> & { dates: VersionDates })[]> {
  const rows = await db
    .selectFrom('release_items as i')
    .innerJoin('source_versions as v', 'v.id', 'i.source_version_id')
    .innerJoin('sources as s', 's.id', 'i.source_id')
    .select([
      'i.source_version_id',
      'i.source_id',
      'i.state',
      's.code',
      's.title',
      's.licence',
      's.attribution',
      'v.edition',
      'v.language',
      'v.draft',
      sql<string | null>`v.effective_from::text`.as('from_day'),
      sql<string | null>`v.effective_to::text`.as('to_day'),
    ])
    .where('i.release_id', '=', releaseId)
    .orderBy('s.code')
    .orderBy('i.source_version_id')
    .execute();
  return rows.map((r) => ({
    versionId: r.source_version_id,
    sourceId: r.source_id,
    sourceCode: r.code,
    sourceTitle: r.title,
    edition: r.edition,
    language: r.language as CorpusLanguage,
    state: r.state as RegulatoryState,
    licence: r.licence as Licence,
    attribution: r.attribution,
    dates: { draft: r.draft, effectiveFrom: r.from_day, effectiveTo: r.to_day },
  }));
}

export type Corpus = ReturnType<typeof createCorpus>;

/*
 * The operator's commands run as mezq_app in withPlatform(db, operator): no organization, with the
 * platform marker, so only the corpus' tables accept their writes, and each one records its event
 * on the platform stream. Jobs run in the platform's scope without a user (withPlatform(db, null)).
 */
export function createCorpus(options: CorpusOptions) {
  const db: Kysely<CorpusDB> = schemaDb<CorpusDB>(options.pool, 'corpus');
  const { store, clamd } = options;
  const queries = options.regression ?? V1_REGRESSION;
  const queriesSha256 = regressionSha256(queries);
  const today = options.today ?? (() => dayOf(now()));
  const platform = <T>(actorUserId: string | null, fn: (trx: Trx) => Promise<T>) => withPlatform(db, actorUserId, fn);

  type Values = Record<string, string | number | boolean | null>;
  const audit = (
    trx: Trx,
    ctx: RequestContext | null,
    actor: AuditActor,
    action: (typeof actions)[keyof typeof actions],
    object: { type: string; id: string },
    values: { old?: Values; new?: Values } = {},
    reason?: string,
  ) =>
    record(trx, {
      organizationId: null,
      actor,
      action,
      object,
      oldValues: values.old ?? null,
      newValues: values.new ?? null,
      reason: reason ?? null,
      ip: ctx?.ip ?? null,
      requestId: ctx?.requestId ?? null,
    });

  /** Moves a version out of `from`, only if it is still there and, with `jobId`, still held by that job. */
  const transition = (trx: Trx, versionId: string, from: CorpusVersionState, set: UpdateObject<CorpusDB, 'source_versions'>, jobId?: string) => {
    let query = trx
      .updateTable('source_versions')
      .set({ ...set, updated_at: sql<Date>`now()` })
      .where('id', '=', versionId)
      .where('state', '=', from);
    if (jobId !== undefined) query = query.where('active_job_id', '=', jobId);
    return query.returningAll().executeTakeFirst();
  };

  /** Queues `kind` for the version and makes it the one job whose outcome counts (as DOC-D3). */
  async function startJob(trx: Trx, versionId: string, kind: string, retries: number): Promise<void> {
    const job = await enqueue(trx, { kind, idempotencyKey: `${kind}:${versionId}:${retries}`, subjectId: versionId, maxAttempts: kind === SCAN_JOB ? options.scanAttempts : undefined });
    await trx.updateTable('source_versions').set({ active_job_id: job.id }).where('id', '=', versionId).execute();
  }

  /** The version's failure on its stage, recorded once, for the job that still owns it. */
  const failVersion = (versionId: string, from: CorpusVersionState, stage: string, code: string, jobId?: string) =>
    platform(null, async (trx) => {
      const failed = await transition(trx, versionId, from, { state: 'failed', failure_code: code, failed_stage: stage }, jobId);
      if (failed) await audit(trx, null, SYSTEM, actions.versionFailed, { type: 'corpus_version', id: versionId }, { old: { state: from }, new: { state: 'failed', stage, code } });
    });

  /** The version this job may work on (it still owns it), or undefined. */
  const owned = (versionId: string, jobId: string) => platform(null, (trx) => versions(trx).where('id', '=', versionId).where('active_job_id', '=', jobId).executeTakeFirst());

  /** All of an object's bytes, at most `limit`: more is not the recorded file. */
  async function readObject(bucket: string, versionId: string, limit: number, signal: AbortSignal): Promise<Buffer | undefined> {
    const object = await store.get(bucket, versionId, { signal });
    if (!object) return undefined;
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = object.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) throw new JobError('integrity_mismatch', false);
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks);
  }

  const matches = (bytes: Buffer, v: VersionRow) => bytes.length === Number(v.size_bytes) && createHash('sha256').update(bytes).digest('hex') === v.sha256;

  /** The scan's outcome for the job that owns the version: clean (promoted, extraction queued) or rejected. */
  async function settleScan(versionId: string, jobId: string, outcome: { clean: true } | { clean: false; code: string; detail?: string }): Promise<void> {
    const recorded = await platform(null, async (trx) => {
      const object = { type: 'corpus_version', id: versionId };
      if (outcome.clean) {
        const moved = await transition(trx, versionId, 'scanning', { state: 'extracting', promoted_at: sql<Date>`now()` }, jobId);
        if (!moved) return false;
        await startJob(trx, versionId, EXTRACT_JOB, moved.retries);
        await audit(trx, null, SYSTEM, actions.versionScanned, object, { old: { state: 'scanning' }, new: { state: 'extracting', sha256: moved.sha256 } });
      } else {
        const moved = await transition(trx, versionId, 'scanning', { state: 'rejected', rejection_code: outcome.code, rejection_detail: outcome.detail ?? null }, jobId);
        if (!moved) return false;
        await audit(trx, null, SYSTEM, actions.versionScanned, object, { old: { state: 'scanning' }, new: { state: 'rejected', code: outcome.code, detail: outcome.detail ?? null } });
      }
      return true;
    });
    if (recorded) await store.delete(QUARANTINE_BUCKET, versionId);
  }

  /** The scan job: hash again, clamd, the structural check (kernel, DOC-D8), then promotion of those very bytes. */
  async function runScan(versionId: string, jobId: string, signal: AbortSignal): Promise<void> {
    const version = await platform(null, (trx) => versions(trx).where('id', '=', versionId).executeTakeFirst());
    if (!version) return;
    if (version.state !== 'scanning') {
      if (version.state !== 'failed') await store.delete(QUARANTINE_BUCKET, versionId, { signal });
      return;
    }
    if (version.active_job_id !== jobId) return;
    const bytes = await readObject(QUARANTINE_BUCKET, versionId, Number(version.size_bytes), signal);
    if (!bytes) throw new JobError('object_missing', false);
    if (!matches(bytes, version)) throw new JobError('integrity_mismatch', false);
    let verdict;
    try {
      verdict = await scan(clamd, bytes);
    } catch (error) {
      if (error instanceof ScanError) throw new JobError(error.code, error.code === 'scan_unavailable' || error.code === 'scan_incomplete');
      throw error;
    }
    if (!verdict.clean) return settleScan(versionId, jobId, { clean: false, code: 'malware', detail: verdict.signature });
    let refusal: string | undefined;
    try {
      refusal = await structuralCheck('pdf', bytes, signal);
    } catch (error) {
      if (error instanceof IsolateError) throw new JobError(error.code, true);
      throw error;
    }
    if (refusal) return settleScan(versionId, jobId, { clean: false, code: refusal });
    await store.put(CORPUS_BUCKET, versionId, bytes, { size: bytes.length, signal });
    await settleScan(versionId, jobId, { clean: true });
  }

  /**
   * The extraction job: the clean PDF, verified by its hash, is extracted by knowledge with the
   * source's anchor profile (KNW-D2, KNW-D3), and, in one transaction with the version's next state,
   * its text and chunks are stored in the corpus' tables and the index job queued.
   */
  async function runExtract(versionId: string, jobId: string, signal: AbortSignal): Promise<void> {
    const version = await owned(versionId, jobId);
    if (version?.state !== 'extracting') return;
    const source = await platform(null, (trx) => trx.selectFrom('sources').selectAll().where('id', '=', version.source_id).executeTakeFirstOrThrow());
    let bytes: Buffer | undefined;
    try {
      bytes = await readObject(CORPUS_BUCKET, versionId, Number(version.size_bytes), signal);
    } catch (error) {
      if (error instanceof JobError || signal.aborted) throw error;
      throw new JobError('extraction_unavailable', true);
    }
    if (!bytes) throw new JobError('object_missing', false);
    if (!matches(bytes, version)) throw new JobError('integrity_mismatch', false);

    let extraction: Extraction;
    try {
      const profile = source.anchor_profile as CorpusAnchorProfile;
      extraction = await (options.extraction ?? ((b, p, s) => extractText(b, 'pdf', p, s)))(bytes, profile, signal);
    } catch (error) {
      if (error instanceof ExtractionError && error.activeContent) {
        await platform(null, async (trx) => {
          const rejected = await transition(trx, versionId, 'extracting', { state: 'rejected', rejection_code: error.code }, jobId);
          if (rejected) await audit(trx, null, SYSTEM, actions.versionExtracted, { type: 'corpus_version', id: versionId }, { old: { state: 'extracting' }, new: { state: 'rejected', code: error.code } });
        });
        return;
      }
      if (error instanceof ExtractionError) return failVersion(versionId, 'extracting', 'extract', error.code, jobId);
      if (signal.aborted) throw error;
      throw new JobError('extraction_unavailable', true);
    }

    await platform(null, async (trx) => {
      // Still this job's, locked until the text and the state commit together.
      const current = await trx.selectFrom('source_versions').select(['state', 'active_job_id', 'retries']).where('id', '=', versionId).forUpdate().executeTakeFirst();
      if (current?.state !== 'extracting' || current.active_job_id !== jobId) return;
      const ref = { kind: SOURCE_KIND, id: versionId };
      const stored = await ingest(trx, { scope: 'corpus', source: ref, title: source.title, extraction });
      const text = await textOf(trx, 'corpus', ref);
      const next: CorpusVersionState = extraction.status === 'requires_ocr' ? 'requires_ocr' : 'indexing';
      await transition(trx, versionId, 'extracting', { state: next, content_sha256: text?.contentSha256 ?? null, chunks: stored.chunks, pages_without_text: extraction.pagesWithoutText.length }, jobId);
      if (next === 'indexing') await startJob(trx, versionId, INDEX_JOB, current.retries);
      await audit(trx, null, SYSTEM, actions.versionExtracted, { type: 'corpus_version', id: versionId }, {
        old: { state: 'extracting' },
        new: { state: next, text: extraction.status, chunks: stored.chunks, pages_without_text: extraction.pagesWithoutText.length, content_sha256: text?.contentSha256 ?? null },
      });
    });
  }

  /**
   * The index job: the chunks still without a vector are embedded by ai in batches on the platform's
   * budget, each batch stored as it arrives, so a retried job goes on where it stopped. Without an AI
   * gateway, or with a route that cannot be verified (AI-D2), it fails visibly (`indexing_unavailable`).
   */
  async function runIndex(versionId: string, jobId: string, signal: AbortSignal): Promise<void> {
    const version = await owned(versionId, jobId);
    if (version?.state !== 'indexing') return;
    const ref = { kind: SOURCE_KIND, id: versionId };
    for (;;) {
      const pending = await platform(null, (trx) => pendingEmbeddings(trx, { scope: 'corpus', source: ref, profile: EMBEDDING_PROFILE, limit: MAX_EMBED_BATCH }));
      if (pending.length === 0) break;
      if (!options.ai) throw new JobError('indexing_unavailable', false);
      signal.throwIfAborted();
      let vectors: number[][];
      try {
        ({ vectors } = await options.ai.embed({ organizationId: null, profile: EMBEDDING_PROFILE, purpose: 'document', texts: pending.map((p) => p.text), consumer: 'corpus.index', signal }));
      } catch (error) {
        if (error instanceof AiError) throw indexFailure(error);
        throw error;
      }
      await platform(null, (trx) => storeEmbeddings(trx, { scope: 'corpus', profile: EMBEDDING_PROFILE, vectors: pending.map((p, i) => ({ chunkId: p.chunkId, values: vectors[i] as number[] })) }));
    }
    await platform(null, async (trx) => {
      const moved = await transition(trx, versionId, 'indexing', { state: 'indexed' }, jobId);
      if (moved) await audit(trx, null, SYSTEM, actions.versionIndexed, { type: 'corpus_version', id: versionId }, { old: { state: 'indexing' }, new: { state: 'indexed', profile: EMBEDDING_PROFILE, chunks: moved.chunks } });
    });
  }

  const kind = (run: (versionId: string, jobId: string, signal: AbortSignal) => Promise<void>, stage: string, from: readonly CorpusVersionState[]): JobKind => ({
    async run(job, signal) {
      if (job.subjectId) await run(job.subjectId, job.id, signal);
    },
    // Attempts spent, a definitive failure or a last lease that expired: the version shows it (only
    // for the job that still owns it), and «Retry» starts the stage again.
    async onFailure(job) {
      if (!job.subjectId) return;
      for (const state of from) await failVersion(job.subjectId, state, stage, job.code, job.id);
    },
  });

  // ----- Releases -----

  /** The items a release of these versions would have on `day`, or why it cannot be built. */
  async function itemsFor(trx: Trx, versionIds: readonly string[], day: string) {
    const rows = await versions(trx).where('id', 'in', [...versionIds]).execute();
    if (rows.length !== new Set(versionIds).size) return 'not_found' as const;
    if (!rows.every(hasText)) return 'not_ready' as const;
    const sources = await trx.selectFrom('sources').selectAll().where('id', 'in', [...new Set(rows.map((r) => r.source_id))]).execute();
    const items: ManifestItem[] = rows.map((v) => {
      const s = sources.find((x) => x.id === v.source_id) as SourceRow;
      return {
        source: { code: s.code, title: s.title, publisher: s.publisher, licence: s.licence, attribution: s.attribution, anchorProfile: s.anchor_profile },
        version: {
          id: v.id,
          edition: v.edition,
          language: v.language,
          url: v.url,
          ...datesOf(v),
          sha256: v.sha256 as string,
          contentSha256: v.content_sha256 as string,
          chunks: v.chunks as number,
        },
        state: stateOn(datesOf(v), day),
      };
    });
    const seen = new Set(items.map((i) => `${i.source.code}:${i.state}`));
    if (seen.size !== items.length) return 'duplicate_state' as const;
    return { items, sourceOf: new Map(rows.map((v) => [v.id, v.source_id])) };
  }

  /** Creates a draft release of `versionIds` in their states on `day` (CRP-D4), audited; the caller's scope writes. */
  async function createRelease(trx: Trx, input: { versionIds: readonly string[]; day: string; origin: 'operator' | 'date_change'; actor: AuditActor; ctx: RequestContext | null }) {
    const built = await itemsFor(trx, input.versionIds, input.day);
    if (typeof built === 'string') return built;
    const { manifest, sha256 } = manifestOf({ asOf: input.day, embeddingProfile: EMBEDDING_PROFILE, pipelineVersion: PIPELINE_VERSION, items: built.items });
    // One release at a time takes the next number.
    await sql`select pg_advisory_xact_lock(hashtextextended('corpus.releases', 0))`.execute(trx);
    if (input.origin === 'date_change') {
      const same = await trx.selectFrom('releases').select('id').where('manifest_sha256', '=', sha256).where('status', '=', 'draft').executeTakeFirst();
      if (same) return { id: same.id, created: false };
    }
    const { n } = await trx.selectFrom('releases').select((eb) => eb.fn.max('number').as('n')).executeTakeFirstOrThrow();
    const id = randomUUID();
    const number = (n ?? 0) + 1;
    await trx
      .insertInto('releases')
      .values({ id, number, as_of: input.day, origin: input.origin, embedding_profile: EMBEDDING_PROFILE, pipeline_version: PIPELINE_VERSION, manifest: JSON.stringify(manifest), manifest_sha256: sha256, created_by: input.actor.userId })
      .execute();
    await trx
      .insertInto('release_items')
      .values(built.items.map((i) => ({ release_id: id, source_version_id: i.version.id, source_id: built.sourceOf.get(i.version.id) as string, state: i.state })))
      .execute();
    await audit(trx, input.ctx, input.actor, actions.releaseCreated, { type: 'corpus_release', id }, {
      new: { number, as_of: input.day, origin: input.origin, items: built.items.length, manifest_sha256: sha256 },
    });
    return { id, created: true };
  }

  /** The items of a release whose frozen state no longer is what their dates give on `day` (CRP-D5). */
  const drifted = (items: Awaited<ReturnType<typeof itemsOf>>, day: string) => items.filter((i) => stateOn(i.dates, day) !== i.state);

  /** Queues the date check of the active release for the next day one of its states changes, if any. */
  async function scheduleDateCheck(trx: Trx, releaseId: string, from: string): Promise<void> {
    const next = nextChange((await itemsOf(trx, releaseId)).map((i) => i.dates), from);
    if (next) await enqueue(trx, { kind: DATE_CHECK_JOB, idempotencyKey: `${DATE_CHECK_JOB}:${releaseId}:${next}`, subjectId: releaseId, runAfter: new Date(`${next}T00:00:00Z`) });
  }

  /**
   * When the active release's frozen states no longer hold today (a date passed or was corrected),
   * nothing in it changes: a warning goes to the platform stream and a draft release of the same
   * versions in today's states is made, once, for the operator to check and activate (CRP-D5). Two
   * versions of a source in the same state today make no release; the warning says so.
   */
  async function checkActiveRelease(trx: Trx, actor: AuditActor, ctx: RequestContext | null): Promise<void> {
    const active = await trx.selectFrom('releases').select('id').where('status', '=', 'active').executeTakeFirst();
    if (!active) return;
    const day = today();
    const items = await itemsOf(trx, active.id);
    const stale = drifted(items, day);
    if (stale.length > 0) {
      const made = await createRelease(trx, { versionIds: items.map((i) => i.versionId), day, origin: 'date_change', actor: SYSTEM, ctx });
      const created = typeof made === 'object' && made.created;
      // The warning is recorded once per draft it produced (or per conflict and day).
      if (typeof made === 'string' || created) {
        await audit(trx, ctx, actor, actions.releaseOutdated, { type: 'corpus_release', id: active.id }, {
          new: { day, outdated: stale.length, draft_release_id: typeof made === 'object' ? made.id : null, conflict: typeof made === 'string' ? made : null },
        });
      }
    }
    await scheduleDateCheck(trx, active.id, day);
  }

  async function releaseDetailOf(trx: Trx, release: ReleaseRow): Promise<ReleaseDetail> {
    const day = today();
    const items = await itemsOf(trx, release.id);
    const missing = await missingEmbeddings(trx, { scope: 'corpus', kind: SOURCE_KIND, sourceIds: items.map((i) => i.versionId), profile: release.embedding_profile });
    const run = await trx.selectFrom('regression_runs').selectAll().where('release_id', '=', release.id).orderBy('ran_at', 'desc').orderBy('id').executeTakeFirst();
    const lastRegression = run ? regressionView(run, items) : null;
    const blockers: ActivationBlocker[] = [];
    if (release.status === 'draft') {
      if (!lastRegression?.current) blockers.push('regression_missing');
      else if (!lastRegression.passed) blockers.push('regression_failed');
      if (missing > 0) blockers.push('embeddings_missing');
      if (drifted(items, day).length > 0) blockers.push('states_outdated');
    }
    return {
      ...releaseSummary(release, items.length),
      embeddingProfile: release.embedding_profile,
      pipelineVersion: release.pipeline_version,
      itemsDetail: items.map(({ dates, ...i }) => ({ ...i, stateToday: stateOn(dates, day) })),
      missingEmbeddings: missing,
      lastRegression,
      blockers,
    };
  }

  function regressionView(run: Selectable<CorpusDB['regression_runs']>, items: readonly { sourceCode: string }[]): RegressionRunView {
    const results = run.results as RegressionRunView['results'];
    const asked = new Set(results.map((r) => r.source));
    return {
      id: run.id,
      passed: run.passed,
      regressionSha256: run.regression_sha256,
      current: run.regression_sha256 === queriesSha256,
      ranAt: run.ran_at.toISOString(),
      uncovered: [...new Set(items.map((i) => i.sourceCode))].filter((code) => !asked.has(code)).sort(),
      results,
    };
  }

  return {
    // ----- Commands of the operator (ORG-D8), on the platform stream -----

    /** A new source; its code is unique and its licence is its publisher's (CRP-D2). */
    async createSource(actor: Actor, input: CreateSourceRequest, ctx: RequestContext): Promise<{ id: string } | 'code_taken'> {
      return platform(actor.userId, async (trx) => {
        const id = randomUUID();
        const inserted = await trx
          .insertInto('sources')
          .values({ id, code: input.code, title: input.title, publisher: input.publisher, licence: input.licence, attribution: input.attribution, anchor_profile: input.anchorProfile, created_by: actor.userId })
          .onConflict((oc) => oc.column('code').doNothing())
          .returning('id')
          .executeTakeFirst();
        if (!inserted) return 'code_taken';
        await audit(trx, ctx, actor, actions.sourceCreated, { type: 'corpus_source', id }, {
          new: { code: input.code, title: input.title, publisher: input.publisher, licence: input.licence, anchor_profile: input.anchorProfile },
        });
        return { id };
      });
    },

    /** A new version of a source, waiting for its PDF (CRP-D3); one per edition and language. */
    async createVersion(actor: Actor, sourceId: string, input: CreateVersionRequest, ctx: RequestContext): Promise<{ id: string } | 'not_found' | 'version_exists'> {
      return platform(actor.userId, async (trx) => {
        const source = await trx.selectFrom('sources').select('id').where('id', '=', sourceId).executeTakeFirst();
        if (!source) return 'not_found';
        const id = randomUUID();
        const inserted = await trx
          .insertInto('source_versions')
          .values({
            id,
            source_id: sourceId,
            edition: input.edition,
            language: input.language,
            url: input.url,
            draft: input.draft,
            effective_from: input.draft ? null : input.effectiveFrom,
            effective_to: input.draft ? null : input.effectiveTo,
            created_by: actor.userId,
          })
          .onConflict((oc) => oc.columns(['source_id', 'edition', 'language']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (!inserted) return 'version_exists';
        await audit(trx, ctx, actor, actions.versionCreated, { type: 'corpus_version', id }, {
          new: { source_id: sourceId, edition: input.edition, language: input.language, url: input.url, draft: input.draft, effective_from: input.draft ? null : input.effectiveFrom, effective_to: input.draft ? null : input.effectiveTo },
        });
        return { id };
      });
    },

    /**
     * The version's PDF, once (CRP-D3): counted (at most 50 MiB), hashed and sniffed as it arrives,
     * then stored in quarantine and the scan queued, in the transaction that holds the version, so a
     * second upload finds it no longer waiting (`conflict`). The operator downloads it from the
     * official URL; the server never fetches anything.
     */
    async receiveFile(
      actor: Actor,
      versionId: string,
      fileName: string,
      body: ReadableStream<Uint8Array> | null,
      ctx: RequestContext,
    ): Promise<'done' | 'not_found' | 'conflict' | 'unsupported_format' | 'file_too_large' | 'upload_interrupted' | 'storage_unavailable'> {
      if (!body) return 'upload_interrupted';
      const hash = createHash('sha256');
      const parts: Uint8Array[] = [];
      let size = 0;
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > MAX_CORPUS_FILE_BYTES) return 'file_too_large';
          hash.update(value);
          parts.push(value);
        }
      } catch {
        return 'upload_interrupted';
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      const bytes = Buffer.concat(parts);
      if (bytes.length === 0 || sniff(bytes.subarray(0, Math.min(SNIFF_BYTES, bytes.length))) !== 'pdf') return 'unsupported_format';
      const sha256 = hash.digest('hex');
      return platform(actor.userId, async (trx) => {
        const version = await trx.selectFrom('source_versions').select(['state', 'source_id']).where('id', '=', versionId).forUpdate().executeTakeFirst();
        if (!version) return 'not_found';
        if (version.state !== 'awaiting_file') return 'conflict';
        try {
          await store.put(QUARANTINE_BUCKET, versionId, bytes, { size: bytes.length, signal: AbortSignal.timeout(5 * 60_000) });
        } catch (error) {
          if (error instanceof StorageError) return 'storage_unavailable';
          return 'upload_interrupted';
        }
        await transition(trx, versionId, 'awaiting_file', { state: 'scanning', file_name: fileName, size_bytes: bytes.length, sha256 });
        await startJob(trx, versionId, SCAN_JOB, 0);
        await audit(trx, ctx, actor, actions.versionUploaded, { type: 'corpus_version', id: versionId }, { new: { file_name: fileName, size_bytes: bytes.length, sha256 } });
        return 'done';
      });
    },

    /** «Retry»: queues the failed stage again for a version a retry can help, audited. */
    async retryVersion(actor: Actor, versionId: string, ctx: RequestContext): Promise<'done' | 'not_found' | 'not_retryable'> {
      return platform(actor.userId, async (trx) => {
        const version = await versions(trx).where('id', '=', versionId).forUpdate().executeTakeFirst();
        if (!version) return 'not_found';
        const redo = retryable(version) ? RETRY[version.failed_stage as string] : undefined;
        if (!redo) return 'not_retryable';
        const retries = version.retries + 1;
        await transition(trx, versionId, 'failed', { state: redo.state, failure_code: null, failed_stage: null, retries });
        await startJob(trx, versionId, redo.kind, retries);
        await audit(trx, ctx, actor, actions.versionRetried, { type: 'corpus_version', id: versionId }, {
          old: { state: 'failed', stage: version.failed_stage, code: version.failure_code },
          new: { state: redo.state, retries },
        });
        return 'done';
      });
    },

    /**
     * Corrects when a version applies, with a reason (CRP-D5). Releases keep the states they froze: if
     * the active one no longer holds today, the warning and a new draft release follow at once.
     */
    async changeDates(actor: Actor, versionId: string, dates: VersionDates, reason: string, ctx: RequestContext): Promise<'done' | 'unchanged' | 'not_found'> {
      return platform(actor.userId, async (trx) => {
        const version = await versions(trx).where('id', '=', versionId).forUpdate().executeTakeFirst();
        if (!version) return 'not_found';
        const next = dates.draft ? { draft: true, effectiveFrom: null, effectiveTo: null } : dates;
        const before = datesOf(version);
        if (before.draft === next.draft && before.effectiveFrom === next.effectiveFrom && before.effectiveTo === next.effectiveTo) return 'unchanged';
        await trx
          .updateTable('source_versions')
          .set({ draft: next.draft, effective_from: next.effectiveFrom, effective_to: next.effectiveTo, updated_at: sql<Date>`now()` })
          .where('id', '=', versionId)
          .execute();
        await checkActiveRelease(trx, actor, ctx);
        // Last, as its own event: record() holds the platform stream's head until commit (AUD-D2).
        await audit(
          trx,
          ctx,
          actor,
          actions.versionDatesChanged,
          { type: 'corpus_version', id: versionId },
          { old: { draft: before.draft, effective_from: before.effectiveFrom, effective_to: before.effectiveTo }, new: { draft: next.draft, effective_from: next.effectiveFrom, effective_to: next.effectiveTo } },
          reason,
        );
        return 'done';
      });
    },

    /** A draft release of these versions in their states on `asOf` (today by default), audited (CRP-D4). */
    async buildRelease(actor: Actor, input: { versionIds: readonly string[]; asOf?: string }, ctx: RequestContext): Promise<{ id: string } | 'not_found' | 'not_ready' | 'duplicate_state'> {
      return platform(actor.userId, async (trx) => {
        const made = await createRelease(trx, { versionIds: input.versionIds, day: input.asOf ?? today(), origin: 'operator', actor, ctx });
        return typeof made === 'string' ? made : { id: made.id };
      });
    },

    /**
     * Runs the retrieval regression on a release (CRP-D6): every query of its sources is embedded in one
     * call (platform budget) and searched in the release's texts; each must find its anchor within the
     * first TOP_K hits, and every source of the release needs a query. The run is recorded, passed or not.
     */
    async runRegression(actor: Actor, releaseId: string, ctx: RequestContext): Promise<RegressionRunView | 'not_found' | 'regression_unavailable'> {
      const found = await platform(actor.userId, async (trx) => {
        const release = await releases(trx).where('id', '=', releaseId).executeTakeFirst();
        return release && { release, items: await itemsOf(trx, releaseId) };
      });
      if (!found) return 'not_found';
      const codes = new Set(found.items.map((i) => i.sourceCode));
      const asked = queries.filter((q) => codes.has(q.source));
      if (!options.ai) return 'regression_unavailable';
      let vectors: number[][] = [];
      if (asked.length > 0) {
        try {
          ({ vectors } = await options.ai.embed({ organizationId: null, profile: found.release.embedding_profile as EmbeddingProfileId, purpose: 'query', texts: asked.map((q) => q.query), consumer: 'corpus.regression' }));
        } catch (error) {
          if (error instanceof AiError) return 'regression_unavailable';
          throw error;
        }
      }
      return platform(actor.userId, async (trx) => {
        const versionIds = found.items.map((i) => i.versionId);
        const codeOf = new Map(found.items.map((i) => [i.versionId, i.sourceCode]));
        const results: RegressionRunView['results'] = [];
        for (const [index, q] of asked.entries()) {
          const hits = await search(trx, { scope: 'corpus', query: q.query, vector: { profile: found.release.embedding_profile, values: vectors[index] as number[] }, sourceIds: versionIds, limit: TOP_K });
          const at = hits.findIndex((h) => codeOf.get(h.sourceId) === q.source && hasAnchor(h, q.anchor));
          results.push({ source: q.source, query: q.query, anchor: q.anchor, rank: at < 0 ? null : at + 1 });
        }
        const covered = [...codes].every((code) => asked.some((q) => q.source === code));
        const passed = covered && results.every((r) => r.rank !== null);
        const run = { id: randomUUID(), release_id: releaseId, regression_sha256: queriesSha256, embedding_profile: found.release.embedding_profile, passed, results: JSON.stringify(results), ran_by: actor.userId };
        await trx.insertInto('regression_runs').values(run).execute();
        await audit(trx, ctx, actor, actions.releaseRegressionRun, { type: 'corpus_release', id: releaseId }, {
          new: { run_id: run.id, passed, queries: results.length, failed: results.filter((r) => r.rank === null).length, regression_sha256: queriesSha256 },
        });
        const stored = await trx.selectFrom('regression_runs').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow();
        return regressionView(stored, found.items);
      });
    },

    /**
     * Activates a draft release, with a reason, on the platform stream (CRP-D6): only once the query
     * set in force passed on it, every chunk of its versions has its vector, and its frozen states
     * still hold today. The active one is retired in the same transaction; the release is then the one
     * every evaluation searches, and the next date check is queued.
     */
    async activateRelease(actor: Actor, releaseId: string, reason: string, ctx: RequestContext): Promise<'done' | 'not_found' | 'not_draft' | ActivationBlocker> {
      return platform(actor.userId, async (trx) => {
        await sql`select pg_advisory_xact_lock(hashtextextended('corpus.releases', 0))`.execute(trx);
        const release = await releases(trx).where('id', '=', releaseId).forUpdate().executeTakeFirst();
        if (!release) return 'not_found';
        if (release.status !== 'draft') return 'not_draft';
        const detail = await releaseDetailOf(trx, release);
        const [blocker] = detail.blockers;
        if (blocker) return blocker;
        const previous = await trx
          .updateTable('releases')
          .set({ status: 'retired', retired_at: sql<Date>`now()` })
          .where('status', '=', 'active')
          .returning(['id', 'number', 'manifest_sha256'])
          .executeTakeFirst();
        await trx.updateTable('releases').set({ status: 'active', activated_at: sql<Date>`now()`, activated_by: actor.userId }).where('id', '=', releaseId).execute();
        await scheduleDateCheck(trx, releaseId, today());
        await audit(
          trx,
          ctx,
          actor,
          actions.releaseActivated,
          { type: 'corpus_release', id: releaseId },
          {
            old: { active_release_id: previous?.id ?? null, number: previous?.number ?? null, manifest_sha256: previous?.manifest_sha256 ?? null },
            new: { active_release_id: releaseId, number: release.number, manifest_sha256: release.manifest_sha256, regression_run_id: detail.lastRegression?.id ?? null },
          },
          reason,
        );
        return 'done';
      });
    },

    // ----- Reads of the console -----

    /** Every source with its versions (newest first), and every release (newest first): a few dozen of each. */
    async overview(actorUserId: string): Promise<CorpusOverview> {
      return platform(actorUserId, async (trx) => {
        const day = today();
        const sources = await trx.selectFrom('sources').selectAll().orderBy('code').execute();
        const rows = await versions(trx).orderBy('created_at', 'desc').orderBy('id').execute();
        const all = await releases(trx).orderBy('number', 'desc').execute();
        const counts = await trx.selectFrom('release_items').select(['release_id', (eb) => eb.fn.countAll<string>().as('n')]).groupBy('release_id').execute();
        return {
          sources: sources.map(
            (s): CorpusSourceView => ({
              id: s.id,
              code: s.code,
              title: s.title,
              publisher: s.publisher as Publisher,
              licence: s.licence as Licence,
              attribution: s.attribution,
              anchorProfile: s.anchor_profile as CorpusAnchorProfile,
              createdAt: s.created_at.toISOString(),
              versions: rows.filter((v) => v.source_id === s.id).map((v) => versionView(v, day)),
            }),
          ),
          releases: all.map((r) => releaseSummary(r, Number(counts.find((c) => c.release_id === r.id)?.n ?? 0))),
        };
      });
    },

    /** One release with its items, the vectors it lacks, its last regression run and what blocks its activation. */
    async releaseDetail(actorUserId: string, releaseId: string): Promise<ReleaseDetail | undefined> {
      return platform(actorUserId, async (trx) => {
        const release = await releases(trx).where('id', '=', releaseId).executeTakeFirst();
        return release && releaseDetailOf(trx, release);
      });
    },

    // ----- Jobs -----

    jobKinds(): Record<string, JobKind> {
      return {
        [SCAN_JOB]: {
          ...kind(runScan, 'scan', ['scanning']),
          async onFailure(job) {
            // The quarantine stays for «Retry» (as DOC-D3).
            if (job.subjectId) await failVersion(job.subjectId, 'scanning', 'scan', job.code, job.id);
          },
        },
        [EXTRACT_JOB]: kind(runExtract, 'extract', ['extracting']),
        [INDEX_JOB]: kind(runIndex, 'index', ['indexing']),
        [DATE_CHECK_JOB]: {
          async run() {
            await platform(null, (trx) => checkActiveRelease(trx, SYSTEM, null));
          },
          // A check that keeps failing: the next activation, date correction or console read shows the drift anyway.
          async onFailure() {},
        },
      };
    },
  };
}