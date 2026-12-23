import { createHash, randomUUID } from 'node:crypto';
import {
  MAX_CORPUS_FILE_BYTES,
  type ActivationBlocker,
  type CorpusAlert,
  type CorpusAnchorProfile,
  type CorpusLanguage,
  type CorpusSourceView,
  type CorpusVersionState,
  type CorpusVersionView,
  type CreateSourceRequest,
  type CreateVersionRequest,
  type Licence,
  type Publisher,
  type ReadyVersion,
  type RegressionRunView,
  type RegulatoryState,
  type ReleaseDetail,
  type ReleaseItemView,
  type ReleaseSummary,
} from '@mezq/contracts/corpus';
import type { Page } from '@mezq/contracts/orgs';
import { sql, type Kysely, type Selectable, type Transaction, type UpdateObject } from 'kysely';
import type pg from 'pg';
import { now } from '../../kernel/clock.ts';
import type { DB as CorpusDB, Releases, Sources, SourceVersions } from '../../kernel/db/types/corpus.ts';
import { schemaDb } from '../../kernel/db.ts';
import { SNIFF_BYTES, sniff } from '../../kernel/files.ts';
import { structuralCheck } from '../../kernel/inspect.ts';
import { IsolateError } from '../../kernel/isolate.ts';
import { enqueue, HOUR_OF_ATTEMPTS } from '../../kernel/jobs/queue.ts';
import { JobError, type JobKind } from '../../kernel/jobs/worker.ts';
import { scan, ScanError, type ClamdConfig } from '../../kernel/scan.ts';
import { StorageError, type ObjectStore } from '../../kernel/storage.ts';
import { withPlatform } from '../../kernel/tenant.ts';
import { AiError, MAX_EMBED_BATCH, type Ai, type EmbeddingProfileId } from '../ai/index.ts';
import { record, type AuditActor } from '../audit/index.ts';
import { operatorMayAct, type RequestContext } from '../identity/index.ts';
import {
  CorpusTextExists,
  ExtractionError,
  extractText,
  ingest,
  missingEmbeddings,
  pendingEmbeddings,
  search,
  storeEmbeddings,
  textOf,
  type AnchorProfile,
  type Extraction,
  type SearchHit,
} from '../knowledge/index.ts';
import { actions } from './actions.ts';
import { hasAnchor, regressionSha256, TOP_K, V1_REGRESSION, type RegressionQuery } from './regression.ts';
import { dayOf, manifestOf, nextChange, sameRelease, startOfDay, stateOn, type Manifest, type ManifestItem, type VersionDates } from './rules.ts';

/** A version's PDF until scanned clean (CRP-D3); nothing ever reads or serves it from here. */
export const QUARANTINE_BUCKET = 'corpus-quarantine';
/** One quarantine key per upload attempt: an attempt writes and removes only its own (CRP-D3). */
export const quarantineKey = (versionId: string, uploadToken: string) => `${versionId}/${uploadToken}`;
/** Clean PDFs of the corpus' versions. */
export const CORPUS_BUCKET = 'corpus';
/** How a version is named as a source of knowledge (KNW-D1). */
export const SOURCE_KIND = 'corpus_version';
/** The embedding profile the corpus is indexed with; a release records it, and searches it with it. */
export const EMBEDDING_PROFILE: EmbeddingProfileId = 'embedding-titan-v2-1024';

export const SCAN_JOB = 'corpus.scan';
export const EXTRACT_JOB = 'corpus.extract';
export const INDEX_JOB = 'corpus.index';
/** Removes the quarantined bytes of upload attempts that no longer count (CRP-D3). */
export const UPLOAD_CLEANUP_JOB = 'corpus.upload_cleanup';
/** Checks, on the day a frozen state stops holding, whether the active release is outdated (CRP-D5). */
export const DATE_CHECK_JOB = 'corpus.date_check';

/** Longest receipt of a PDF, below the 5 minutes at which the edge cuts a request (as DOC-D2); a reservation older than RECEIVE_STALE_MS may be taken over (CRP-D3). */
export const RECEIVE_TIMEOUT_MS = 4.5 * 60_000;
export const RECEIVE_STALE_MS = 15 * 60_000;
/** An attempt's cleanup is due once its reservation could have gone stale, with a minute to spare. */
const CLEANUP_AFTER_MS = RECEIVE_STALE_MS + 60_000;
/** When a date check or an upload cleanup failed for good, the next one is due this much later (CRP-D5). */
export const DATE_CHECK_RETRY_MS = 60 * 60_000;
const MAX_PAGE = 100;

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
  /** For tests: the Brussels day it is. */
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
const ref = (versionId: string) => ({ kind: SOURCE_KIND, id: versionId });

/**
 * The one lock of the corpus' releases (CRP-D5): building one, activating one, correcting a date and
 * the date check take it before they read anything, so none of them decides on a state another is
 * changing.
 */
const lockReleases = (trx: Trx) => sql`select pg_advisory_xact_lock(hashtextextended('corpus.releases', 0))`.execute(trx);

/** The job that redoes a failed stage, and the state it starts from. */
const RETRY: Partial<Record<string, { state: CorpusVersionState; kind: string }>> = {
  scan: { state: 'scanning', kind: SCAN_JOB },
  extract: { state: 'extracting', kind: EXTRACT_JOB },
  index: { state: 'indexing', kind: INDEX_JOB },
};
/**
 * Failures a retry cannot fix: a changed copy, clamd's limit, a quarantined PDF that is gone, one the
 * extraction refuses (as DOC-D3, DOC-D9), a text already there. A clean PDF that is gone may come back.
 */
const FINAL_FAILURES = new Set(['integrity_mismatch', 'scan_limit_exceeded', 'extraction_limits', 'corpus_text_exists']);
const isFinal = (stage: string, code: string | null) => code !== null && (FINAL_FAILURES.has(code) || (code === 'object_missing' && stage === 'scan') || /^pdf_/.test(code));
const retryable = (v: Pick<VersionRow, 'state' | 'failed_stage' | 'failure_code'>) =>
  v.state === 'failed' && v.failed_stage !== null && RETRY[v.failed_stage] !== undefined && !isFinal(v.failed_stage, v.failure_code);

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
const hasText = (v: VersionRow) =>
  v.content_sha256 !== null && (v.state === 'indexing' || v.state === 'indexed' || (v.state === 'failed' && v.failed_stage === 'index'));

