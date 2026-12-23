import type { Locale } from '@mezq/contracts';
import type { CaseDocumentRole, RuleId, RuleMessageKey } from '@mezq/contracts/cases';
import type {
  CitationView,
  CitedPassageView,
  EvaluationDetail,
  EvaluationErrorCode,
  EvaluationEstimate,
  EvaluationManifest,
  EvaluationReview,
  EvaluationState,
  EvaluationView,
  FindingKind,
  FindingOrigin,
  FindingSection,
  FindingSeverity,
  FindingView,
  PassageKind,
  ReadDocumentView,
  RunCounts,
  RunState,
  RunView,
  SectionView,
  SnapshotPassagePage,
  SnapshotPassageView,
  Support,
} from '@mezq/contracts/evaluations';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { DB as EvaluationsDB, Evaluations, Passages, Runs, Snapshots } from '../../kernel/db/types/evaluations.ts';
import { foldedString, foldText, maxReservationMicroUsd, monthlyBudget, requestCalls } from '../ai/index.ts';
import { versionsForCase } from '../documents/index.ts';
import { userProfiles } from '../identity/index.ts';
import { COMPLETION_PROFILE, UUID } from './actions.ts';
import { MAX_REQUEST_BYTES } from './context.ts';
import { RETRIEVAL_VERSION } from './queries.ts';
import { recommendationConflict, verifyCitation, type CitationCheck } from './verify.ts';

// The evaluations core's reads, inside the caller's transaction under the organization's tenant
// scope: for the web (T23) and, as channels, for E5. Every query also names the organization.

const view = <DB>(trx: Transaction<DB>) => (trx as unknown as Kysely<EvaluationsDB>).withoutPlugins().withSchema('evaluations');

/** The most one evaluation reserves against the month: the hard ceiling of the body and its two messages (stage E4). */
export const MAX_RESERVATION_MICRO_USD = maxReservationMicroUsd(COMPLETION_PROFILE, MAX_REQUEST_BYTES, 2);

type Member = (userId: string) => RunView['requestedBy'];
/** The people who asked for these runs and evaluations, by id, as the reads show them. */
async function membersOf<DB>(trx: Transaction<DB>, userIds: readonly string[]): Promise<Member> {
  const profiles = await userProfiles(trx, [...new Set(userIds)]);
  return (userId) => ({ userId, displayName: profiles.get(userId)?.displayName ?? null });
}

function runView(r: Selectable<Runs>, member: Member): RunView {
  return {
    id: r.id,
    number: r.number,
    state: r.state as RunState,
    requestedBy: member(r.requested_by),
    requestedAt: r.created_at.toISOString(),
    reason: r.reason,
    profileId: r.profile_id,
    promptVersion: r.prompt_version,
    outputSchemaVersion: r.output_schema_version,
    dispatchedAt: r.dispatched_at?.toISOString() ?? null,
    finishedAt: r.finished_at?.toISOString() ?? null,
    errorCode: r.error_code as EvaluationErrorCode | null,
    counts: r.counts as RunCounts | null,
  };
}

async function evaluationViews<DB>(trx: Transaction<DB>, organizationId: string, rows: readonly Selectable<Evaluations>[]): Promise<EvaluationView[]> {
  if (rows.length === 0) return [];
  const db = view(trx);
  const ids = rows.map((r) => r.id);
  const runs = new Map((await db.selectFrom('runs').selectAll().where('organization_id', '=', organizationId).where('id', 'in', rows.map((r) => r.current_run_id)).execute()).map((r) => [r.id, r]));
  const snapshots = new Map(
    (
      await db
        .selectFrom('snapshots')
        .select(['evaluation_id', 'corpus_release_number', 'retrieval_version', 'context_truncated', 'partial_documents', 'omitted_documents'])
        .where('organization_id', '=', organizationId)
        .where('evaluation_id', 'in', ids)
        .execute()
    ).map((s) => [s.evaluation_id, s]),
  );
  const member = await membersOf(trx, [...rows.map((r) => r.requested_by), ...[...runs.values()].map((r) => r.requested_by)]);
  return rows.map((r) => {
    const snapshot = snapshots.get(r.id);
    return {
      id: r.id,
      caseId: r.case_id,
      revisionId: r.revision_id,
      revisionSha256: r.revision_sha256,
      state: r.state as EvaluationState,
      requestedBy: member(r.requested_by),
      requestedAt: r.requested_at.toISOString(),
      reason: r.reason,
      language: r.language as Locale,
      currentRun: runView(runs.get(r.current_run_id) as Selectable<Runs>, member),
      rulesetVersion: r.ruleset_version ?? '',
      corpusReleaseNumber: snapshot?.corpus_release_number ?? null,
      retrievalVersion: snapshot?.retrieval_version ?? RETRIEVAL_VERSION,
      contextTruncated: snapshot?.context_truncated ?? false,
      frozen: snapshot !== undefined,
      partialDocumentVersionIds: snapshot?.partial_documents ?? [],
      omittedDocumentVersionIds: snapshot?.omitted_documents ?? [],
    };
  });
}

/**
 * Everyone who asked for an evaluation of the revision or for a rerun of one (each run's
 * `requested_by`, the first run's being the evaluation's): none of them approves its QA review
 * (REV-D5). Ids in no given order; empty for another organization's case.
 */
export async function evaluationRequesters<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, revisionId: string): Promise<string[]> {
  if (!UUID.test(caseId) || !UUID.test(revisionId)) return [];
  const db = view(trx);
  const evaluations = await db.selectFrom('evaluations').select(['id', 'requested_by']).where('organization_id', '=', organizationId).where('case_id', '=', caseId).where('revision_id', '=', revisionId).execute();
  if (evaluations.length === 0) return [];
  const runs = await db.selectFrom('runs').select('requested_by').distinct().where('organization_id', '=', organizationId).where('evaluation_id', 'in', evaluations.map((e) => e.id)).execute();
  return [...new Set([...evaluations.map((e) => e.requested_by), ...runs.map((r) => r.requested_by)])];
}

/** The evaluations of a case (of one revision with `revisionId`), newest first. Empty for another organization's case. */
export async function listEvaluations<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, revisionId?: string): Promise<EvaluationView[]> {
  if (!UUID.test(caseId) || (revisionId !== undefined && !UUID.test(revisionId))) return [];
  let query = view(trx).selectFrom('evaluations').selectAll().where('organization_id', '=', organizationId).where('case_id', '=', caseId);
  if (revisionId !== undefined) query = query.where('revision_id', '=', revisionId);
  return evaluationViews(trx, organizationId, await query.orderBy('requested_at', 'desc').orderBy('id').execute());
}

/** The ids of a case's evaluations, for its audit trail. */
export async function evaluationIdsOfCase<DB>(trx: Transaction<DB>, organizationId: string, caseId: string): Promise<string[]> {
  return (await view(trx).selectFrom('evaluations').select('id').where('organization_id', '=', organizationId).where('case_id', '=', caseId).execute()).map((r) => r.id);
}

async function evaluationRow<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string) {
  if (!UUID.test(evaluationId)) return undefined;
  return view(trx).selectFrom('evaluations').selectAll().where('organization_id', '=', organizationId).where('id', '=', evaluationId).executeTakeFirst();
}

/** Stored passages with their anchor, in the given order: the library version a document's or an SOP's passage was copied from as the library holds it now, and a corpus text's source. */
async function citedPassageViews<DB>(trx: Transaction<DB>, organizationId: string, passages: readonly Selectable<Passages>[]): Promise<CitedPassageView[]> {
  const fromLibrary = passages.filter((p) => (p.kind === 'case_document' || p.kind === 'sop') && p.source_id !== null).map((p) => p.source_id as string);
  const versions = await versionsForCase(trx, organizationId, [...new Set(fromLibrary)]);
  const documentOf = (p: Selectable<Passages>): CitedPassageView['document'] => {
    const v = (p.kind === 'case_document' || p.kind === 'sop') && p.source_id !== null ? versions.get(p.source_id) : undefined;
    if (!v) return null;
    const current = v.latestVersionId === v.versionId && (p.kind !== 'sop' || v.kind === 'sop');
    return { documentId: v.documentId, versionId: v.versionId, name: v.name, number: v.number, current };
  };
  return passages.map((p) => ({
    handle: p.handle,
    kind: p.kind as PassageKind,
    path: p.path,
    role: p.role as CaseDocumentRole | null,
    sourceId: p.source_id,
    sectionPath: p.section_path,
    pageLabelStart: p.page_label_start,
    pageLabelEnd: p.page_label_end,
    content: p.content,
    document: documentOf(p),
    corpus: p.corpus as CitedPassageView['corpus'],
  }));
}