function versionView(v: VersionRow, today: string): CorpusVersionView {
  return {
    id: v.id,
    sourceId: v.source_id,
    edition: v.edition,
    language: v.language as CorpusLanguage,
    revision: v.revision,
    url: v.url,
    draft: v.draft,
    effectiveFrom: v.from_day,
    effectiveTo: v.to_day,
    stateToday: stateOn(datesOf(v), today),
    fileName: v.file_name,
    sizeBytes: v.size_bytes === null ? null : Number(v.size_bytes),
    sha256: v.sha256,
    state: v.state as CorpusVersionState,
    receivingUntil: v.state === 'receiving' && v.receiving_since ? new Date(v.receiving_since.getTime() + RECEIVE_STALE_MS).toISOString() : null,
    rejection: v.rejection_code === null ? null : { code: v.rejection_code, detail: v.rejection_detail },
    failure: v.failure_code === null || v.failed_stage === null ? null : { stage: v.failed_stage, code: v.failure_code },
    retryable: retryable(v),
    contentSha256: v.content_sha256,
    chunks: v.chunks,
    pagesWithoutText: v.pages_without_text,
    createdAt: v.created_at.toISOString(),
  };
}

function releaseSummary(r: ReleaseRow, items: number, outdated: boolean): ReleaseSummary {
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
    outdated,
  };
}

// Calendar dates are read as text: pg would turn them into Dates at local midnight.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
 * must come from `ai.embed` under the release's embedding profile. With `states`, only the items
 * frozen in one of them are searched (an evaluation reads `current` only, decision 0016), so a hit
 * of another state never comes back; none in those states finds nothing. Undefined when no release
 * is active.
 */
export async function searchActiveRelease<DB>(
  trx: Transaction<DB>,
  request: { query: string; vector?: readonly number[]; limit?: number; states?: readonly RegulatoryState[] },
): Promise<{ release: ActiveRelease; hits: CorpusHit[] } | undefined> {
  const release = await activeRelease(trx);
  if (!release) return undefined;
  const all = await itemsOf(view(trx), release.id);
  const items = request.states === undefined ? all : all.filter((i) => request.states?.includes(i.state));
  if (items.length === 0) return { release, hits: [] };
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

type Item = Omit<ReleaseItemView, 'stateToday'> & { dates: VersionDates };

/** A release's items with their source and version, in the release's order (source code, version id). */
async function itemsOf(db: Kysely<CorpusDB>, releaseId: string): Promise<Item[]> {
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
      'v.revision',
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
    revision: r.revision,
    state: r.state as RegulatoryState,
    licence: r.licence as Licence,
    attribution: r.attribution,
    dates: { draft: r.draft, effectiveFrom: r.from_day, effectiveTo: r.to_day },
  }));
}

/** The items of a release whose frozen state no longer is what their dates give on `day` (CRP-D5). */
const drifted = (items: readonly Item[], day: string) => items.filter((i) => stateOn(i.dates, day) !== i.state);

/** Why the versions cannot make one release: missing, without text, two in one state of a source, or extracted by different pipelines. */
type PlanRefusal = 'not_found' | 'not_ready' | 'duplicate_state' | 'mixed_pipeline';

/**
 * The release `versionIds` would make on `day` (CRP-D4): each version's state, and the manifest with
 * what knowledge holds of its text (hash, pipeline version and chunks, read from the corpus' tables,
 * never assumed), or why there can be none.
 */
async function planRelease(trx: Trx, versionIds: readonly string[], day: string) {
  const rows = await versions(trx).where('id', 'in', [...versionIds]).execute();
  if (rows.length !== new Set(versionIds).size) return 'not_found' as PlanRefusal;
  if (!rows.every(hasText)) return 'not_ready' as PlanRefusal;
  const sources = await trx.selectFrom('sources').selectAll().where('id', 'in', [...new Set(rows.map((r) => r.source_id))]).execute();
  const items: ManifestItem[] = [];
  for (const v of rows) {
    const text = await textOf(trx, 'corpus', ref(v.id));
    if (!text) return 'not_ready' as PlanRefusal;
    const s = sources.find((x) => x.id === v.source_id) as SourceRow;
    items.push({
      source: { code: s.code, title: s.title, publisher: s.publisher, licence: s.licence, attribution: s.attribution, anchorProfile: s.anchor_profile },
      version: {
        id: v.id,
        edition: v.edition,
        language: v.language,
        revision: v.revision,
        url: v.url,
        ...datesOf(v),
        sha256: v.sha256 as string,
        contentSha256: text.contentSha256,
        pipelineVersion: text.pipelineVersion,
        chunks: text.chunks,
      },
      state: stateOn(datesOf(v), day),
    });
  }
  if (new Set(items.map((i) => `${i.source.code}:${i.state}`)).size !== items.length) return 'duplicate_state' as PlanRefusal;
  const pipelines = new Set(items.map((i) => i.version.pipelineVersion));
  // One pipeline per release: chunks of two pipelines anchor and cut differently (KNW-D4).
  if (pipelines.size !== 1) return 'mixed_pipeline' as PlanRefusal;
  const pipelineVersion = [...pipelines][0] as number;
  const { manifest, sha256 } = manifestOf({ asOf: day, embeddingProfile: EMBEDDING_PROFILE, pipelineVersion, items });
  return { manifest, sha256, pipelineVersion, sourceOf: new Map(rows.map((v) => [v.id, v.source_id])) };
}

/**
 * The newest draft release that already is what `plan` would make, built today or on an earlier day
 * (CRP-D5). With `madeSince`, only one the system made for a date change from then on.
 */
async function draftLike(trx: Trx, plan: { manifest: Manifest; sha256: string }, madeSince?: Date): Promise<{ id: string } | undefined> {
  let query = trx.selectFrom('releases').select(['id', 'manifest']).where('status', '=', 'draft').orderBy('number', 'desc');
  if (madeSince) query = query.where('origin', '=', 'date_change').where('created_at', '>=', madeSince);
  const drafts = await query.execute();
  return drafts.find((d) => sameRelease(d.manifest as unknown as Manifest, plan));
}