/**
 * An evaluation as E5 reviews it: its view, the current run's sections after verification, its
 * findings with their citations (rule findings first, then the model's, in output order), the
 * passages those citations name and the questions for the reviewer. Undefined when it is not there.
 */
export async function evaluationForReview<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string): Promise<EvaluationReview | undefined> {
  const row = await evaluationRow(trx, organizationId, evaluationId);
  if (!row) return undefined;
  const db = view(trx);
  const [evaluation] = await evaluationViews(trx, organizationId, [row]);
  const run = await db.selectFrom('runs').selectAll().where('organization_id', '=', organizationId).where('id', '=', row.current_run_id).executeTakeFirstOrThrow();
  const findings = await db.selectFrom('findings').selectAll().where('organization_id', '=', organizationId).where('run_id', '=', run.id).orderBy('ordinal').execute();
  const citations = findings.length === 0 ? [] : await db.selectFrom('citations').selectAll().where('organization_id', '=', organizationId).where('finding_id', 'in', findings.map((f) => f.id)).orderBy('ordinal').execute();
  const cited = [...new Set(citations.flatMap((c) => (c.passage_id ? [c.passage_id] : [])))];
  const passages = cited.length === 0 ? [] : await db.selectFrom('passages').selectAll().where('organization_id', '=', organizationId).where('id', 'in', cited).orderBy('handle').execute();
  const findingViews: FindingView[] = findings.map((f) => ({
    id: f.id,
    ordinal: f.ordinal,
    origin: f.origin as FindingOrigin,
    section: f.section as FindingSection,
    kind: f.kind as FindingKind,
    severity: f.severity as FindingSeverity,
    statement: f.statement,
    messageKey: f.message_key as RuleMessageKey | null,
    params: f.params as Record<string, string | number> | null,
    support: f.support as Support,
    downgraded: f.downgraded,
    ruleRef: f.rule_id === null ? null : { ruleId: f.rule_id as RuleId, target: f.rule_target },
    aiGenerated: f.ai_generated,
    citations: citations
      .filter((c) => c.finding_id === f.id)
      .map(
        (c): CitationView => ({
          id: c.id,
          passageHandle: c.passage_handle,
          quote: c.quote,
          verified: c.verified,
          match: c.match_start === null || c.match_end === null ? null : { start: c.match_start, end: c.match_end },
        }),
      ),
  }));
  const passageViews = await citedPassageViews(trx, organizationId, passages);
  const output = run.output as { questions?: string[] } | null;
  const sections = (run.sections as SectionView[] | null) ?? [];
  return {
    evaluation: evaluation as EvaluationView,
    sections,
    recommendationConflict: recommendationConflict(sections, findingViews),
    findings: findingViews,
    passages: passageViews,
    questions: output?.questions ?? [],
  };
}

/** Every run of an evaluation, oldest first. */
async function runsOf<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string) {
  return view(trx).selectFrom('runs').selectAll().where('organization_id', '=', organizationId).where('evaluation_id', '=', evaluationId).orderBy('number').execute();
}

/** Every run of each evaluation of a revision, oldest first, by evaluation: the first of each is the request's own, the rest its reruns, with who asked for each and why (SC-15). */
export async function runsOfRevision<DB>(trx: Transaction<DB>, organizationId: string, caseId: string, revisionId: string): Promise<Map<string, RunView[]>> {
  if (!UUID.test(caseId) || !UUID.test(revisionId)) return new Map();
  const rows = await view(trx)
    .selectFrom('runs')
    .innerJoin('evaluations', 'evaluations.id', 'runs.evaluation_id')
    .selectAll('runs')
    .where('runs.organization_id', '=', organizationId)
    .where('evaluations.organization_id', '=', organizationId)
    .where('evaluations.case_id', '=', caseId)
    .where('evaluations.revision_id', '=', revisionId)
    .orderBy('runs.number')
    .execute();
  const member = await membersOf(trx, rows.map((r) => r.requested_by));
  return new Map([...Map.groupBy(rows, (r) => r.evaluation_id)].map(([id, runs]) => [id, runs.map((r) => runView(r, member))]));
}

async function snapshotOf<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string): Promise<Selectable<Snapshots> | undefined> {
  return view(trx).selectFrom('snapshots').selectAll().where('organization_id', '=', organizationId).where('evaluation_id', '=', evaluationId).executeTakeFirst();
}

/** The linked documents an evaluation was frozen with, by name, and how much of each the model received; none before its snapshot. */
async function readDocuments<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string): Promise<ReadDocumentView[]> {
  const snapshot = await snapshotOf(trx, organizationId, evaluationId);
  if (!snapshot) return [];
  const { documents } = snapshot.sources as unknown as { documents: { documentId: string; versionId: string; pagesWithoutText?: number[] }[] };
  const library = await versionsForCase(trx, organizationId, documents.map((d) => d.versionId));
  return documents.map(({ documentId, versionId, pagesWithoutText = [] }) => ({
    documentId,
    versionId,
    name: library.get(versionId)?.name ?? null,
    number: library.get(versionId)?.number ?? null,
    entered: snapshot.omitted_documents.includes(versionId) ? 'omitted' : snapshot.partial_documents.includes(versionId) ? 'partial' : 'whole',
    pagesWithoutText,
  }));
}

/**
 * What the evaluation tab shows (T23): the review of the current run, how much of each linked
 * document the model received, every run, the versions it ran with and its calls' cost from ai.calls, known and still reserved.
 */
export async function evaluationDetail<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string): Promise<EvaluationDetail | undefined> {
  const review = await evaluationForReview(trx, organizationId, evaluationId);
  if (!review) return undefined;
  const runs = await runsOf(trx, organizationId, evaluationId);
  let costMicroUsd = 0;
  let reservedMicroUsd = 0;
  for (const run of runs) {
    for (const call of await requestCalls(trx, organizationId, run.ai_request_id)) {
      if (call.costMicroUsd !== null) costMicroUsd += call.costMicroUsd;
      else reservedMicroUsd += call.reservedMicroUsd;
    }
  }
  const current = runs.at(-1) as Selectable<Runs>;
  const member = await membersOf(trx, runs.map((r) => r.requested_by));
  const { evaluation } = review;
  return {
    ...review,
    documents: await readDocuments(trx, organizationId, evaluationId),
    runs: runs.map((r) => runView(r, member)),
    versions: {
      profileId: current.profile_id,
      promptVersion: current.prompt_version,
      outputSchemaVersion: current.output_schema_version,
      retrievalVersion: evaluation.retrievalVersion,
      rulesetVersion: evaluation.rulesetVersion || null,
      corpusReleaseNumber: evaluation.corpusReleaseNumber,
    },
    cost: { costMicroUsd, reservedMicroUsd },
  };
}

/**
 * What an evaluation ran with, for E5's PDF (SC-15): the revision, ruleset, snapshot (release,
 * retrieval, embeddings, pseudonymization without its terms, input hash), each run's profile, prompt
 * and schema with their hashes and the hash of what it sent, its ai.calls and the known cost. Undefined when it is not there.
 */