/** An upload whose reservation another attempt took while its bytes travelled. */
class AttemptTakenOver extends Error {}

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

  /** A command's transaction: `forbidden`, with nothing done, to who no longer is an operator or cannot act; otherwise their account is held to its end (IDN-D10), before any lock of the corpus. */
  const command = <T>(actor: Actor, fn: (trx: Trx) => Promise<T>) => platform(actor.userId, async (trx) => ((await operatorMayAct(trx, actor.userId)) ? fn(trx) : ('forbidden' as const)));

  type Values = Record<string, string | number | boolean | null>;
  const audit = (
    trx: Trx,
    ctx: RequestContext | null,
    actor: AuditActor,
    action: (typeof actions)[keyof typeof actions],
    object: { type: string; id: string | null },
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
    const maxAttempts = kind === SCAN_JOB ? (options.scanAttempts ?? HOUR_OF_ATTEMPTS) : kind === EXTRACT_JOB ? HOUR_OF_ATTEMPTS : undefined;
    const job = await enqueue(trx, { kind, idempotencyKey: `${kind}:${versionId}:${retries}`, subjectId: versionId, maxAttempts });
    await trx.updateTable('source_versions').set({ active_job_id: job.id }).where('id', '=', versionId).execute();
  }

  /** The version's failure on its stage, recorded once, for the job that still owns it. */
  const failVersion = (versionId: string, from: CorpusVersionState, stage: string, code: string, jobId?: string) =>
    platform(null, async (trx) => {
      const failed = await transition(trx, versionId, from, { state: 'failed', failure_code: code, failed_stage: stage }, jobId);
      if (failed) await audit(trx, null, SYSTEM, actions.versionFailed, { type: 'corpus_version', id: versionId }, { old: { state: from }, new: { state: 'failed', stage, code } });
    });

  /**
   * Removes the bytes a version no longer needs, as documents does (DOC-D3, DOC-D4): the quarantine of
   * one rejected, promoted or whose scan no retry can fix, and the clean PDF of one refused after its
   * promotion. A Storage failure propagates, so the job, and then its failure handler, tries again
   * until nothing is left.
   */
  async function cleanUpIfDone(versionId: string, signal?: AbortSignal): Promise<void> {
    const version = await platform(null, (trx) => trx.selectFrom('source_versions').select(['state', 'failed_stage', 'failure_code', 'promoted_at', 'upload_token']).where('id', '=', versionId).executeTakeFirst());
    if (!version) return;
    const failedForGood = version.state === 'failed' && version.failed_stage === 'scan' && isFinal('scan', version.failure_code);
    // At once, so both share one deadline, as documents does. Rejected is final: nothing can still need the clean PDF.
    await Promise.all([
      version.state === 'rejected' && store.delete(CORPUS_BUCKET, versionId, { signal }),
      version.upload_token && (version.promoted_at !== null || version.state === 'rejected' || failedForGood) && store.delete(QUARANTINE_BUCKET, quarantineKey(versionId, version.upload_token), { signal }),
    ]);
  }

  /** The version this job may work on (it still owns it), or undefined. */
  const owned = (versionId: string, jobId: string) => platform(null, (trx) => versions(trx).where('id', '=', versionId).where('active_job_id', '=', jobId).executeTakeFirst());

  /** Queues the cleanup of a version's upload attempts that no longer count, due at `runAfter` (CRP-D3). */
  const queueCleanup = (trx: Trx, versionId: string, key: string, runAfter: Date) =>
    enqueue(trx, { kind: UPLOAD_CLEANUP_JOB, idempotencyKey: `${UPLOAD_CLEANUP_JOB}:${versionId}:${key}`, subjectId: versionId, runAfter });

  /**
   * Removes the quarantined bytes of every upload attempt of the version that no longer counts: not the
   * one whose bytes the version recorded, nor one still receiving within its reservation. They are
   * judged in one statement that holds the version's row, so a reservation made meanwhile is either
   * seen as the live one or not seen at all, and only then marked; only marked attempts lose their key.
   * Each key goes before its row, so a Storage failure leaves the row for the next try (the job
   * retries, and its failure handler queues another).
   */
  async function cleanUpAttempts(versionId: string): Promise<void> {
    const stale = await platform(null, async (trx) => {
      await sql`
        with v as (
          select id, state, receive_token, upload_token,
            coalesce(receiving_since < now() - ${RECEIVE_STALE_MS}::int * interval '1 millisecond', false) as expired
          from corpus.source_versions where id = ${versionId} for update
        )
        update corpus.upload_attempts a set stale_at = now()
        from v
        where a.version_id = v.id and a.stale_at is null
          and a.token is distinct from v.upload_token
          and not (v.state = 'receiving' and a.token = v.receive_token and not v.expired)`.execute(trx);
      const marked = await trx.selectFrom('upload_attempts').select('token').where('version_id', '=', versionId).where('stale_at', 'is not', null).execute();
      return marked.map((a) => a.token);
    });
    for (const token of stale) {
      try {
        await store.delete(QUARANTINE_BUCKET, quarantineKey(versionId, token));
      } catch (error) {
        if (error instanceof StorageError) throw new JobError('storage_unavailable', true);
        throw error;
      }
      await platform(null, (trx) => trx.deleteFrom('upload_attempts').where('version_id', '=', versionId).where('token', '=', token).execute());
    }
  }

  /** All of an object's bytes, at most `limit`: more is not the recorded file. */
  async function readObject(bucket: string, key: string, limit: number, signal: AbortSignal): Promise<Buffer | undefined> {
    const object = await store.get(bucket, key, { signal });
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

  /** The scan's outcome for the job that owns the version: clean (promoted, extraction queued) or rejected. Then, by the version's state, what it no longer needs goes. */
  async function settleScan(versionId: string, jobId: string, outcome: { clean: true } | { clean: false; code: string; detail?: string }): Promise<void> {
    await platform(null, async (trx) => {
      const object = { type: 'corpus_version', id: versionId };
      if (outcome.clean) {
        const moved = await transition(trx, versionId, 'scanning', { state: 'extracting', promoted_at: sql<Date>`now()` }, jobId);
        if (!moved) return;
        await startJob(trx, versionId, EXTRACT_JOB, moved.retries);
        await audit(trx, null, SYSTEM, actions.versionScanned, object, { old: { state: 'scanning' }, new: { state: 'extracting', sha256: moved.sha256 } });
      } else {
        const moved = await transition(trx, versionId, 'scanning', { state: 'rejected', rejection_code: outcome.code, rejection_detail: outcome.detail ?? null }, jobId);
        if (!moved) return;
        await audit(trx, null, SYSTEM, actions.versionScanned, object, { old: { state: 'scanning' }, new: { state: 'rejected', code: outcome.code, detail: outcome.detail ?? null } });
      }
    });
    await cleanUpIfDone(versionId);
  }

  /** The scan job: hash again, clamd, the structural check (kernel, DOC-D8), then promotion of those very bytes. */
  async function runScan(versionId: string, jobId: string, signal: AbortSignal): Promise<void> {
    const version = await platform(null, (trx) => versions(trx).where('id', '=', versionId).executeTakeFirst());
    if (!version?.upload_token) return;
    // Settled already: only what it no longer needs may be left to remove.
    if (version.state !== 'scanning') return cleanUpIfDone(versionId, signal);
    if (version.active_job_id !== jobId) return;
    const bytes = await readObject(QUARANTINE_BUCKET, quarantineKey(versionId, version.upload_token), Number(version.size_bytes), signal);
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
   * its text and chunks are stored in the corpus' tables and the index job queued. A version whose
   * text is already there with another content fails for good: the corpus never replaces a text.
   */
  async function runExtract(versionId: string, jobId: string, signal: AbortSignal): Promise<void> {
    const version = await owned(versionId, jobId);
    // Delivered again after refusing the PDF: its stored copy may be left to remove.
    if (version?.state === 'rejected') return cleanUpIfDone(versionId, signal);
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
        return cleanUpIfDone(versionId, signal);
      }
      if (error instanceof ExtractionError) return failVersion(versionId, 'extracting', 'extract', error.code, jobId);
      if (signal.aborted) throw error;
      throw new JobError('extraction_unavailable', true);
    }

    try {
      await platform(null, async (trx) => {
        // Still this job's, locked until the text and the state commit together.
        const current = await trx.selectFrom('source_versions').select(['state', 'active_job_id', 'retries']).where('id', '=', versionId).forUpdate().executeTakeFirst();
        if (current?.state !== 'extracting' || current.active_job_id !== jobId) return;
        const stored = await ingest(trx, { scope: 'corpus', source: ref(versionId), title: source.title, extraction });
        const text = await textOf(trx, 'corpus', ref(versionId));
        const next: CorpusVersionState = extraction.status === 'requires_ocr' ? 'requires_ocr' : 'indexing';
        await transition(trx, versionId, 'extracting', { state: next, content_sha256: text?.contentSha256 ?? null, chunks: stored.chunks, pages_without_text: extraction.pagesWithoutText.length }, jobId);
        if (next === 'indexing') await startJob(trx, versionId, INDEX_JOB, current.retries);
        await audit(trx, null, SYSTEM, actions.versionExtracted, { type: 'corpus_version', id: versionId }, {
          old: { state: 'extracting' },
          new: { state: next, text: extraction.status, chunks: stored.chunks, pages_without_text: extraction.pagesWithoutText.length, content_sha256: text?.contentSha256 ?? null },
        });
      });
    } catch (error) {
      if (error instanceof CorpusTextExists) return failVersion(versionId, 'extracting', 'extract', error.code, jobId);
      throw error;
    }
  }

  /**
   * The index job: the chunks still without a vector are embedded by ai in batches on the platform's
   * budget, each batch stored as it arrives, so a retried job goes on where it stopped. Without an AI
   * gateway, or with a route that cannot be verified (AI-D2), it fails visibly (`indexing_unavailable`).
   */
  async function runIndex(versionId: string, jobId: string, signal: AbortSignal): Promise<void> {
    const version = await owned(versionId, jobId);
    if (version?.state !== 'indexing') return;
    for (;;) {
      const pending = await platform(null, (trx) => pendingEmbeddings(trx, { scope: 'corpus', source: ref(versionId), profile: EMBEDDING_PROFILE, limit: MAX_EMBED_BATCH }));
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

  const kind = (run: (versionId: string, jobId: string, signal: AbortSignal) => Promise<void>, stage: string, from: CorpusVersionState): JobKind => ({
    async run(job, signal) {
      if (job.subjectId) await run(job.subjectId, job.id, signal);
    },
    // Attempts spent, a definitive failure or a last lease that expired: the version shows it (only
    // for the job that still owns it), «Retry» starts the stage again, and a quarantine left behind
    // by a settled version goes.
    async onFailure(job) {
      if (!job.subjectId) return;
      await failVersion(job.subjectId, from, stage, job.code, job.id);
      await cleanUpIfDone(job.subjectId);
    },
  });

  // ----- Releases -----

  /**
   * Creates a draft release of `versionIds` in their states on `day` (CRP-D4), audited; the caller's
   * scope writes. For a date change, only if the system made none like it since the active release was
   * activated (`activatedAt`): that draft is also what says the warning was recorded.
   */
  async function createRelease(trx: Trx, input: { versionIds: readonly string[]; day: string; actor: AuditActor; ctx: RequestContext | null } & ({ origin: 'operator' } | { origin: 'date_change'; activatedAt: Date })) {
    await lockReleases(trx);
    const plan = await planRelease(trx, input.versionIds, input.day);
    if (typeof plan === 'string') return plan;
    if (input.origin === 'date_change') {
      const same = await draftLike(trx, plan, input.activatedAt);
      if (same) return { id: same.id, created: false };
    }
    const { n } = await trx.selectFrom('releases').select((eb) => eb.fn.max('number').as('n')).executeTakeFirstOrThrow();
    const id = randomUUID();
    const number = (n ?? 0) + 1;
    await trx
      .insertInto('releases')
      .values({ id, number, as_of: input.day, origin: input.origin, embedding_profile: EMBEDDING_PROFILE, pipeline_version: plan.pipelineVersion, manifest: JSON.stringify(plan.manifest), manifest_sha256: plan.sha256, created_by: input.actor.userId, created_at: sql<Date>`clock_timestamp()` })
      .execute();
    // In the transaction that created it, the only one its items' trigger admits (CRP-D4).
    await trx
      .insertInto('release_items')
      .values(plan.manifest.items.map((i) => ({ release_id: id, source_version_id: i.version.id, source_id: plan.sourceOf.get(i.version.id) as string, state: i.state })))
      .execute();
    await audit(trx, input.ctx, input.actor, actions.releaseCreated, { type: 'corpus_release', id }, {
      new: { number, as_of: input.day, origin: input.origin, items: plan.manifest.items.length, manifest_sha256: plan.sha256, pipeline_version: plan.pipelineVersion },
    });
    return { id, created: true };
  }

  /** Queues the date check of the active release for the start (in Brussels) of the next day one of its states changes, if any. */
  async function scheduleDateCheck(trx: Trx, releaseId: string, from: string): Promise<void> {
    const next = nextChange((await itemsOf(trx, releaseId)).map((i) => i.dates), from);
    if (next) await enqueue(trx, { kind: DATE_CHECK_JOB, idempotencyKey: `${DATE_CHECK_JOB}:${releaseId}:${next}`, subjectId: releaseId, runAfter: startOfDay(next) });
  }

  /**
   * When the active release's frozen states no longer hold today (a date passed or was corrected),
   * nothing in it changes: a warning goes to the platform stream and a draft release of the same
   * versions in today's states is made for the operator to check and activate (CRP-D5), both once per
   * active release and drift, whatever drafts the operator made. Two versions of a source in the same
   * state today make no release; the warning says so, at every check while it lasts: with no draft left
   * behind, nothing the application reads tells whether one was recorded, and a repeated warning is
   * better than a missing one. Takes the releases' lock before reading. The day is the database's: its clock is the one that made the check
   * due at midnight, and a server a moment behind it would find nothing changed and lose the check.
   */
  async function checkActiveRelease(trx: Trx, actor: AuditActor, ctx: RequestContext | null): Promise<void> {
    await lockReleases(trx);
    const active = await trx.selectFrom('releases').select(['id', 'activated_at']).where('status', '=', 'active').executeTakeFirst();
    if (!active) return;
    const day = options.today?.() ?? dayOf((await sql<{ at: Date }>`select clock_timestamp() as at`.execute(trx)).rows[0]?.at as Date);
    const items = await itemsOf(trx, active.id);
    const stale = drifted(items, day);
    if (stale.length > 0) {
      const made = await createRelease(trx, { versionIds: items.map((i) => i.versionId), day, origin: 'date_change', activatedAt: active.activated_at as Date, actor: SYSTEM, ctx });
      if (typeof made === 'string' || made.created) {
        await audit(trx, ctx, actor, actions.releaseOutdated, { type: 'corpus_release', id: active.id }, {
          new: { day, outdated: stale.length, draft_release_id: typeof made === 'object' ? made.id : null, conflict: typeof made === 'string' ? made : null },
        });
      }
    }
    await scheduleDateCheck(trx, active.id, day);
  }

  /** Whether knowledge still holds, for every item, the text its manifest froze: hash, pipeline and chunks (CRP-D4). */
  async function textsHold(trx: Trx, release: ReleaseRow): Promise<boolean> {
    for (const item of (release.manifest as unknown as Manifest).items) {
      const text = await textOf(trx, 'corpus', ref(item.version.id));
      if (!text || text.contentSha256 !== item.version.contentSha256 || text.pipelineVersion !== item.version.pipelineVersion || text.chunks !== item.version.chunks) return false;
    }
    return true;
  }

  async function releaseDetailOf(trx: Trx, release: ReleaseRow): Promise<ReleaseDetail> {
    const day = today();
    const items = await itemsOf(trx, release.id);
    const missing = await missingEmbeddings(trx, { scope: 'corpus', kind: SOURCE_KIND, sourceIds: items.map((i) => i.versionId), profile: release.embedding_profile });
    const run = await trx.selectFrom('regression_runs').selectAll().where('release_id', '=', release.id).orderBy('ran_at', 'desc').orderBy('id').executeTakeFirst();
    const lastRegression = run ? regressionView(run, items) : null;
    const outdated = drifted(items, day).length > 0;
    const blockers: ActivationBlocker[] = [];
    if (release.status === 'draft') {
      if (!lastRegression?.current) blockers.push('regression_missing');
      else if (!lastRegression.passed) blockers.push('regression_failed');
      if (missing > 0) blockers.push('embeddings_missing');
      if (outdated) blockers.push('states_outdated');
      if (!(await textsHold(trx, release))) blockers.push('texts_changed');
    }
    return {
      ...releaseSummary(release, items.length, release.status === 'active' && outdated),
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

  const pageLimit = (limit: number | undefined) => (limit === undefined ? 50 : Number.isInteger(limit) && limit >= 1 && limit <= MAX_PAGE ? limit : undefined);

  return {
    // ----- Commands of the operator (ORG-D8), on the platform stream -----

    /** A new source; its code is unique and its licence is its publisher's (CRP-D2). */
    async createSource(actor: Actor, input: CreateSourceRequest, ctx: RequestContext): Promise<{ id: string } | 'forbidden' | 'code_taken'> {
      return command(actor, async (trx) => {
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

    /**
     * A new version of a source, waiting for its PDF (CRP-D3); one per edition, language and revision.
     * `newRevision` makes the same edition and language again as its next revision (a new extraction),
     * since a version's text is never replaced.
     */
    async createVersion(actor: Actor, sourceId: string, input: CreateVersionRequest, ctx: RequestContext): Promise<{ id: string } | 'forbidden' | 'not_found' | 'version_exists'> {
      return command(actor, async (trx) => {
        const source = await trx.selectFrom('sources').select('id').where('id', '=', sourceId).executeTakeFirst();
        if (!source) return 'not_found';
        // New versions of one source are numbered one after another.
        await sql`select pg_advisory_xact_lock(hashtextextended(${`corpus.versions:${sourceId}`}, 0))`.execute(trx);
        const { last } = await trx
          .selectFrom('source_versions')
          .select((eb) => eb.fn.max('revision').as('last'))
          .where('source_id', '=', sourceId)
          .where('edition', '=', input.edition)
          .where('language', '=', input.language)
          .executeTakeFirstOrThrow();
        if (last !== null && !input.newRevision) return 'version_exists';
        const revision = (last ?? 0) + 1;
        const id = randomUUID();
        const dates = { draft: input.draft, effective_from: input.draft ? null : input.effectiveFrom, effective_to: input.draft ? null : input.effectiveTo };
        await trx
          .insertInto('source_versions')
          .values({ id, source_id: sourceId, edition: input.edition, language: input.language, revision, url: input.url, ...dates, created_by: actor.userId })
          .execute();
        await audit(trx, ctx, actor, actions.versionCreated, { type: 'corpus_version', id }, {
          new: { source_id: sourceId, edition: input.edition, language: input.language, revision, url: input.url, ...dates },
        });
        return { id };
      });
    },

    /**
     * The version's PDF, once (CRP-D3). A short transaction reserves it for this upload, one upload of
     * the corpus at a time (`uploads_busy`); the version is not locked while its bytes stream into
     * quarantine, counted (at most 50 MiB), hashed and sniffed. A second upload of it is `conflict`;
     * one that died is taken over after RECEIVE_STALE_MS. The operator downloads the PDF from its
     * official page; the server never fetches anything. Who stops being one while it travels leaves
     * nothing: the version waits for its PDF again (`forbidden`).
     */
    async receiveFile(
      actor: Actor,
      versionId: string,
      fileName: string,
      body: ReadableStream<Uint8Array> | null,
      ctx: RequestContext,
    ): Promise<'done' | 'forbidden' | 'not_found' | 'conflict' | 'uploads_busy' | 'unsupported_format' | 'file_too_large' | 'upload_interrupted' | 'upload_too_slow' | 'storage_unavailable'> {
      if (!body) return 'upload_interrupted';
      const token = randomUUID();
      const stale = sql<boolean>`receiving_since < now() - ${RECEIVE_STALE_MS}::int * interval '1 millisecond'`;
      const reserved = await command(actor, async (trx) => {
        await sql`select pg_advisory_xact_lock(hashtextextended('corpus.uploads', 0))`.execute(trx);
        const version = await trx.selectFrom('source_versions').select(['state', stale.as('stale')]).where('id', '=', versionId).forUpdate().executeTakeFirst();
        if (!version) return 'not_found' as const;
        if (version.state !== 'awaiting_file' && !(version.state === 'receiving' && version.stale)) return 'conflict' as const;
        const busy = await trx.selectFrom('source_versions').select('id').where('state', '=', 'receiving').where('id', '<>', versionId).where(sql<boolean>`not ${stale}`).executeTakeFirst();
        if (busy) return 'uploads_busy' as const;
        await trx.updateTable('source_versions').set({ state: 'receiving', receive_token: token, receiving_since: sql<Date>`now()`, updated_at: sql<Date>`now()` }).where('id', '=', versionId).execute();
        // Recorded before any byte reaches Storage, with the cleanup that removes its key if it never counts.
        await trx.insertInto('upload_attempts').values({ version_id: versionId, token }).execute();
        await queueCleanup(trx, versionId, token, new Date(Date.now() + CLEANUP_AFTER_MS));
        return 'reserved' as const;
      });
      if (reserved !== 'reserved') {
        await body.cancel().catch(() => undefined);
        return reserved;
      }

      const hash = createHash('sha256');
      const head: Uint8Array[] = [];
      let headBytes = 0;
      let size = 0;
      let refusal: 'file_too_large' | 'unsupported_format' | undefined;
      const refuse = (code: NonNullable<typeof refusal>) => {
        refusal = code;
        throw new Error(code);
      };
      const isPdf = () => sniff(Buffer.concat(head).subarray(0, SNIFF_BYTES)) === 'pdf';
      const intake = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.length;
          if (size > MAX_CORPUS_FILE_BYTES) refuse('file_too_large');
          if (headBytes < SNIFF_BYTES) {
            head.push(chunk);
            headBytes += chunk.length;
            if (headBytes >= SNIFF_BYTES && !isPdf()) refuse('unsupported_format');
          }
          hash.update(chunk);
          controller.enqueue(chunk);
        },
        flush() {
          if (size === 0 || (headBytes < SNIFF_BYTES && !isPdf())) refuse('unsupported_format');
        },
      });
      let failure: string | undefined;
      const deadline = AbortSignal.timeout(RECEIVE_TIMEOUT_MS);
      try {
        await store.put(QUARANTINE_BUCKET, quarantineKey(versionId, token), body.pipeThrough(intake), { signal: deadline });
      } catch (error) {
        failure = refusal ?? (deadline.aborted ? 'upload_too_slow' : error instanceof StorageError ? 'storage_unavailable' : 'upload_interrupted');
      }
      // Whatever happens to this attempt, it removes only its own key: another attempt may have taken
      // the reservation over and be the one whose bytes count.
      // A Storage failure is not hidden: the cleanup is queued at once, and retried until it goes.
      const dropOwn = async () => {
        try {
          await store.delete(QUARANTINE_BUCKET, quarantineKey(versionId, token));
          await platform(actor.userId, (trx) => trx.deleteFrom('upload_attempts').where('version_id', '=', versionId).where('token', '=', token).execute());
        } catch {
          await platform(actor.userId, (trx) => queueCleanup(trx, versionId, `${token}:now`, new Date()));
        }
      };
      // The version waits for its PDF again, only if the reservation is still this attempt's.
      const giveBack = async () => {
        await platform(actor.userId, (trx) =>
          trx.updateTable('source_versions').set({ state: 'awaiting_file', receive_token: null, receiving_since: null, updated_at: sql<Date>`now()` }).where('id', '=', versionId).where('receive_token', '=', token).execute(),
        );
        await dropOwn();
      };
      if (failure) {
        await giveBack();
        return failure as 'file_too_large';
      }
      const sha256 = hash.digest('hex');
      const arrived = await command(actor, async (trx) => {
        // Counts only if the cleanup did not judge this attempt dead meanwhile: its key may be going.
        const kept = await trx.deleteFrom('upload_attempts').where('version_id', '=', versionId).where('token', '=', token).where('stale_at', 'is', null).returning('token').executeTakeFirst();
        if (!kept) return false;
        const moved = await trx
          .updateTable('source_versions')
          .set({ state: 'scanning', file_name: fileName, size_bytes: size, sha256, upload_token: token, receive_token: null, receiving_since: null, updated_at: sql<Date>`now()` })
          .where('id', '=', versionId)
          .where('state', '=', 'receiving')
          .where('receive_token', '=', token)
          .returning('id')
          .executeTakeFirst();
        if (!moved) throw new AttemptTakenOver();
        // This attempt's key is now the version's (upload_token), cleaned with its scan.
        await startJob(trx, versionId, SCAN_JOB, 0);
        await audit(trx, ctx, actor, actions.versionUploaded, { type: 'corpus_version', id: versionId }, { new: { file_name: fileName, size_bytes: size, sha256 } });
        return true;
      }).catch((error: unknown) => {
        // Rolled back: the attempt's record stays for the cleanup.
        if (error instanceof AttemptTakenOver) return false;
        throw error;
      });
      if (arrived === 'forbidden') {
        await giveBack();
        return arrived;
      }
      if (arrived) return 'done';
      // Taken over meanwhile: these bytes are not the version's.
      await dropOwn();
      return 'conflict';
    },

    /** «Retry»: queues the failed stage again for a version a retry can help, audited. */
    async retryVersion(actor: Actor, versionId: string, ctx: RequestContext): Promise<'done' | 'forbidden' | 'not_found' | 'not_retryable'> {
      return command(actor, async (trx) => {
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
     * the active one no longer holds today, the warning and a new draft release follow at once. Takes
     * the releases' lock before reading anything.
     */
    async changeDates(actor: Actor, versionId: string, dates: VersionDates, reason: string, ctx: RequestContext): Promise<'done' | 'unchanged' | 'forbidden' | 'not_found'> {
      return command(actor, async (trx) => {
        await lockReleases(trx);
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
    async buildRelease(actor: Actor, input: { versionIds: readonly string[]; asOf?: string }, ctx: RequestContext): Promise<{ id: string } | 'forbidden' | PlanRefusal> {
      return command(actor, async (trx) => {
        const made = await createRelease(trx, { versionIds: input.versionIds, day: input.asOf ?? today(), origin: 'operator', actor, ctx });
        return typeof made === 'string' ? made : { id: made.id };
      });
    },

    /**
     * Runs the retrieval regression on a release (CRP-D6), only once every chunk of its versions has
     * its vector: a run without them would not measure what evaluations search. Every query of its
     * sources is embedded, in batches the gateway takes (platform budget), and searched in each version
     * that must answer it: every current or adopted version of its source on its own (another version of the source does
     * not count), or, for a source with only drafts or superseded versions, those together. Its anchor
     * must come within the first TOP_K hits, and every source of the release needs a query. The run is
     * recorded, passed or not.
     */
    async runRegression(actor: Actor, releaseId: string, ctx: RequestContext): Promise<RegressionRunView | 'forbidden' | 'not_found' | 'regression_unavailable' | 'embeddings_missing'> {
      const found = await command(actor, async (trx) => {
        const release = await releases(trx).where('id', '=', releaseId).executeTakeFirst();
        if (!release) return undefined;
        const items = await itemsOf(trx, releaseId);
        const missing = await missingEmbeddings(trx, { scope: 'corpus', kind: SOURCE_KIND, sourceIds: items.map((i) => i.versionId), profile: release.embedding_profile });
        return { release, items, missing };
      });
      if (found === 'forbidden') return found;
      if (!found) return 'not_found';
      if (found.missing > 0) return 'embeddings_missing';
      const codes = new Set(found.items.map((i) => i.sourceCode));
      const asked = queries.filter((q) => codes.has(q.source));
      if (!options.ai) return 'regression_unavailable';
      const vectors: number[][] = [];
      try {
        for (let from = 0; from < asked.length; from += MAX_EMBED_BATCH) {
          const texts = asked.slice(from, from + MAX_EMBED_BATCH).map((q) => q.query);
          const batch = await options.ai.embed({ organizationId: null, profile: found.release.embedding_profile as EmbeddingProfileId, purpose: 'query', texts, consumer: 'corpus.regression' });
          vectors.push(...batch.vectors);
        }
      } catch (error) {
        if (error instanceof AiError) return 'regression_unavailable';
        throw error;
      }
      return command(actor, async (trx) => {
        const results: RegressionRunView['results'] = [];
        for (const [index, q] of asked.entries()) {
          const ofSource = found.items.filter((i) => i.sourceCode === q.source);
          const answering = ofSource.filter((i) => i.state === 'current' || i.state === 'adopted_future');
          const targets = answering.length > 0 ? answering.map((i) => [i]) : [ofSource];
          for (const group of targets) {
            const hits = await search(trx, { scope: 'corpus', query: q.query, vector: { profile: found.release.embedding_profile, values: vectors[index] as number[] }, sourceIds: group.map((i) => i.versionId), limit: TOP_K });
            const at = hits.findIndex((h) => hasAnchor(h, q.anchor));
            const item = (group.find((i) => i.versionId === hits[at]?.sourceId) ?? group[0]) as Item;
            results.push({ source: q.source, versionId: item.versionId, state: item.state, query: q.query, anchor: q.anchor, rank: at < 0 ? null : at + 1 });
          }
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
     * set in force passed on it, every chunk of its versions has its vector, knowledge still holds the
     * texts its manifest froze, and its frozen states still hold today. The active one is retired in
     * the same transaction; the release is then the one every evaluation searches, and the next date
     * check is queued. Takes the releases' lock before reading anything.
     */
    async activateRelease(actor: Actor, releaseId: string, reason: string, ctx: RequestContext): Promise<'done' | 'forbidden' | 'not_found' | 'not_draft' | ActivationBlocker> {
      return command(actor, async (trx) => {
        await lockReleases(trx);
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
        await trx.updateTable('releases').set({ status: 'active', activated_at: sql<Date>`clock_timestamp()`, activated_by: actor.userId }).where('id', '=', releaseId).execute();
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

    /**
     * Sources newest first, each with its versions (newest first), a page at a time with the total:
     * the one the operator just created is always on the first page, to add its version. The cursor
     * is the last source's id; the order is (created_at, id) descending.
     */
    async listSources(actorUserId: string, page: { cursor?: string; limit?: number } = {}): Promise<Page<CorpusSourceView> | 'invalid'> {
      const limit = pageLimit(page.limit);
      if (!limit || (page.cursor !== undefined && !UUID.test(page.cursor))) return 'invalid';
      return platform(actorUserId, async (trx) => {
        const day = today();
        const { total } = await trx.selectFrom('sources').select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
        let query = trx.selectFrom('sources').selectAll().orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1);
        if (page.cursor !== undefined) {
          const after = trx.selectFrom('sources as c').where('c.id', '=', page.cursor);
          query = query.where((eb) => eb(eb.refTuple('created_at', 'id'), '<', eb.tuple(after.select('c.created_at'), after.select('c.id'))));
        }
        const rows = await query.execute();
        const shown = rows.slice(0, limit);
        const ids = shown.map((s) => s.id);
        const all = ids.length === 0 ? [] : await versions(trx).where('source_id', 'in', ids).orderBy('created_at', 'desc').orderBy('id').execute();
        return {
          items: shown.map(
            (s): CorpusSourceView => ({
              id: s.id,
              code: s.code,
              title: s.title,
              publisher: s.publisher as Publisher,
              licence: s.licence as Licence,
              attribution: s.attribution,
              anchorProfile: s.anchor_profile as CorpusAnchorProfile,
              createdAt: s.created_at.toISOString(),
              versions: all.filter((v) => v.source_id === s.id).map((v) => versionView(v, day)),
            }),
          ),
          total: Number(total),
          nextCursor: rows.length > limit ? (shown.at(-1)?.id ?? null) : null,
        };
      });
    },

    /** Releases newest first, a page at a time with the total; the active one says whether it is outdated. */
    async listReleases(actorUserId: string, page: { cursor?: string; limit?: number } = {}): Promise<Page<ReleaseSummary> | 'invalid'> {
      const limit = pageLimit(page.limit);
      const after = page.cursor === undefined ? undefined : /^\d{1,9}$/.test(page.cursor) ? Number(page.cursor) : NaN;
      if (!limit || Number.isNaN(after)) return 'invalid';
      return platform(actorUserId, async (trx) => {
        const day = today();
        const { total } = await trx.selectFrom('releases').select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow();
        let query = releases(trx).orderBy('number', 'desc').limit(limit + 1);
        if (after !== undefined) query = query.where('number', '<', after);
        const rows = await query.execute();
        const shown = rows.slice(0, limit);
        const ids = shown.map((r) => r.id);
        const counts = ids.length === 0 ? [] : await trx.selectFrom('release_items').select(['release_id', (eb) => eb.fn.countAll<string>().as('n')]).where('release_id', 'in', ids).groupBy('release_id').execute();
        const items: ReleaseSummary[] = [];
        for (const r of shown) {
          const outdated = r.status === 'active' && drifted(await itemsOf(trx, r.id), day).length > 0;
          items.push(releaseSummary(r, Number(counts.find((c) => c.release_id === r.id)?.n ?? 0), outdated));
        }
        return { items, total: Number(total), nextCursor: rows.length > limit ? String(shown.at(-1)?.number) : null };
      });
    },

    /** Every version a release may include (it has its text), for the console's picker. */
    async readyVersions(actorUserId: string): Promise<ReadyVersion[]> {
      return platform(actorUserId, async (trx) => {
        const day = today();
        const rows = await versions(trx).where('content_sha256', 'is not', null).execute();
        const sources = await trx.selectFrom('sources').select(['id', 'code', 'title']).execute();
        return rows
          .filter(hasText)
          .map((v) => {
            const s = sources.find((x) => x.id === v.source_id);
            return { id: v.id, sourceCode: s?.code ?? '', sourceTitle: s?.title ?? '', edition: v.edition, language: v.language as CorpusLanguage, revision: v.revision, stateToday: stateOn(datesOf(v), day) };
          })
          .sort((a, b) => a.sourceCode.localeCompare(b.sourceCode) || a.edition.localeCompare(b.edition) || a.language.localeCompare(b.language) || b.revision - a.revision);
      });
    },

    /**
     * What the operator must look at now (CRP-D5): the active release when its frozen states no longer
     * hold today, with the draft release made in today's states, or the conflict that kept one from
     * being made. Computed from the corpus, never from the audit trail the console cannot read.
     */
    async alerts(actorUserId: string): Promise<CorpusAlert[]> {
      return platform(actorUserId, async (trx) => {
        const active = await trx.selectFrom('releases').select(['id', 'number']).where('status', '=', 'active').executeTakeFirst();
        if (!active) return [];
        const day = today();
        const items = await itemsOf(trx, active.id);
        const stale = drifted(items, day);
        if (stale.length === 0) return [];
        const plan = await planRelease(trx, items.map((i) => i.versionId), day);
        const conflict = plan === 'duplicate_state' || plan === 'mixed_pipeline' ? plan : null;
        const draft = typeof plan === 'object' ? await draftLike(trx, plan) : undefined;
        return [{ kind: 'outdated', releaseId: active.id, number: active.number, items: stale.length, draftReleaseId: draft?.id ?? null, conflict }];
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
        [SCAN_JOB]: kind(runScan, 'scan', 'scanning'),
        [EXTRACT_JOB]: kind(runExtract, 'extract', 'extracting'),
        [INDEX_JOB]: kind(runIndex, 'index', 'indexing'),
        [UPLOAD_CLEANUP_JOB]: {
          async run(job) {
            if (job.subjectId) await cleanUpAttempts(job.subjectId);
          },
          // Never given up: another cleanup is due later.
          async onFailure(job) {
            if (!job.subjectId) return;
            const versionId = job.subjectId;
            await platform(null, (trx) => queueCleanup(trx, versionId, `after:${job.id}`, new Date(Date.now() + DATE_CHECK_RETRY_MS)));
          },
        },
        [DATE_CHECK_JOB]: {
          async run() {
            await platform(null, (trx) => checkActiveRelease(trx, SYSTEM, null));
          },
          // A check that failed for good is never taken as done: the failure is recorded on the platform
          // stream and another check is due later; the console shows the drift meanwhile (CRP-D5).
          async onFailure(job) {
            await platform(null, async (trx) => {
              const due = new Date(Date.now() + DATE_CHECK_RETRY_MS);
              await enqueue(trx, { kind: DATE_CHECK_JOB, idempotencyKey: `${DATE_CHECK_JOB}:${job.subjectId ?? 'none'}:after:${job.id}`, subjectId: job.subjectId, runAfter: due });
              await audit(trx, null, SYSTEM, actions.dateCheckFailed, { type: 'corpus_release', id: job.subjectId }, { new: { job_id: job.id, code: job.code, next_check_at: due.toISOString() } });
            });
          },
        },
      };
    },
  };
}