export async function evaluationManifest<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string): Promise<EvaluationManifest | undefined> {
  const row = await evaluationRow(trx, organizationId, evaluationId);
  if (!row) return undefined;
  const snapshot = await snapshotOf(trx, organizationId, evaluationId);
  const runs = [];
  let costMicroUsd = 0;
  for (const run of await runsOf(trx, organizationId, evaluationId)) {
    const calls = await requestCalls(trx, organizationId, run.ai_request_id);
    costMicroUsd += calls.reduce((n, c) => n + (c.costMicroUsd ?? 0), 0);
    runs.push({
      runId: run.id,
      number: run.number,
      state: run.state as RunState,
      profile: { id: run.profile_id, hash: run.profile_hash },
      prompt: { version: run.prompt_version, sha256: run.prompt_sha256 },
      outputSchema: { version: run.output_schema_version, sha256: run.output_schema_sha256 },
      inputSha256: run.input_sha256,
      aiRequestId: run.ai_request_id,
      outputSha256: run.output_sha256,
      resultSha256: run.result_sha256,
      calls: calls.map((c) => ({ callId: c.callId, attempt: c.attempt, status: c.status, errorCode: c.errorCode, costMicroUsd: c.costMicroUsd, reservedMicroUsd: c.reservedMicroUsd, provider: c.provider, model: c.model })),
    });
  }
  return {
    evaluationId: row.id,
    caseId: row.case_id,
    revisionId: row.revision_id,
    revisionSha256: row.revision_sha256,
    ruleset: { runId: row.rule_run_id, version: row.ruleset_version, sha256: row.ruleset_sha256 },
    snapshot: snapshot
      ? {
          sha256: snapshot.snapshot_sha256,
          frozenAt: snapshot.frozen_at.toISOString(),
          retrievalVersion: snapshot.retrieval_version,
          retrievalParams: snapshot.retrieval_params as Record<string, number>,
          libraryEmbeddingProfile: snapshot.library_embedding_profile,
          corpusRelease: { id: snapshot.corpus_release_id, number: snapshot.corpus_release_number, manifestSha256: snapshot.corpus_manifest_sha256, embeddingProfile: snapshot.corpus_embedding_profile },
          embeddingCallIds: snapshot.embedding_call_ids,
          linkedDocuments: (snapshot.sources as unknown as { documents: { versionId: string; pagesWithoutText?: number[] }[] }).documents.map((d) => ({ versionId: d.versionId, pagesWithoutText: d.pagesWithoutText ?? null })),
          pseudonymization: snapshot.pseudonymization as NonNullable<EvaluationManifest['snapshot']>['pseudonymization'],
          inputSha256: snapshot.input_sha256,
        }
      : null,
    runs,
    costMicroUsd,
  };
}

/**
 * The citation rule (EVL-D5) for a quote a reviewer writes for a manual finding (E5): a handle of
 * the evaluation's snapshot, at least 20 characters and 4 words, literally in the passage. A person
 * reads the passage in clear, so the quote is compared with its clear content, not with what the
 * model received (EVL-D8). Undefined when the evaluation has no snapshot here.
 */
export async function verifyQuote<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string, ref: string, quote: string): Promise<CitationCheck | undefined> {
  const snapshot = (await evaluationRow(trx, organizationId, evaluationId)) && (await snapshotOf(trx, organizationId, evaluationId));
  if (!snapshot) return undefined;
  const passage = await view(trx).selectFrom('passages').select(['handle', 'content']).where('organization_id', '=', organizationId).where('snapshot_id', '=', snapshot.id).where('handle', '=', ref).executeTakeFirst();
  return verifyCitation(passage ? [{ handle: passage.handle, content: passage.content, sent: passage.content }] : [], ref, quote);
}

/** Before asking (the launch dialog): the most one evaluation reserves and what is left of the organization's month (AI-D4). */
export async function estimate<DB>(trx: Transaction<DB>, organizationId: string): Promise<EvaluationEstimate> {
  const budget = await monthlyBudget(trx, organizationId);
  return {
    month: budget.month,
    maxReservationMicroUsd: MAX_RESERVATION_MICRO_USD,
    limitMicroUsd: budget.limitMicroUsd,
    usedMicroUsd: budget.usedMicroUsd,
    remainingMicroUsd: Math.max((budget.limitMicroUsd ?? 0) - budget.usedMicroUsd, 0),
  };
}

/** The most passages one page of snapshotPassages gives (EVL-D11). */
export const PASSAGE_PAGE_MAX = 50;
const HANDLE = /^P[0-9]{3}$/;

/** Stored passages as E5 shows them (SnapshotPassageView): the anchor of a cited passage, plus the id, the evaluation and the clear content's SHA-256. */
async function snapshotPassageViews<DB>(trx: Transaction<DB>, organizationId: string, passages: readonly (Selectable<Passages> & { evaluation_id: string })[]): Promise<SnapshotPassageView[]> {
  const views = await citedPassageViews(trx, organizationId, passages);
  return passages.map((p, i) => ({ ...(views[i] as CitedPassageView), id: p.id, evaluationId: p.evaluation_id, contentSha256: p.content_sha256 }));
}

/** The organization's passages with the evaluation of their snapshot. */
const passagesWithEvaluation = <DB>(trx: Transaction<DB>, organizationId: string) =>
  view(trx)
    .selectFrom('passages')
    .innerJoin('snapshots', 'snapshots.id', 'passages.snapshot_id')
    .selectAll('passages')
    .select('snapshots.evaluation_id')
    .where('passages.organization_id', '=', organizationId)
    .where('snapshots.organization_id', '=', organizationId);

/**
 * The passages of an evaluation's snapshot (EVL-D11), for E5's picker of manual citations: in handle
 * order, `limit` at a time (at most PASSAGE_PAGE_MAX) after the handle `cursor`, of the given
 * `kinds` only, and with `query` only those whose clear content holds it, both compared as
 * verification compares them (normalize: NFC, typographic quotes and dashes as ASCII, white space
 * collapsed) and ignoring case. The content is the stored clear one, never what the model received.
 * Undefined when the evaluation has no snapshot in this organization.
 */
export async function snapshotPassages<DB>(
  trx: Transaction<DB>,
  organizationId: string,
  evaluationId: string,
  options: { query?: string; kinds?: readonly PassageKind[]; cursor?: string; limit?: number } = {},
): Promise<SnapshotPassagePage | undefined> {
  const limit = options.limit ?? PASSAGE_PAGE_MAX;
  if (!Number.isInteger(limit) || limit < 1 || limit > PASSAGE_PAGE_MAX) throw new RangeError(`a page holds 1 to ${PASSAGE_PAGE_MAX} passages`);
  if (options.cursor !== undefined && !HANDLE.test(options.cursor)) throw new TypeError('a passage cursor is a handle');
  const snapshot = (await evaluationRow(trx, organizationId, evaluationId)) && (await snapshotOf(trx, organizationId, evaluationId));
  if (!snapshot) return undefined;
  let query = passagesWithEvaluation(trx, organizationId).where('passages.snapshot_id', '=', snapshot.id);
  if (options.kinds !== undefined) {
    if (options.kinds.length === 0) return { items: [], nextCursor: null };
    query = query.where('passages.kind', 'in', [...options.kinds]);
  }
  if (options.cursor !== undefined) query = query.where('passages.handle', '>', options.cursor);
  // A snapshot holds at most a thousand passages (P000 to P999) within the context's budget: the
  // text filter runs here, on the folding protected names are looked for with: case, accents and typography aside.
  const folded = (text: string) => foldedString(foldText(text));
  const needle = folded(options.query ?? '');
  const rows = (await query.orderBy('passages.handle').execute()).filter((p) => needle === '' || folded(p.content).includes(needle));
  const shown = rows.slice(0, limit);
  return { items: await snapshotPassageViews(trx, organizationId, shown), nextCursor: rows.length > limit ? (shown.at(-1)?.handle ?? null) : null };
}

/**
 * Passages of one evaluation's snapshot by id (EVL-D11), as snapshotPassages gives them, to show
 * the manual citations of a review of that evaluation. Ids that are not of that snapshot (another
 * evaluation's of the same organization, another organization's, none) are left out: a caller that
 * compares the answer with the ids it asked for knows which. In handle order.
 */
export async function passagesByIds<DB>(trx: Transaction<DB>, organizationId: string, evaluationId: string, ids: readonly string[]): Promise<SnapshotPassageView[]> {
  const wanted = [...new Set(ids.filter((id) => UUID.test(id)))];
  if (wanted.length === 0 || !UUID.test(evaluationId)) return [];
  const rows = await passagesWithEvaluation(trx, organizationId).where('snapshots.evaluation_id', '=', evaluationId).where('passages.id', 'in', wanted).orderBy('passages.handle').execute();
  return snapshotPassageViews(trx, organizationId, rows);
}
